// Workspace file handlers (D-88, D-98, TOOL-03). These are the read, list, write, and edit handlers
// the dispatcher calls for the file tools. This is the only module under src/tools/ that
// imports lockedWrite, readFileCapped, or listDir (D-88).
//
// Each handler runs the D-89 stages that apply to its call, in this order:
//   2. state: a write asks the injected mutation gate (D-63). A refusal throws before any
//      audit line, because an admission line is not written for a refused call (D-90).
//   3. lock: a write canonicalizes in write mode, runs the credential check, and probes the
//      path lock. A path another owner holds is LOCK_CONFLICT, refused before admission.
//   4. admission: one audit line with phase "admission", written before execution. A failed
//      append throws AUDIT_WRITE_FAILED and nothing executes (S-21).
//   5. execution: the Phase 2 function. For a write, lockedWrite keeps the authoritative
//      acquire and hash check (D-34), so a race still yields LOCK_CONFLICT.
//   6. result: one audit line with phase "result", outcome "ok" or the error code. A failed
//      append after execution throws AUDIT_WRITE_FAILED and does not roll back the effect (OQ-P4-07).
//
// Audit lines carry the byte count and sha256 of the content moved, never the content (D-42,
// D-90). A write records the UTF-8 byte length and the sha256 of what it wrote, and its admission line the
// sha256 of its input. A read records
// the length of the content it returned (at most maxBytes) and the sha256 that readFileCapped
// reports, which covers the whole file. A list records neither.
//
// Read and list rely on readFileCapped and listDir for the canonicalize, credential, and
// root checks, which those functions run in that order (D-36). A write runs the same checks
// itself, because its lock probe needs the canonical target.
//
// Every expected failure is a RealmError (Phase 2 maps them all). Any other error is a defect:
// it is rethrown without a result line.
//
// The handlers read no process.env. Every dependency arrives through WorkspaceDeps.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AuditEntryInput } from "../audit/log.js";
import type { DirectoryGrantScope, EditParams, ListParams, ReadParams, WriteParams } from "../contract/validate.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { canonicalize, lstatIfPresent } from "../fs/canonicalize.js";
import { assertCredentialAccess, relPathOf } from "../fs/credentials.js";
import { listDir, type ListResult } from "../fs/list.js";
import type { LockTable } from "../fs/locks.js";
import { readFileCapped, type ReadResult } from "../fs/read.js";
import type { PinnedRoot } from "../fs/root.js";
import { lockedWrite } from "../fs/write.js";
import { sha256Hex } from "../fs/atomic-write.js";
import type { GateOutcome } from "../lifecycle/mutation-gate.js";
import { ROLLBACK_FILE_MAX_BYTES } from "../rollback/store.js";
import { RECONCILE_TEXT_MAX_CHARS } from "../continuum/reconcile-store.js";
import { writeAsThread, type ThreadWriteContext } from "../continuum/thread-write.js";

// Reads the target's current bytes for the pre-write hook, through the same verified open as a
// read: null preImage when the write would create the file, or when the file exceeds the capture
// cap (tooLarge). Returns null when the target is unreadable, so the caller captures nothing.
function readPreWrite(deps: WorkspaceDeps, relPath: string, target: string): Omit<PreWriteObservation, "path"> | null {
  try {
    // A target that is not a regular file, or is already over the cap, is recorded as tooLarge without a read.
    const stats = lstatIfPresent(target);
    if (stats !== null && (!stats.isFile() || stats.size > ROLLBACK_FILE_MAX_BYTES)) {
      return { preImage: null, existed: true, tooLarge: true };
    }
    const read = readFileCapped(deps.boundRoot, relPath, {
      maxBytes: ROLLBACK_FILE_MAX_BYTES,
      credentialAllow: deps.credentialAllow,
    });
    if (read.status === "absent") {
      return { preImage: null, existed: false, tooLarge: false };
    }
    if (read.truncated) {
      return { preImage: null, existed: true, tooLarge: true };
    }
    const { buffer, byteOffset, byteLength } = read.content;
    return { preImage: Buffer.from(buffer, byteOffset, byteLength), existed: true, tooLarge: false };
  } catch {
    // An unreadable target captures nothing: the step replays as unrestorable
    // (no pre-image) instead of blocking the write.
    return null;
  }
}

// Reads the target text for delta-thread reconciliation, through the same canonicalize/credential
// checks as a read. Undefined when the file is over the reconciliation bound or is not UTF-8
// text, so the write falls back to the plain locked write.
function readThreadCurrent(deps: WorkspaceDeps, relPath: string): { readonly text: string; readonly sha256: string | null } | undefined {
  const read = readFileCapped(deps.boundRoot, relPath, {
    maxBytes: RECONCILE_TEXT_MAX_CHARS,
    credentialAllow: deps.credentialAllow,
  });
  if (read.status === "absent") {
    return { text: "", sha256: null };
  }
  if (read.truncated || read.content.byteLength > RECONCILE_TEXT_MAX_CHARS) {
    return undefined;
  }
  const bytes = Buffer.from(read.content);
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? { text, sha256: read.sha256 } : undefined;
}

// Writes one audit line. The dispatcher wires this to appendAudit with the session's state dir.
// A delta-thread call adds the thread id to both lines of the call.
export type AuditSink = (entry: AuditEntryInput & { readonly threadId?: string }) => void;

// Observes a write before it executes, with the bytes the target holds now (or
// null when the write would create the file). The dispatcher wires this to the
// rollback pre-image capture with the call's correlation id; it never fails the
// call. The target is already lock-probed and credential-checked when the hook runs.
export interface PreWriteObservation {
  readonly path: string;
  readonly preImage: Buffer | null;
  readonly existed: boolean;
  readonly tooLarge: boolean;
}

export type PreWriteHook = (observation: PreWriteObservation) => void;


export interface WorkspaceDeps {
  readonly sessionId: string;
  readonly boundRoot: PinnedRoot;
  readonly locks: LockTable;
  readonly credentialAllow: readonly string[];
  readonly audit: AuditSink;
  // Returns the mutation gate decision for the session's state at call time (D-63).
  readonly mutationGate: () => GateOutcome;
  // Runs before the write executes, when present. A throwing hook never fails the call.
  readonly preWrite?: PreWriteHook;
  // The write-rate budget (policy key budgets, E15): asked with the byte count of a write before it is admitted. It throws
  // BUDGET_EXCEEDED when the write would pass writeBytesPerMin, so the refusal leaves no admission line and no write.
  readonly checkWrite?: (bytes: number) => void;
  // The confinement phase's path scope (Realm 20, FF-C-5): asked with the call's workspace-relative path before the call runs, and throws
  // POLICY_DENIED when the phase in force does not admit the target. A refusal leaves no audit line, like the mutation gate's.
  // For a call the dispatcher routed to a directory grant, the dispatcher binds it to the grant's root.
  readonly admitPath?: (relPath: string) => void;
  // The effective scope of a canonical path in the directory grant this call was routed to
  // (Realm for AI Surfaces), set by the dispatcher beside the grant's pinned root. A
  // mutating call on a read-only path is refused POLICY_DENIED after canonicalize (so an escaping path still reports
  // PATH_ESCAPE first) and before the admission line, like the mutation gate's refusals.
  // Absent: the call runs against the bound workspace root, at its own scope.
  readonly grantScopeAt?: (target: string) => DirectoryGrantScope;
  // The audit root fact of this call: the grant's id when routed to a grant. Absent: the
  // call's lines carry no root fact, the pre-grant shape.
  readonly rootFact?: string;
  // The delta-thread binding of the session (v19.0, Phases 120-122). Present when the session
  // is bound to a registered worktree thread; shared mode reconciles concurrent edits.
  readonly thread?: ThreadWriteContext;
}

// D-98: the byte count and sha256 of the write, and the advisory warning when the gate allowed
// the write with one (D-23). A write under advisory policy in a non-active state is not a failure.
export interface WriteOutcome {
  readonly sha256: string;
  readonly bytes: number;
  readonly warning: string | null;
}

interface AuditFacts {
  readonly bytes?: number;
  readonly sha256?: string;
}

// Permission bits for a file the workspace write surface creates new. The broker runs
// host-side as root while the sandbox workload runs as uid 1001, so the atomic layer's
// 0600 default would leave a created file unreadable to the workload that must build and
// test it. 0644 matches the bound checkouts themselves (root-owned 0644/0755), and the
// credential-path check (write.ts step 2) refuses credential paths before any write, so
// readability never widens secret access. Internal stores never pass through here and
// keep the 0600 default. Edits are unaffected: editWorkspaceFile requires an existing
// target, so the existing-mode branch always applies on that path.
const WORKSPACE_CREATE_MODE = 0o644;

export function writeWorkspaceFile(deps: WorkspaceDeps, params: WriteParams): WriteOutcome {
  const gate = deps.mutationGate();
  if (gate.outcome === "refused") {
    throw makeRealmError(gate.code);
  }
  deps.admitPath?.(params.path);
  const target = writeTargetOf(deps, params.path);
  // A write to a read-only grant is refused here — after canonicalize, so an escaping path
  // reports PATH_ESCAPE before any scope question, and before the admission line, so the
  // refusal leaves no audit line (the dispatcher's refusal logger carries it instead).
  if (deps.grantScopeAt?.(target) === "read-only") {
    throw makeRealmError("POLICY_DENIED");
  }
  precheckLock(deps.locks, target, deps.sessionId);
  const bytes = Buffer.byteLength(params.content, "utf8");
  deps.checkWrite?.(bytes);
  const pre = deps.preWrite === undefined ? null : readPreWrite(deps, params.path, target);
  if (pre !== null) {
    try {
      deps.preWrite?.({ path: params.path, ...pre });
    } catch {
      // A throwing hook never fails the call: the step replays as
      // unrestorable (no pre-image) instead of blocking the write.
    }
  }
  // The digest of the input is known before the write, so the admission line names the same bytes as the result line.
  const sha256 = createHash("sha256").update(params.content, "utf8").digest("hex");
  const writeContent = (content: string, ifMatchSha256: string | undefined): { readonly sha256: string; readonly bytes: number } => {
    const result = lockedWrite(deps.boundRoot, params.path, content, {
      owner: deps.sessionId,
      locks: deps.locks,
      credentialAllow: deps.credentialAllow,
      createMode: WORKSPACE_CREATE_MODE,
      ...(ifMatchSha256 === undefined ? {} : { ifMatchSha256 }),
    });
    return { sha256: result.sha256, bytes: Buffer.byteLength(content, "utf8") };
  };
  const written = audited(
    deps,
    "write",
    params.path,
    (): { readonly sha256: string; readonly bytes: number } => {
      if (deps.thread !== undefined) {
        return writeAsThread({
          path: params.path,
          content: params.content,
          ...(params.ifMatchSha256 === undefined ? {} : { ifMatchSha256: params.ifMatchSha256 }),
          thread: deps.thread,
          audit: deps.audit,
          readCurrent: () => readThreadCurrent(deps, params.path),
          writeContent,
        });
      }
      return writeContent(params.content, params.ifMatchSha256);
    },
    (result) => ({ bytes: result.bytes, sha256: result.sha256 }),
    { sha256 },
  );
  return {
    sha256: written.sha256,
    bytes: written.bytes,
    warning: gate.outcome === "proceed-with-warning" ? gate.warning : null,
  };
}

// The digest of the file a write would replace, or null when it would create it. The same credential and root checks as a read.
export function currentSha256(deps: WorkspaceDeps, path: string): string | null {
  const read = readFileCapped(deps.boundRoot, path, { maxBytes: 1, credentialAllow: deps.credentialAllow });
  return read.status === "found" ? read.sha256 : null;
}

export function readWorkspaceFile(deps: WorkspaceDeps, params: ReadParams): ReadResult {
  deps.admitPath?.(params.path);
  return audited(
    deps,
    "read",
    params.path,
    () =>
      readFileCapped(deps.boundRoot, params.path, {
        maxBytes: params.maxBytes,
        credentialAllow: deps.credentialAllow,
      }),
    (result) =>
      result.status === "found" ? { bytes: result.content.byteLength, sha256: result.sha256 } : {},
  );
}

export function listWorkspaceDir(
  deps: WorkspaceDeps,
  params: Pick<ListParams, "path"> & Partial<Pick<ListParams, "depth">>,
): ListResult {
  deps.admitPath?.(params.path);
  return audited(
    deps,
    "list",
    params.path,
    () =>
      listDir(deps.boundRoot, params.path, {
        credentialAllow: deps.credentialAllow,
        ...(params.depth === undefined ? {} : { depth: params.depth }),
      }),
    () => ({}),
  );
}

// The byte cap of the read an edit makes before it replaces: the read tool's maximum (the frozen schema's
// read maxBytes ceiling), restated here so an edit never reads more than a read call may return.
const EDIT_MAX_BYTES = 1_048_576;

// Anchored edit (Phase 91): read the target capped, require exactly one occurrence of find, splice replace
// in its place, then write through writeWorkspaceFile, so the mutation gate, lock probe, pre-write capture,
// audit pair and returned digest are exactly a write's. The digest of the bytes read is the edit's
// precondition: a caller ifMatchSha256 must equal it (LOCK_CONFLICT before the splice), and the computed
// digest is passed to the write unconditionally, where lockedWrite re-checks it under the path lock. A
// concurrent writer between the read and the lock therefore fails LOCK_CONFLICT instead of being silently
// overwritten by the stale splice. A target that is absent, binary, or does not hold find exactly once is
// SCHEMA_INVALID; a target past the read cap is POLICY_DENIED.
export function editWorkspaceFile(deps: WorkspaceDeps, params: EditParams): WriteOutcome {
  return writeWorkspaceFile(deps, planEdit(deps, params));
}

// The write an edit resolves to, computed from the bytes on disk: its content and the digest they must still have.
export function planEdit(deps: WorkspaceDeps, params: EditParams): WriteParams {
  const gate = deps.mutationGate();
  if (gate.outcome === "refused") {
    throw makeRealmError(gate.code);
  }
  deps.admitPath?.(params.path);
  const read = readFileCapped(deps.boundRoot, params.path, {
    maxBytes: EDIT_MAX_BYTES,
    credentialAllow: deps.credentialAllow,
  });
  if (read.status === "absent") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (read.truncated) {
    throw makeRealmError("POLICY_DENIED");
  }
  const content = Buffer.from(read.content).toString("utf8");
  if (!Buffer.from(content, "utf8").equals(read.content)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const sha256 = sha256Hex(read.content);
  if (params.ifMatchSha256 !== undefined && params.ifMatchSha256 !== sha256) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  const first = content.indexOf(params.find);
  if (first < 0 || content.indexOf(params.find, first + 1) >= 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const edited = content.slice(0, first) + params.replace + content.slice(first + params.find.length);
  return { path: params.path, content: edited, ifMatchSha256: sha256 };
}

// Runs one file call between its admission and result lines. The admission line is written
// before execution, so a failed admission runs nothing. A RealmError from execution is recorded
// as its code and rethrown. The result line carries facts only for a successful call. The
// admission line carries admissionFacts: a write records the digest of its input there.
function audited<T>(
  deps: WorkspaceDeps,
  tool: string,
  path: string,
  execute: () => T,
  factsOf: (value: T) => AuditFacts,
  admissionFacts: AuditFacts = {},
): T {
  const line = {
    sessionId: deps.sessionId,
    tool,
    path,
    ...(deps.rootFact === undefined ? {} : { root: deps.rootFact }),
    ...(deps.thread === undefined ? {} : { threadId: deps.thread.threadId }),
  };
  deps.audit({ ...line, outcome: "ok", phase: "admission", ...admissionFacts });
  let value: T;
  try {
    value = execute();
  } catch (error: unknown) {
    if (!(error instanceof RealmError)) {
      throw error;
    }
    deps.audit({ ...line, outcome: error.code, phase: "result" });
    throw error;
  }
  deps.audit({ ...line, outcome: "ok", phase: "result", ...factsOf(value) });
  return value;
}

// The path lockedWrite will lock, named as write.ts names it (step 1): the real path of an
// existing target, or the verified parent joined with the one segment the write would create.
// The credential check runs on the canonical path before any lock is taken.
function writeTargetOf(deps: WorkspaceDeps, relPath: string): string {
  const resolved = canonicalize(deps.boundRoot, relPath, { mode: "write" });
  if (resolved.status === "absent" && resolved.missing.length !== 1) {
    throw makeRealmError("PATH_ESCAPE");
  }
  const relTarget = relPathOf(deps.boundRoot, resolved);
  assertCredentialAccess(relTarget, deps.credentialAllow);
  // Repository metadata steers the host-side git tool, so no file tool writes a `.git` entry or below one.
  if (relTarget.split("/").includes(".git")) {
    throw makeRealmError("POLICY_DENIED");
  }
  return resolved.status === "found"
    ? resolved.realPath
    : join(resolved.nearest, ...resolved.missing);
}

// The D-89 lock stage. A path the session already holds needs no probe. Otherwise the probe
// acquires and drops the path lock, which throws LOCK_CONFLICT when another owner holds it.
// lockedWrite repeats the authoritative acquire (D-34).
function precheckLock(locks: LockTable, target: string, owner: string): void {
  if (locks.isHeldBy(target, owner)) {
    return;
  }
  locks.release(locks.acquire(target, owner));
}
