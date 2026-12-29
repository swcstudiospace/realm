// Reverse-order replay from the checkpoint chain (Realm Native Graph Programme n2-4, SPE-45731).
//
// The plan walks the chain newest-first from the head down to (excluding) toSeq and
// classifies every record: a write with a stored pre-image restores bytes, a write
// that created its file deletes it, and anything else (exec, read, list, status,
// retry, a write with no/expired/oversized pre-image) is unrestorable and ends the
// walk. The audit pair around a rollback call itself changes no file and is skipped.
// Execution replays the restorable prefix in order and stops at the first
// failure or the first unrestorable step, emitting a receipt that names done,
// blockedAt, and pending. The audit ledger never rolls back: replay writes travel
// through the dispatcher, so each restore is itself a chained call (undo of undo
// works). Delete steps write their own admission/result pair, which chains as a
// pathed rollback record: a delete has no pre-image, so a later replay stops there.
//
// The plan carries a digest. Execution re-derives the plan and refuses when the
// digest differs (ROLLBACK_REFUSED): a write between plan and execute changes the
// head, so the confirmation the operator typed no longer describes the replay.
// Session-record fields need no restore: tool calls mutate no session-record
// field, which the plan states explicitly rather than silently assuming.
// Execution is anchor-verified (Phase 92): assertRollbackAuditVerified re-checks the audit
// hash chain and every covering anchor root before the first mutation (see its note below).
// This module reads no process.env; every dependency arrives in ReplayDeps.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { AuditEntryInput } from "../audit/log.js";
import { verifyAnchorRecord } from "../audit/anchor.js";
import { checkAuditFile } from "../audit/chain.js";
import {
  anchorJobsOfKind,
  readCheckpointRecords,
  verifyCheckpointChain,
  writeCallDigestOf,
  type AnchorJob,
} from "../audit/checkpoint-chain.js";
import { canonicalize } from "../fs/canonicalize.js";
import { assertCredentialAccess, relPathOf } from "../fs/credentials.js";
import { fileDigest } from "../fs/read.js";
import type { LockTable } from "../fs/locks.js";
import type { PinnedRoot } from "../fs/root.js";
import { makeRealmError } from "../core/errors.js";
import type { GateOutcome } from "../lifecycle/mutation-gate.js";
import { withTimeout } from "../core/timeout.js";
import { newCorrelationId } from "../observe/ids.js";
import type { ToolOutcome } from "../tools/dispatch.js";
import { readPreImage, readPreImageBytes, ROLLBACK_FILE_MAX_BYTES, ROLLBACK_STORE_MAX_BYTES } from "./store.js";

// call bound; this is the replay's backstop so a wedged step cannot stall the run.
export const REPLAY_STEP_TIMEOUT_MS = 60_000;

// The most executable steps one confirmed replay runs. Past it the plan refuses
// with ROLLBACK_REFUSED and names the cap, so the operator narrows toSeq: an
// unbounded replay cannot fit a bounded control request.
export const ROLLBACK_EXECUTE_MAX_STEPS = 100;

export type ReplayStepKind = "restore" | "delete-created";

export interface ReplayStep {
  readonly kind: ReplayStepKind;
  readonly seq: number;
  readonly correlationId: string;
  readonly path: string;
}

export interface BlockedStep {
  readonly seq: number;
  readonly correlationId: string;
  readonly tool: string;
  readonly reason: string;
}

export interface RollbackPlan {
  readonly sessionId: string;
  readonly toSeq: number;
  readonly headSeq: number;
  readonly steps: readonly ReplayStep[];
  readonly blockedAt: BlockedStep | null;
  readonly pending: readonly number[];
  readonly sessionFields: string;
  readonly digest: string;
}

export interface ReplayDone {
  readonly seq: number;
  readonly kind: ReplayStepKind;
}

export interface RollbackReceipt {
  readonly planDigest: string;
  readonly done: readonly ReplayDone[];
  readonly blockedAt: BlockedStep | null;
  readonly pending: readonly number[];
  readonly completedAt: string;
}

export interface PlanInput {
  readonly stateDir: string;
  readonly sessionId: string;
  readonly toSeq: number;
}

// Everything execute needs that the daemon owns: the pinned workspace root for
// path resolution, the session's shared lock table, a dispatcher call for
// restores (so policy, locks, credentials, audit, and fresh pre-images apply),
// and an audit sink for delete steps and the receipt.
export interface ReplayDeps {
  readonly pinned: PinnedRoot;
  readonly locks: LockTable;
  readonly credentialAllow: readonly string[];
  readonly audit: (entry: AuditEntryInput) => void;
  readonly mutationGate: () => GateOutcome;
  readonly dispatcherCall: (tool: unknown, correlationId: string) => Promise<ToolOutcome>;
}

// Canonical JSON with sorted keys at every depth, so the digest is stable.
function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value !== "object") {
    const text: unknown = JSON.stringify(value);
    if (typeof text !== "string") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return text;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

// The call digest of the audit pair around a rollback call (dry run, refusal or execution): it names no path, so its
// canonical payload is the tool name alone. What such a call changed is chained on its own (restore writes, delete pairs),
// so the plan walks past it. A delete step's record carries a path, has another digest, and still ends the walk.
const OUTER_ROLLBACK_CALL = createHash("sha256").update(canonicalJson({ tool: "rollback" }), "utf8").digest("hex");

function planDigestOf(plan: Omit<RollbackPlan, "digest">): string {
  return createHash("sha256").update(canonicalJson(plan), "utf8").digest("hex");
}

// Derives the replay plan. Refuses (ROLLBACK_REFUSED) when the chain is broken,
// when toSeq is not a safe integer below the head, or when the range is empty.
// Unrestorable steps do not refuse the plan: the first ends the executable
// prefix as blockedAt and the rest list as pending.
export function planRollback(input: PlanInput): RollbackPlan {
  if (typeof input.toSeq !== "number" || !Number.isInteger(input.toSeq) || input.toSeq < 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const verification = verifyCheckpointChain(input.stateDir, input.sessionId);
  if (!verification.ok) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  const records = readCheckpointRecords(input.stateDir, input.sessionId);
  const headSeq = verification.head?.seq ?? 0;
  if (headSeq === 0 || input.toSeq >= headSeq) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  const steps: ReplayStep[] = [];
  let blockedAt: BlockedStep | null = null;
  const pending: number[] = [];
  // Newest first: reverse-order replay. Records past the verified head are
  // ignored: the chain may have grown between verification and this read, and
  // only the verified prefix authorizes execution.
  const inRange = records.filter((record) => record.seq > input.toSeq && record.seq <= headSeq).sort((a, b) => b.seq - a.seq);
  // The correlation id is caller supplied and keys the pre-image, and the capture precedes the write: a second write record
  // under one id, of any outcome and anywhere in the chain, means the stored capture may belong to the other call.
  const writeIds = new Set<string>();
  const reusedIds = new Set<string>();
  for (const record of records) {
    if (record.seq <= headSeq && record.tool === "write") {
      (writeIds.has(record.correlationId) ? reusedIds : writeIds).add(record.correlationId);
    }
  }
  for (const record of inRange) {
    if (record.tool === "rollback" && record.call === OUTER_ROLLBACK_CALL) {
      continue;
    }
    if (blockedAt !== null) {
      pending.push(record.seq);
      continue;
    }
    if (record.tool !== "write" || record.outcome !== "ok") {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason:
          record.tool !== "write"
            ? `tool ${record.tool} has no inverse: replay stops here`
            : `write outcome ${record.outcome}: replay stops here`,
      };
      continue;
    }
    if (reusedIds.has(record.correlationId)) {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason: "pre-image ambiguous: more than one write used this correlation id",
      };
      continue;
    }
    const pre = readPreImage(input.stateDir, input.sessionId, record.correlationId);
    if (pre === undefined) {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason: "no pre-image: the call predates capture, wrote through a directory grant, or its record was pruned",
      };
      continue;
    }
    if (!pre.existed) {
      steps.push({ kind: "delete-created", seq: record.seq, correlationId: record.correlationId, path: pre.path });
      continue;
    }
    if (pre.status !== "stored") {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason: `pre-image ${pre.status}: bytes unavailable`,
      };
      continue;
    }
    const preBytes = readPreImageBytes(input.stateDir, input.sessionId, record.correlationId);
    if (preBytes === null) {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason: "pre-image unreadable: bytes unavailable",
      };
      continue;
    }
    const preText = preBytes.toString("utf8");
    if (!Buffer.from(preText, "utf8").equals(preBytes)) {
      blockedAt = {
        seq: record.seq,
        correlationId: record.correlationId,
        tool: record.tool,
        reason: "pre-image binary: bytes not representable as UTF-8",
      };
      continue;
    }
    steps.push({ kind: "restore", seq: record.seq, correlationId: record.correlationId, path: pre.path });
  }
  if (steps.length === 0 && blockedAt === null) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  if (steps.length > ROLLBACK_EXECUTE_MAX_STEPS) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  const draft = {
    sessionId: input.sessionId,
    toSeq: input.toSeq,
    headSeq,
    steps,
    blockedAt,
    pending,
    sessionFields: "none in range: tool calls mutate no session-record field",
  };
  return { ...draft, digest: planDigestOf(draft) };
}

// The reason a step stops when the file no longer holds what the audited write left (FF-S-11).
const STATE_MISMATCH_REASON =
  "file no longer matches the audited write (it changed outside the audit, or is absent): replay stops here to keep that change";

// The sha256 of the file at `path` when it still holds exactly what the audited write produced, whose checkpoint record carries
// `callDigest`; undefined when the file is absent, larger than the replay cap (its bytes cannot be counted) or different. The
// comparison is over the record's own call digest (path, byte count, sha256), so it needs no file content in the chain.
function auditedSha256Of(deps: ReplayDeps, path: string, callDigest: string): string | undefined {
  const state = fileDigest(deps.pinned, path, { maxBytes: ROLLBACK_FILE_MAX_BYTES, credentialAllow: deps.credentialAllow });
  if (state.status !== "found") {
    return undefined;
  }
  return writeCallDigestOf(path, state.byteLength, state.sha256) === callDigest ? state.sha256 : undefined;
}

// Deletes a created file under the workspace guards: canonicalize in write mode,
// credential check, session lock, verify the file is still what the audited write
// created, unlink inside an admission/result pair, release. The pair is what puts the
// delete on the checkpoint chain. An already-absent target is done (idempotent replay).
// Returns a reason when the file changed since the audited write and was left in
// place; every failure throws a RealmError.
function deleteCreated(deps: ReplayDeps, sessionId: string, step: ReplayStep, callDigest: string): string | undefined {
  const { path, correlationId } = step;
  const gate = deps.mutationGate();
  if (gate.outcome === "refused") {
    throw makeRealmError(gate.code);
  }
  const resolved = canonicalize(deps.pinned, path, { mode: "write" });
  if (resolved.status === "absent") {
    return undefined;
  }
  assertCredentialAccess(relPathOf(deps.pinned, resolved), deps.credentialAllow);
  const handle = deps.locks.acquire(resolved.realPath, sessionId);
  try {
    if (auditedSha256Of(deps, path, callDigest) === undefined) {
      return STATE_MISMATCH_REASON;
    }
    const line = { sessionId, tool: "rollback" as const, path, correlationId };
    deps.audit({ ...line, outcome: "ok", phase: "admission" });
    try {
      unlinkSync(resolved.realPath);
    } catch (error: unknown) {
      deps.audit({ ...line, outcome: "ROLLBACK_REFUSED", phase: "result" });
      throw error;
    }
    deps.audit({ ...line, outcome: "ok", phase: "result" });
    return undefined;
  } finally {
    deps.locks.release(handle);
  }
}

// Restores overwritten bytes through the dispatcher, so policy, locks,
// credentials, audit, and fresh pre-images apply exactly as for a normal write.
// The write is conditional on the sha256 the file was just verified to hold
// (ifMatchSha256), so a change between that check and the write refuses it.
// Binary pre-images (no lossless UTF-8 round trip) refuse the step: the write
// tool is string-shaped and replay must not corrupt bytes it cannot represent.
async function restoreBytes(
  deps: ReplayDeps,
  path: string,
  bytes: Buffer,
  correlationId: string,
  ifMatchSha256: string,
): Promise<void> {
  const content = bytes.toString("utf8");
  if (!Buffer.from(content, "utf8").equals(bytes)) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  const outcome = await withTimeout(
    deps.dispatcherCall({ write: { path, content, ifMatchSha256 } }, correlationId),
    REPLAY_STEP_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
  if (outcome.outcome === "refused") {
    throw makeRealmError(outcome.code);
  }
}

export interface ExecuteInput extends PlanInput {
  readonly planDigest: string;
  readonly deps: ReplayDeps;
  readonly now?: string;
}

function emitReceipt(input: ExecuteInput, plan: RollbackPlan, receipt: Omit<RollbackReceipt, "completedAt">): RollbackReceipt {
  const completedAt = input.now ?? new Date().toISOString();
  input.deps.audit({
    sessionId: input.sessionId,
    tool: "rollback",
    outcome: "ok",
    phase: "result",
    correlationId: plan.digest.slice(0, 32),
  });
  return { ...receipt, completedAt };
}
// Anchor-verified execution gate (Phase 92, V14-WEB3). Before any file is
// touched, execution re-verifies the session's audit hash chain
// (checkAuditFile) and, for every anchor record in the session's queue whose
// lineCount covers the target prefix (the auditSeq of checkpoint record
// toSeq, or 0 for a rollback to the start), the anchored Merkle root over
// that record's prefix. Any mismatch — a broken chain, an unreadable queue,
// or an anchor root the current log no longer hashes to — is SCHEMA_INVALID
// and zero files have been touched. Planning (planRollback, the dry run) is
// deliberately unaffected: it verifies the checkpoint chain only.
//
// A session with no audit file and no anchored job has nothing anchored to
// verify against (the checkpoint chain planRollback already verified is the
// authority); an anchored job with a missing audit file is a mismatch and
// refuses. Superseded jobs' records are verified too: a superseded pending
// record was never published, but its root still commits to its prefix, and
// tampering anywhere it covers must refuse either way. Only "audit" jobs commit to a
// log prefix: a cadence job's root is an event digest, so those are not verified here.
export function assertRollbackAuditVerified(input: PlanInput): void {
  let jobs: AnchorJob[];
  try {
    jobs = anchorJobsOfKind(input.stateDir, input.sessionId, "audit");
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const file = join(input.stateDir, "audit", `${input.sessionId}.jsonl`);
  if (!existsSync(file)) {
    if (jobs.some((job) => job.state === "anchored")) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return;
  }
  const check = checkAuditFile(file);
  if (!check.ok || check.exitCode !== 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const records = readCheckpointRecords(input.stateDir, input.sessionId);
  const target = records.find((record) => record.seq === input.toSeq);
  const prefixLines = target?.auditSeq ?? 0;
  const covering = jobs.filter((job) => job.record.lineCount >= prefixLines);
  if (covering.length === 0) {
    return;
  }
  let content: Buffer;
  try {
    content = readFileSync(file);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  for (const job of covering) {
    if (!verifyAnchorRecord(content, job.record).ok) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
}

// Executes a confirmed plan: re-derives it, refuses on digest mismatch, then
// replays the executable prefix in order. Stops at the first failure and emits
// the receipt (done, blockedAt, pending) with an audit line, per the
// stop-with-receipt decision. The receipt is the outcome, not an error: a
// blocked replay is reported, never thrown, except when the plan itself cannot
// run (ROLLBACK_REFUSED).
export async function executeRollback(input: ExecuteInput): Promise<RollbackReceipt> {
  const plan = planRollback({ stateDir: input.stateDir, sessionId: input.sessionId, toSeq: input.toSeq });
  if (plan.digest !== input.planDigest) {
    throw makeRealmError("ROLLBACK_REFUSED");
  }
  // Verify-before-execute (Phase 92): audit chain + covering anchor roots,
  // before any step mutates a file. A mismatch refuses with SCHEMA_INVALID.
  assertRollbackAuditVerified({ stateDir: input.stateDir, sessionId: input.sessionId, toSeq: input.toSeq });
  // The call digest of each step's audited write, from the verified chain: the state the file must still hold (FF-S-11).
  const callDigests = new Map<string, string>();
  for (const record of readCheckpointRecords(input.stateDir, input.sessionId)) {
    callDigests.set(`${String(record.seq)}:${record.correlationId}`, record.call);
  }
  const done: ReplayDone[] = [];
  const fail = (blockedAt: BlockedStep): RollbackReceipt =>
    emitReceipt(input, plan, {
      planDigest: plan.digest,
      done,
      blockedAt,
      pending: [...plan.steps.slice(done.length).filter((step) => step.seq !== blockedAt.seq).map((step) => step.seq), ...plan.pending],
    });
  const unreadable = (step: ReplayStep): BlockedStep => ({
    seq: step.seq,
    correlationId: step.correlationId,
    tool: "write",
    reason: "pre-image unreadable at execute time",
  });
  // Every restore's bytes are read before the first mutation: each restore captures its own pre-image, and a store at
  // quota evicts the oldest captures first, which newest-first replay needs last. What is held is capped at the store
  // quota, so a store that was filled from outside cannot make the daemon hold more.
  const preImages = new Map<number, Buffer>();
  let heldBytes = 0;
  for (const step of plan.steps) {
    if (step.kind !== "restore") {
      continue;
    }
    try {
      const bytes = readPreImageBytes(input.stateDir, input.sessionId, step.correlationId);
      if (bytes === null) {
        return fail(unreadable(step));
      }
      heldBytes += bytes.length;
      if (heldBytes > ROLLBACK_STORE_MAX_BYTES) {
        return fail({ ...unreadable(step), reason: "pre-images exceed the store quota" });
      }
      preImages.set(step.seq, bytes);
    } catch (error: unknown) {
      return fail({ ...unreadable(step), reason: error instanceof Error ? error.message : "unknown failure" });
    }
  }
  for (const step of plan.steps) {
    try {
      const callDigest = callDigests.get(`${String(step.seq)}:${step.correlationId}`);
      if (callDigest === undefined) {
        return fail({ seq: step.seq, correlationId: step.correlationId, tool: "write", reason: "audited write record unreadable at execute time" });
      }
      if (step.kind === "restore") {
        const bytes = preImages.get(step.seq);
        if (bytes === undefined) {
          return fail(unreadable(step));
        }
        // Fresh call id: the replay write is a new call that joins its own
        // audit pair. The step's original id stays on the plan for the join
        // between the replayed call and its pre-image.
        const current = auditedSha256Of(input.deps, step.path, callDigest);
        if (current === undefined) {
          return fail({ seq: step.seq, correlationId: step.correlationId, tool: "write", reason: STATE_MISMATCH_REASON });
        }
        await restoreBytes(input.deps, step.path, bytes, newCorrelationId(), current);
      } else {
        const mismatch = deleteCreated(input.deps, input.sessionId, step, callDigest);
        if (mismatch !== undefined) {
          return fail({ seq: step.seq, correlationId: step.correlationId, tool: "write", reason: mismatch });
        }
      }
      done.push({ seq: step.seq, kind: step.kind });
    } catch (error: unknown) {
      return fail({
        seq: step.seq,
        correlationId: step.correlationId,
        tool: "write",
        reason: error instanceof Error ? error.message : "unknown failure",
      });
    }
  }
  return emitReceipt(input, plan, { planDigest: plan.digest, done, blockedAt: plan.blockedAt, pending: plan.pending });
}
