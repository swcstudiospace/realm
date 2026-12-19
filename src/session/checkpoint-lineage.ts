// Checkpoints recorded in the lineage (Realm 20 E2 and E8). The checkpoint library (checkpoint.ts) takes and restores
// workspace copies and is unchanged; this module is the one place that pairs those operations with the session's lineage
// graph (lineage.ts), so every entry (the dispatcher's checkpoint tools, the CLI, the daemon's boundary method) records
// the same history.
//
//   - snapshotRecorded: a plain create. The lineage must verify before the library is called, and the new checkpoint gets
//     a `create` node whose parent is the lineage head at the time of the snapshot. A node that cannot be written removes the
//     checkpoint it would describe, under the session lock and only while no node names it, so a failed create leaves neither a
//     node nor an orphan checkpoint, and never deletes a checkpoint another call's node points at.
//   - restoreRecorded: a restore. The workspace is restored by the library first; then a `restore` node is appended as a
//     child of the node it restored (a checkpoint older than the lineage is adopted as a root first). A restore that
//     committed is never undone because its lineage line failed: the failure is a warning on the result.
//   - takeBoundarySnapshot: a phase-boundary snapshot (E2). The checkpoint id is derived from (phase, label, iteration), so
//     the snapshot is idempotent per session, phase, label and iteration: a repeat returns the node it made and reports
//     whether the workspace still matches it (`stale`), and a loop that re-enters a phase names a new iteration to take a new
//     snapshot. The node records the phase, the label, the iteration, the digest of the binding receipt the loop held (when it
//     passed one), the content digest of the checkpoint and its parent, the lineage head when the snapshot was taken. The
//     snapshot is stop-free when the caller says `hot` (the daemon does, for a live session): its consistency is the
//     library's before-and-after stamp check, and a copy during which the workspace changed is refused LOCK_CONFLICT. Without
//     `hot` the library's constraint stays: the sandbox must be stopped, and a running one is refused.
//
// A checkpoint that the library committed but whose node was never written (a crash between the two) is adopted by the
// next boundary call for the same key, with the digest read back from the disk, so a retry completes it.

import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { appendAudit } from "../audit/log.js";
import { boundaryStaleness } from "./boundary-staleness.js";
import { type ErrorCode, makeRealmError, RealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { SnapshotAdmission } from "../budgets/snapshot-admission.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import {
  type CheckpointResult,
  type CheckpointScope,
  type RestoreRequest,
  type SnapshotRequest,
  restoreWorkspace,
  snapshotWorkspace,
} from "./checkpoint.js";
import { BOUNDARY_ID_HEX_LENGTH, BOUNDARY_ID_PREFIX } from "./checkpoint-quota.js";
import {
  type LineageAddResult,
  type LineageNode,
  type LineageStoreOptions,
  LineageStore,
  checkpointContentDigest,
  lineageFileOf,
} from "./lineage.js";
import { acquireSessionLock, releaseSessionLock } from "./checkpoint-lock.js";
import { checkpointDirOf, checkpointSessionDirOf, isSessionId } from "./paths.js";

// Removing one checkpoint tree after a failed lineage write runs under the library's own per-step bound.
const REMOVE_CHECKPOINT_TIMEOUT_MS = 300_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type SnapshotRecordRequest = SnapshotRequest & { readonly lineage?: LineageStoreOptions };
export type RestoreRecordRequest = RestoreRequest & { readonly lineage?: LineageStoreOptions };

export type BoundaryRequest = CheckpointScope & {
  readonly phase: string;
  readonly label?: string;
  // The attempt of a phase a loop re-enters under the same label: a new iteration is a new boundary.
  readonly iteration?: string;
  // Take the snapshot without the stopped-sandbox proof (see the module comment). The daemon sets it for a live session.
  readonly hot?: boolean;
  // The digest of the binding receipt the loop held at the boundary (src/core/binding-receipt.ts). It is recorded as
  // provenance, not checked: the receipt's own window may have closed by the end of the phase.
  readonly receiptDigest?: string;
  readonly quota?: QuotaLimits;
  // The disk-budget admission of the snapshot (E15), called before the copy with the bytes it would add.
  readonly admit?: SnapshotAdmission;
  readonly lineage?: LineageStoreOptions;
};

// What a boundary snapshot reports: the checkpoint, its lineage node, and whether this call only found it.
export interface BoundaryResult {
  readonly checkpointId: string;
  readonly nodeId: string;
  readonly phase: string;
  readonly label?: string;
  readonly iteration?: string;
  // The lineage parents of the node: the previous head, or none for the first node.
  readonly parents: readonly string[];
  readonly contentDigest: string;
  readonly receiptDigest?: string;
  readonly seq: number;
  // The node's chain hash. A loop pins it to detect a truncated lineage.
  readonly hash: string;
  // True when the snapshot for this (phase, label, iteration) already existed and this call took nothing.
  readonly reused: boolean;
  // Set on a repeat: whether the workspace differs from the snapshot returned (undefined: it could not be checked, and a
  // warning says why). A stale repeat did not take the state the loop is in now; name a new iteration to take it.
  readonly stale?: boolean;
  readonly warnings: readonly string[];
}

function asRealmError(error: unknown, fallback: ErrorCode): RealmError {
  return error instanceof RealmError ? error : makeRealmError(fallback);
}

// Removes a checkpoint that was just committed and whose node could not be written. The removal runs under the session lock
// and only while no node of the lineage names the checkpoint: another call that raced this one may have written the node
// that points at it, and a lineage that cannot be read does not prove there is none. A lock held elsewhere or a removal
// that is not done leaves the checkpoint where it is (a retry of the same boundary adopts it). The error that is thrown stays
// the failure that caused the removal; a removal that is not done is its cause.
async function undoCheckpoint(
  error: unknown,
  stateRoot: string,
  sessionId: string,
  checkpointId: string,
  lineage: LineageStoreOptions | undefined,
): Promise<RealmError> {
  const cause = asRealmError(error, "WRITE_NOT_ATOMIC");
  let lockPath: string;
  try {
    lockPath = acquireSessionLock(checkpointSessionDirOf(stateRoot, sessionId));
  } catch {
    // The lock is held by another operation: nothing is removed under it.
    return makeRealmError(cause.code, "CLEANUP_FAILED");
  }
  let removed = true;
  try {
    if (new LineageStore(stateRoot, sessionId, lineage).nodeOfCheckpoint(checkpointId) === undefined) {
      await withTimeout(
        rm(checkpointDirOf(stateRoot, sessionId, checkpointId), { recursive: true, force: true }),
        REMOVE_CHECKPOINT_TIMEOUT_MS,
        "TOOL_TIMEOUT",
      );
    }
  } catch {
    removed = false;
  }
  const release = releaseSessionLock(lockPath);
  return removed && release.ok ? cause : makeRealmError(cause.code, "CLEANUP_FAILED");
}

function digestOnDisk(stateRoot: string, sessionId: string, checkpointId: string): string {
  const digest = checkpointContentDigest(stateRoot, sessionId, checkpointId);
  if (digest === undefined) {
    throw makeRealmError("WRITE_NOT_ATOMIC");
  }
  return digest;
}

// A plain checkpoint create, recorded as a `create` node.
export async function snapshotRecorded(request: SnapshotRecordRequest): Promise<CheckpointResult> {
  const { lineage, ...snapshot } = request;
  const { stateRoot, checkpointId } = snapshot;
  const { sessionId } = snapshot.entry;
  const store = new LineageStore(stateRoot, sessionId, lineage);
  // A lineage that does not verify is refused before anything is written. Its head now is the node's parent: the snapshot is of
  // the workspace as of this call, whatever is appended while it is taken.
  const headAtSnapshot = store.graph().head();
  const result = await snapshotWorkspace(snapshot);
  try {
    const added = store.add({
      kind: "create",
      checkpointId,
      contentDigest: digestOnDisk(stateRoot, sessionId, checkpointId),
      parents: headAtSnapshot === undefined ? [] : [headAtSnapshot.id],
    });
    return { manifest: result.manifest, warnings: [...result.warnings, ...added.warnings] };
  } catch (error) {
    throw await undoCheckpoint(error, stateRoot, sessionId, checkpointId, lineage);
  }
}

// A restore, recorded as a `restore` node under the node it restored.
export async function restoreRecorded(request: RestoreRecordRequest): Promise<CheckpointResult> {
  const { lineage, ...restore } = request;
  const { stateRoot, checkpointId } = restore;
  const { sessionId } = restore.entry;
  const result = await restoreWorkspace(restore);
  try {
    const store = new LineageStore(stateRoot, sessionId, lineage);
    const warnings: string[] = [...result.warnings];
    let target = store.nodeOfCheckpoint(checkpointId);
    if (target === undefined) {
      const adopted = store.add({
        kind: "adopted",
        checkpointId,
        contentDigest: digestOnDisk(stateRoot, sessionId, checkpointId),
        parents: [],
      });
      warnings.push(...adopted.warnings);
      target = adopted.node;
    }
    const added = store.add({
      kind: "restore",
      checkpointId,
      contentDigest: target.contentDigest,
      parents: [target.id],
    });
    warnings.push(...added.warnings);
    return { manifest: result.manifest, warnings };
  } catch (error) {
    // The workspace is already restored; the lineage line is the only thing that failed.
    const code = asRealmError(error, "WRITE_NOT_ATOMIC").code;
    return { manifest: result.manifest, warnings: [...result.warnings, `${code}: ${lineageFileOf(stateRoot, sessionId)}`] };
  }
}

// The checkpoint id of a boundary: a hash of the session-scoped key, so the same (phase, label, iteration) always names the
// same checkpoint directory. A boundary without an iteration hashes as it always did.
function boundaryCheckpointId(phase: string, label: string | undefined, iteration: string | undefined): string {
  const key = `realm-boundary\0${phase}\0${label ?? ""}${iteration === undefined ? "" : `\0${iteration}`}`;
  const digest = createHash("sha256").update(key, "utf8").digest("hex");
  return `${BOUNDARY_ID_PREFIX}${digest.slice(0, BOUNDARY_ID_HEX_LENGTH)}`;
}

function resultOf(node: LineageNode, reused: boolean, warnings: readonly string[], stale: boolean | undefined): BoundaryResult {
  return {
    checkpointId: node.checkpointId,
    nodeId: node.id,
    phase: node.phase ?? "",
    ...(node.label === undefined ? {} : { label: node.label }),
    ...(node.iteration === undefined ? {} : { iteration: node.iteration }),
    parents: node.parents,
    contentDigest: node.contentDigest,
    ...(node.receiptDigest === undefined ? {} : { receiptDigest: node.receiptDigest }),
    seq: node.seq,
    hash: node.hash,
    reused,
    ...(stale === undefined ? {} : { stale }),
    warnings,
  };
}

// Takes the snapshot of a phase boundary, once per (session, phase, label, iteration). See the module comment.
export async function takeBoundarySnapshot(request: BoundaryRequest): Promise<BoundaryResult> {
  const { phase, label, iteration, receiptDigest, stateRoot } = request;
  if (
    !isSessionId(phase) ||
    (label !== undefined && !isSessionId(label)) ||
    (iteration !== undefined && !isSessionId(iteration)) ||
    (receiptDigest !== undefined && !SHA256_HEX.test(receiptDigest))
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { sessionId } = request.entry;
  const store = new LineageStore(stateRoot, sessionId, request.lineage);
  const finish = (node: LineageNode, reused: boolean, warnings: readonly string[], stale?: boolean): BoundaryResult => {
    // One audit line per successful call, the first and every repeat: ids and digests only, never content.
    appendAudit(stateRoot, {
      sessionId,
      tool: "checkpoint.boundary",
      outcome: "ok",
      phase: "result",
      sha256: node.contentDigest,
    });
    return resultOf(node, reused, warnings, stale);
  };
  const reuse = async (checkStale: boolean): Promise<BoundaryResult | undefined> => {
    const existing = store.findBoundary(phase, label, iteration);
    if (existing === undefined) {
      return undefined;
    }
    // A repeat is only a repeat while its checkpoint is still on the disk, unchanged.
    if (checkpointContentDigest(stateRoot, sessionId, existing.checkpointId) !== existing.contentDigest) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (!checkStale) {
      return finish(existing, true, []);
    }
    const staleness = await boundaryStaleness(request.entry, stateRoot, existing.checkpointId);
    return finish(existing, true, staleness.warnings, staleness.stale);
  };

  // Verifies the lineage, then answers a repeat from it.
  const repeat = await reuse(true);
  if (repeat !== undefined) {
    return repeat;
  }
  // The lineage head now is the node's parent: the snapshot is of the workspace as of this call.
  const headAtSnapshot = store.head();
  const checkpointId = boundaryCheckpointId(phase, label, iteration);
  const warnings: string[] = [];
  let tookHere = false;
  if (checkpointContentDigest(stateRoot, sessionId, checkpointId) === undefined) {
    try {
      const result = await snapshotWorkspace({
        entry: request.entry,
        stateRoot,
        sandboxRunning: request.sandboxRunning,
        checkpointId,
        ...(request.quota === undefined ? {} : { quota: request.quota }),
        ...(request.admit === undefined ? {} : { admit: request.admit }),
        heldByLineage: true,
        ...(request.hot === true ? { hot: true } : {}),
      });
      warnings.push(...result.warnings);
      tookHere = true;
    } catch (error) {
      // A concurrent call may have won: its node settles this one.
      const raced = await reuse(false);
      if (raced !== undefined) {
        return raced;
      }
      throw error;
    }
  }
  let added: LineageAddResult;
  try {
    added = store.add({
      kind: "boundary",
      checkpointId,
      contentDigest: digestOnDisk(stateRoot, sessionId, checkpointId),
      parents: headAtSnapshot === undefined ? [] : [headAtSnapshot.id],
      phase,
      ...(label === undefined ? {} : { label }),
      ...(iteration === undefined ? {} : { iteration }),
      ...(receiptDigest === undefined ? {} : { receiptDigest }),
    });
  } catch (error) {
    // A snapshot this call took must not outlive its missing node. One that already existed is left for the retry.
    throw tookHere
      ? await undoCheckpoint(error, stateRoot, sessionId, checkpointId, request.lineage)
      : asRealmError(error, "WRITE_NOT_ATOMIC");
  }
  warnings.push(...added.warnings);
  return finish(added.node, false, warnings);
}
