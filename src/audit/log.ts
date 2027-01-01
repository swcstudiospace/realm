// Append-only audit log (D-42, AUD-01). Each tool call appends one JSON object per
// line to <stateDir>/audit/<sessionId>.jsonl. The entry is redacted as a whole before
// serialization, and the append is O_APPEND on the file itself, never a replace. The daemon and
// CLI processes append to the same file, so reading the chain head and appending happen under a
// per-file lock.
//
// This module imports core (error codes), its own audit modules and the /proc process-identity
// reader. It does not import the fs write composition: an audit line is appended to its own file,
// not replaced atomically.
//
// Format is one-way (D-42): Phase 7 review consumes these lines. Field names and
// meanings change only by agreement.

import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { readProcStat, startTicksOf } from "../session/proc-identity.js";
import { AUDIT_GENESIS_PREV, AUDIT_LINE_MAX_BYTES, MalformedAuditTailError, readChainHead, type ChainHead } from "./chain.js";
import { redactString, redactValue } from "./redact.js";

export type AuditOutcome = "ok" | ErrorCode;

// An exec entry records argv after redaction. The shell form records only the
// script's UTF-8 byte length and its sha256, never the script text (D-42).
// A run_code entry records the language, then for an inline snippet its UTF-8 byte length and sha256 (never the
// code text), or for a workspace file its path.
export type ExecSummary =
  | { readonly argv: readonly string[] }
  | { readonly shell: true; readonly scriptBytes: number; readonly sha256: string }
  | { readonly language: string; readonly codeBytes: number; readonly sha256: string }
  | { readonly language: string; readonly path: string };

// The run_code input shape, declared structurally for the same reason as ExecShape.
export interface RunCodeShape {
  readonly language: string;
  readonly code?: string;
  readonly path?: string;
}

// The exec input shape, declared structurally so this module does not import the
// contract layer (D-20).
export type ExecShape =
  | { readonly argv: readonly string[] }
  | { readonly shell: true; readonly script: string };

// There is deliberately no content field: a write entry records the byte count and
// sha256 of what was written, never the written text.
// The stage a line records (D-89, D-90, D-107, D-1403). A call writes an admission line before its
// execution and a result line after it. A reconciliation line is written at the next daemon start for an
// admission that never got a result line: its outcome is AUDIT_OUTCOME_UNKNOWN (src/audit/reconcile.ts).
// Optional: a line with no phase keeps the pre-stage shape.
export type AuditPhase = "admission" | "result" | "reconciliation";

// The tenancy kind set (R3).
export type AuditTenancyKind = "swarm-lane" | "gsd-phase" | "autonogrammer-machine" | "human" | "other";

// The tenancy work identity shapes (R3), declared structurally so this module
// does not import the contract layer (D-20).
export type AuditTenancyWork =
  | { readonly claimId: string; readonly correlation?: string }
  | { readonly planPhase: string; readonly planStep?: string }
  | { readonly machineId: string };

// The tenancy (R3) of a session, stamped structurally so this module does not
// import the contract layer (D-20).
export interface AuditTenancy {
  readonly kind: AuditTenancyKind;
  readonly work: AuditTenancyWork;
}

// Refresh lifecycle events (session-refresh contract): written as the tool name of the
// audit line, so a refresh opens with refresh.begin and closes with refresh.end. The
// catalogue outcome on the refresh.end line names the result (ok, or the IDENTITY_DENIED
// cause family when the refresh itself failed).
export type AuditRefreshEvent = "refresh.begin" | "refresh.end";

// Revive lifecycle events (liveness contract, n2-1): written as the tool name of the
// audit line, so a revive opens with revive.begin and closes with revive.end. The
// catalogue outcome on the revive.end line names the result (ok, or the failure code
// the revive attempts ended on). A revive re-hydrates the runner in the recorded
// container; unlike a refresh it never creates or replaces a container.
export type AuditReviveEvent = "revive.begin" | "revive.end";

// Reconcile lifecycle events (SPE-51270): written as the tool name of the audit line, so a
// reconcile flight opens with reconcile.begin and closes with reconcile.end. The catalogue
// outcome on the reconcile.end line names the result (ok, or the failure code the flight's
// attempts ended on). A reconcile drives the controller's create for a session whose record
// names no live container; unlike a revive it may create the container.
export type AuditReconcileEvent = "reconcile.begin" | "reconcile.end";

// The tool name of an audit line: any tool call name, including the refresh and revive
// lifecycle events above. Kept open as a string so new tools stay additive.
export type AuditTool = AuditRefreshEvent | AuditReviveEvent | AuditReconcileEvent | (string & {});

export interface AuditEntryInput {
  readonly sessionId: string;
  readonly tool: AuditTool;
  readonly outcome: AuditOutcome;
  readonly phase?: AuditPhase;
  readonly path?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly execSummary?: ExecSummary;
  // Optional join key (D-1703). Present on admission and result lines of one call.
  readonly correlationId?: string;
  // Optional join key for the attached session (O-g). The correlation id of the `up` that admitted the call; additive, and
  // present only on the lines of a call made over that session.
  readonly upId?: string;
  // Optional verified attribution of a call made with a capability token (CAPT-07, D-32-10): the host id the token names and
  // the id of the key that signed it. Both are written only when present, so a line of a call made without a token is the
  // pre-token shape. Both are validated here, so a caller cannot write a value the verifier of the chain would not expect.
  readonly host?: string;
  readonly kid?: string;
  // Optional did:key of the verified rcap2 principal (the final token's audience), written only when present.
  readonly did?: string;
  // Optional graph binding (R1): written only when present, so a line without one is the pre-binding shape.
  readonly graphId?: string;
  // Optional Landlock confinement profile of a designated ssh-session admission (P-SPE-26):
  // the host Landlock ABI probed for the session and whether the unix CONNECT leg of its
  // ruleset is active. Written only on that admission line, so every other line keeps its
  // pre-profile shape; below ABI 9 landlockConnect is false, making the reduced
  // confinement profile visible in the audit rather than silent.
  readonly landlockAbi?: number;
  readonly landlockConnect?: boolean;
  // Written only, and only as false, on the admission line of a designated ssh-session that
  // the policy accepted without unix-socket confinement: the agent can reach the user's
  // sockets, so that session is not a host boundary.
  readonly hostBoundary?: false;
  // Optional broker state of a designated ssh-session admission (Phase 101
  // revised): whether a running broker grants the CONNECT leg its socket. Written only on
  // that admission line beside the Landlock profile, so a degraded launch is on the record.
  readonly broker?: boolean;
  // Optional tenancy (R3): written only when present, so a line without one is the pre-tenancy shape.
  readonly tenancy?: AuditTenancy;
  // Optional root of a tool call (Realm for AI Surfaces): "workspace" for a call against
  // the bound root, or the id of the directory grant the call was routed to. Written only
  // on the lines of a call the dispatcher routed to a grant, so a line of an ordinary
  // workspace call keeps its pre-grant shape.
  readonly root?: string;
  // Optional delta-thread id (v19.0, FAB-06): the worktree thread that made a file write or edit call.
  readonly threadId?: string;
  // Optional directory grants of a designated ssh-session admission (Realm for AI
  // Surfaces): every grant folded into the session's confinement rules, with its id, full
  // path, scope and lifetime kind, plus the ids deduped away as already inside the root.
  // Written only on that admission line. Full paths are in the clear by design — they are
  // owner-granted host paths, and the line is where a reader learns what the confinement
  // covers; the redactor still applies to credential-shaped segments.
  readonly grants?: readonly AuditGrantFact[];
  readonly grantsDeduped?: readonly string[];
  // Optional: the grant store could not be read for a designated ssh-session admission, so
  // the session was built with no grants. Written only on that admission line.
  readonly grantsUnreadable?: boolean;
}

// One directory grant as an ssh-session admission line records it (Realm for AI Surfaces).
export interface AuditGrantFact {
  readonly id: string;
  readonly path: string;
  readonly scope: "read-only" | "read-write";
  readonly lifetime: "session" | "standing" | "ttl";
}

export function summarizeExec(exec: ExecShape): ExecSummary {
  if ("argv" in exec) {
    return { argv: exec.argv.map((arg) => redactString(arg)) };
  }
  return {
    shell: true,
    scriptBytes: Buffer.byteLength(exec.script, "utf8"),
    sha256: createHash("sha256").update(exec.script, "utf8").digest("hex"),
  };
}

export function summarizeRunCode(run: RunCodeShape): ExecSummary {
  if (run.code === undefined) {
    return { language: run.language, path: redactString(run.path ?? "") };
  }
  return {
    language: run.language,
    codeBytes: Buffer.byteLength(run.code, "utf8"),
    sha256: createHash("sha256").update(run.code, "utf8").digest("hex"),
  };
}

// Redacts the whole entry, then appends it as one line. The audit directory is
// created with mode 0700 on first use; the file is created or opened with mode
// 0600, and its mode is set to 0600 after open so a umask cannot widen it.
// The session id names the audit file, so it must be a safe file-name component. This is
// the same set the session store accepts (SESSION_ID_PATTERN in src/session/paths.ts).
// Duplicated here because this module imports core only (D-20). Anything else is
// SCHEMA_INVALID and nothing is written.
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CORRELATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The host id and key id of a capability principal (src/capability/token.ts holds the same two shapes).
const AUDIT_HOST = /^[a-z][a-z0-9-]{0,31}$/;
const AUDIT_KID = /^[a-z0-9]{1,16}$/;
// A did:key (multibase base58btc of the multicodec-prefixed Ed25519 key), as src/capability/did-key.ts forms it.
const AUDIT_DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{32,64}$/;
// A directory grant id (src/core/directory-grants.ts isDirectoryGrantId forms the same shape).
const AUDIT_GRANT_ID = /^dg-[0-9a-f]{12}$/;
// The grant scope and lifetime sets an admission line may record, as runtime sets: the
// line is a value a caller assembled, so the checks are real ones even though the fields
// are typed.
const AUDIT_GRANT_SCOPES: ReadonlySet<string> = new Set(["read-only", "read-write"]);
const AUDIT_GRANT_LIFETIMES: ReadonlySet<string> = new Set(["session", "standing", "ttl"]);
// The tenancy kind set (R3).
const AUDIT_TENANCY_KINDS: readonly string[] = ["swarm-lane", "gsd-phase", "autonogrammer-machine", "human", "other"];

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeysValue(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function isSafeIdValue(value: unknown): value is string {
  return typeof value === "string" && SAFE_SESSION_ID.test(value);
}

// The tenancy work shapes (R3): exactly one of a claim, a plan phase, or a machine, every id SAFE_ID.
function auditTenancyWorkOf(value: unknown): AuditTenancyWork | undefined {
  if (!isRecordValue(value)) {
    return undefined;
  }
  if (hasExactKeysValue(value, ["claimId"]) || hasExactKeysValue(value, ["claimId", "correlation"])) {
    const claimId: unknown = value["claimId"];
    const correlation: unknown = value["correlation"];
    if (!isSafeIdValue(claimId) || (correlation !== undefined && !isSafeIdValue(correlation))) {
      return undefined;
    }
    return correlation === undefined ? { claimId } : { claimId, correlation };
  }
  if (hasExactKeysValue(value, ["planPhase"]) || hasExactKeysValue(value, ["planPhase", "planStep"])) {
    const planPhase: unknown = value["planPhase"];
    const planStep: unknown = value["planStep"];
    if (!isSafeIdValue(planPhase) || (planStep !== undefined && !isSafeIdValue(planStep))) {
      return undefined;
    }
    return planStep === undefined ? { planPhase } : { planPhase, planStep };
  }
  if (hasExactKeysValue(value, ["machineId"])) {
    const machineId: unknown = value["machineId"];
    if (!isSafeIdValue(machineId)) {
      return undefined;
    }
    return { machineId };
  }
  return undefined;
}

// The tenancy of an audit line (R3): exactly { kind, work }. Returns undefined for any other shape.
function auditTenancyOf(value: unknown): AuditTenancy | undefined {
  if (!isRecordValue(value) || !hasExactKeysValue(value, ["kind", "work"])) {
    return undefined;
  }
  const kind: unknown = value["kind"];
  if (typeof kind !== "string" || !AUDIT_TENANCY_KINDS.includes(kind)) {
    return undefined;
  }
  const work = auditTenancyWorkOf(value["work"]);
  if (work === undefined) {
    return undefined;
  }
  return { kind: kind as AuditTenancyKind, work };
}

export function appendAudit(stateDir: string, input: AuditEntryInput): void {
  if (!SAFE_SESSION_ID.test(input.sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const correlationId = durableCorrelationId(input.correlationId);
  const upId = durableCorrelationId(input.upId);
  // Unknown, so the runtime check holds for a caller that ignores the declared type.
  const hostBoundary: unknown = input.hostBoundary;
  if (
    (input.host !== undefined && !AUDIT_HOST.test(input.host)) ||
    (input.kid !== undefined && !AUDIT_KID.test(input.kid)) ||
    (input.did !== undefined && !AUDIT_DID.test(input.did)) ||
    (input.graphId !== undefined && !SAFE_SESSION_ID.test(input.graphId)) ||
    (input.landlockAbi !== undefined && (!Number.isInteger(input.landlockAbi) || !(input.landlockAbi >= 0))) ||
    (input.landlockConnect !== undefined && typeof input.landlockConnect !== "boolean") ||
    (input.broker !== undefined && typeof input.broker !== "boolean") ||
    (input.broker !== undefined && !(input.host === "muse-ssh" && input.phase === "admission")) ||
    (hostBoundary !== undefined && !(hostBoundary === false && input.host === "muse-ssh" && input.phase === "admission")) ||
    (input.tenancy !== undefined && auditTenancyOf(input.tenancy) === undefined) ||
    (input.root !== undefined && input.root !== "workspace" && !AUDIT_GRANT_ID.test(input.root)) ||
    (input.threadId !== undefined && !SAFE_SESSION_ID.test(input.threadId)) ||
    (input.grants !== undefined &&
      input.grants.some(
        (grant) =>
          !AUDIT_GRANT_ID.test(grant.id) ||
          typeof grant.path !== "string" ||
          !AUDIT_GRANT_SCOPES.has(grant.scope) ||
          !AUDIT_GRANT_LIFETIMES.has(grant.lifetime),
      )) ||
    (input.grantsDeduped !== undefined && input.grantsDeduped.some((id) => !AUDIT_GRANT_ID.test(id))) ||
    (input.grantsUnreadable !== undefined && typeof input.grantsUnreadable !== "boolean") ||
    ((input.grants !== undefined || input.grantsDeduped !== undefined || input.grantsUnreadable !== undefined) &&
      !(input.host === "muse-ssh" && input.phase === "admission"))
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const redacted = redactValue({
    at: new Date().toISOString(),
    sessionId: input.sessionId,
    correlationId,
    ...(upId === undefined ? {} : { upId }),
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.kid === undefined ? {} : { kid: input.kid }),
    ...(input.did === undefined ? {} : { did: input.did }),
    ...(input.graphId === undefined ? {} : { graphId: input.graphId }),
    ...(input.landlockAbi === undefined ? {} : { landlockAbi: input.landlockAbi }),
    ...(input.landlockConnect === undefined ? {} : { landlockConnect: input.landlockConnect }),
    ...(input.hostBoundary === undefined ? {} : { hostBoundary: input.hostBoundary }),
    ...(input.tenancy === undefined ? {} : { tenancy: input.tenancy }),
    ...(input.broker === undefined ? {} : { broker: input.broker }),
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.grants === undefined ? {} : { grants: input.grants }),
    ...(input.grantsDeduped === undefined ? {} : { grantsDeduped: input.grantsDeduped }),
    ...(input.grantsUnreadable === undefined ? {} : { grantsUnreadable: input.grantsUnreadable }),
    tool: input.tool,
    outcome: input.outcome,
    phase: input.phase,
    path: input.path,
    bytes: input.bytes,
    sha256: input.sha256,
    execSummary: input.execSummary,
  });
  if (typeof redacted !== "object" || redacted === null || Array.isArray(redacted)) {
    throw makeRealmError("SCHEMA_INVALID");
  }

  try {
    writeAuditLine(stateDir, input.sessionId, redacted as Record<string, unknown>);
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "RealmError") {
      throw error;
    }
    if (error instanceof MalformedAuditTailError) {
      // The tail is malformed beyond its last line, so there is nothing to salvage (SPE-47106):
      // AUDIT_WRITE_FAILED with a SCHEMA_INVALID cause, distinct from the causeless
      // AUDIT_WRITE_FAILED an open/fsync failure below carries.
      throw makeRealmError("AUDIT_WRITE_FAILED", "SCHEMA_INVALID");
    }
    throw makeRealmError("AUDIT_WRITE_FAILED");
  }
}

// A correlation id that redaction would rewrite fails the reader's pattern, and the
// reconciler then skips the whole line. Store a stable hash instead, so admission and
// result still pair and an unfinished call is still visible.
function durableCorrelationId(id: string | undefined): string | undefined {
  if (id === undefined) {
    return undefined;
  }
  if (!CORRELATION_ID.test(id)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (redactString(id) === id) {
    return id;
  }
  return createHash("sha256").update(id, "utf8").digest("hex");
}

// Every failure of the write (directory, lstat check, open, chmod, write, fsync, close, tail read) is mapped to
// AUDIT_WRITE_FAILED by the caller; a tail malformed beyond its last line (MalformedAuditTailError)
// additionally carries causeCode SCHEMA_INVALID, so it is distinguishable from an open/fsync
// failure, which carries no cause. No raw Node error escapes this function. The failure does not
// say whether the line reached the file: a failed fsync, or a failed directory fsync, after a
// successful write reports AUDIT_WRITE_FAILED although the line is already in the file, so a caller
// must not blindly retry the append, because a retry would duplicate the line.
// The line is flushed with fsync before the descriptor closes. When this call created the log file,
// the audit directory is fsynced once after the line is durable, so the new directory entry, and the
// first line with it, is not lost to a crash after the call returned.
// A crash in the middle of an earlier append can leave a last line with no newline. The next line would
// be glued onto it and neither would parse, so an existing, non-empty file whose last byte is not a
// newline gets a newline prefix, written in the same call as the line (D-1403). The same tail read
// recovers seq and prev (D-1702). A line longer than AUDIT_LINE_MAX_BYTES is refused.
// SPE-47106: a malformed LAST line (torn, garbage, or over the bound) no longer refuses the append
// and bricks the log. readChainHead salvages it: the newline prefix above terminates it when
// unterminated, its bytes are preserved verbatim as their own physical line (never deleted or
// truncated, never glued onto), and the new line commits prev to its hash with the seq after the
// last chained line before it, so the chain verifies around it (the verifier reports the salvaged
// line as unparsed). Damage deeper than the last line is not salvaged and refuses (above).
function writeAuditLine(stateDir: string, sessionId: string, fields: Record<string, unknown>): void {
  const dir = join(stateDir, "audit");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // lstat does not follow links: a symlinked audit directory is refused before any file is opened.
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("audit directory is not a real directory");
  }
  // A fenced session (CF-REALM-08, src/audit/fence.ts) has a damaged segment: nothing is appended until it is resealed.
  if (existsSync(join(dir, `${sessionId}.fence`))) {
    throw new Error("the audit segment is fenced");
  }
  const file = join(dir, `${sessionId}.jsonl`);
  const created = withAppendLock(`${file}.lock`, () => appendChained(file, fields));
  if (created) {
    syncAuditDirectory(dir);
  }
}

// Reads the head and appends one line, returning whether this call created the file.
function appendChained(file: string, fields: Record<string, unknown>): boolean {
  const { fd, created } = openAuditFile(file);
  try {
    fchmodSync(fd, 0o600);
    const head = created ? { nextSeq: 1, prevHash: AUDIT_GENESIS_PREV, needsNewline: false } : readHead(file);
    const text = JSON.stringify(withChain(fields, head));
    if (Buffer.byteLength(text, "utf8") > AUDIT_LINE_MAX_BYTES) {
      throw new Error("audit line exceeds the chain bound");
    }
    const line = Buffer.from(`${text}\n`, "utf8");
    const payload = head.needsNewline ? Buffer.concat([Buffer.from("\n", "utf8"), line]) : line;
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return created;
}

const LOCK_WAIT_MS = 5_000;
// The age past which a lock that names no readable owner counts as left behind.
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 2;
const lockSleep = new Int32Array(new SharedArrayBuffer(4));

// Runs one append while holding the file's lock, which excludes every other process appending to it.
// The lock is published whole (a private file holding the owner's pid and start time, linked into
// place), and only a lock whose owner is gone is taken over: a live writer that stalls keeps it,
// because a second writer would chain to the same head and fork the log. A lock not obtained within
// LOCK_WAIT_MS throws, which the caller reports as AUDIT_WRITE_FAILED. The wait is synchronous
// because appendAudit is.
function withAppendLock<T>(lockPath: string, run: () => T): T {
  const owner = `${String(process.pid)}:${String(startTicksOf(process.pid) ?? 0)}:${randomBytes(8).toString("hex")}`;
  const candidate = `${lockPath}.${owner.replaceAll(":", "-")}`;
  writeFileSync(candidate, owner, { mode: 0o600, flag: "wx" });
  try {
    const deadline = performance.now() + LOCK_WAIT_MS;
    while (!tryLink(candidate, lockPath)) {
      takeOverAbandoned(lockPath, candidate);
      if (performance.now() >= deadline) {
        throw new Error("audit append lock is held");
      }
      Atomics.wait(lockSleep, 0, 0, LOCK_POLL_MS);
    }
  } finally {
    rmSync(candidate, { force: true });
  }
  try {
    return run();
  } finally {
    releaseLock(lockPath, owner);
  }
}

// Removes the lock only while it still carries this owner's token: a lock that is no longer ours must
// keep excluding the next writer. It never throws, because the append it follows is already on disk: a
// lock it cannot release is left for the next writer, which waits and then fails, or takes it over.
function releaseLock(lockPath: string, owner: string): void {
  try {
    if (readFileSync(lockPath, "utf8") === owner) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // Left in place; see above.
  }
}

function errnoIs(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// link(2): false when the destination already exists.
function tryLink(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch (error: unknown) {
    if (errnoIs(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

// Gone means no such process, a zombie, or a pid since reused by a process with another start time.
// A process whose stat cannot be read counts as alive.
function isHolderGone(pid: number, startTicks: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    return errnoIs(error, "ESRCH");
  }
  const stat = readProcStat(pid);
  return stat !== null && (stat.state === "Z" || (startTicks > 0 && stat.startTicks !== startTicks));
}

// The owner a lock names, or undefined when it cannot be read now: released meanwhile, or a path being replaced. The
// contender tries again until its deadline.
function readLockOwner(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch {
    return undefined;
  }
}

// Removes a lock left behind by a writer that is gone. Only the contender holding the take-over guard named after the
// judged owner may remove it, and only while the lock still carries that owner: a gone owner never releases, and no
// lock can be published while its own is in place, so a live writer's lock is never removed or moved. A guard left by
// a contender that is gone is taken over the same way.
function takeOverAbandoned(lockPath: string, candidate: string): void {
  try {
    const owner = readLockOwner(lockPath);
    if (owner === undefined) {
      return;
    }
    const [pidText, ticksText] = owner.split(":");
    const pid = Number(pidText);
    const abandoned =
      Number.isSafeInteger(pid) && pid > 0
        ? isHolderGone(pid, Number(ticksText))
        : Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
    if (!abandoned) {
      return;
    }
    const guard = `${lockPath}.${createHash("sha256").update(owner, "utf8").digest("hex").slice(0, 16)}`;
    if (!tryLink(candidate, guard)) {
      takeOverAbandoned(guard, candidate);
      return;
    }
    try {
      if (readLockOwner(lockPath) === owner) {
        rmSync(lockPath, { force: true });
      }
    } finally {
      rmSync(guard, { force: true });
    }
  } catch (error: unknown) {
    // Released or taken over by someone else meanwhile: the next attempt sees the current state.
    if (!errnoIs(error, "ENOENT")) {
      throw error;
    }
  }
}

function withChain(fields: Record<string, unknown>, head: ChainHead): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  out["seq"] = head.nextSeq;
  out["prev"] = head.prevHash;
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function readHead(file: string): ChainHead {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readChainHead(fd);
  } finally {
    closeSync(fd);
  }
}

// Opens the log for append. The first attempt uses O_EXCL, so success proves this call created the
// file and owes a directory fsync. EEXIST falls back to an open of the existing file, without
// O_CREAT, so a file removed in between fails the call instead of being created without that fsync.
// O_NONBLOCK: a FIFO at the audit path would otherwise block this write-only open until a reader
// appears. With it the open fails with ENXIO, which maps to AUDIT_WRITE_FAILED.
function openAuditFile(file: string): { readonly fd: number; readonly created: boolean } {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  try {
    return { fd: openSync(file, flags | constants.O_CREAT | constants.O_EXCL, 0o600), created: true };
  } catch (error: unknown) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
      throw error;
    }
  }
  return { fd: openSync(file, flags), created: false };
}

// Flushes the audit directory entry. O_DIRECTORY rejects anything that is not a directory and
// O_NONBLOCK keeps a FIFO from blocking the open.
function syncAuditDirectory(dir: string): void {
  const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}
