// Snapshot quota gate (Phase 62). Moved verbatim from src/session/checkpoint.ts with zero
// behavior change: after the workspace scan, the new checkpoint's size is estimated from the
// scan instead of guessed, and the count and byte caps see the post-create totals. Past a cap
// the gate evicts oldest-first under the holds of selectEvictionCandidates (never under an
// active sandbox, never the only or the newest checkpoint, never a partial), and refuses with
// POLICY_DENIED when nothing evictable fits. A sandbox predicate that throws reads as active:
// an unproven sandbox never loses a checkpoint. The checkpoint library supplies the bounded
// filesystem seams; snapshotLocked keeps calling enforceSnapshotQuota.
import { makeRealmError } from "../core/errors.js";
import type { CheckpointRecord } from "./inventory.js";
import { checkQuotaFit, selectEvictionCandidates, type QuotaLimits } from "./quotas.js";

export interface SnapshotQuotaSeams {
  // The session's checkpoint records, oldest mtime first; absent directories read as none.
  readonly listRecords: () => Promise<readonly CheckpointRecord[]>;
  // The logical bytes of the whole state directory.
  readonly readStateBytes: () => Promise<number>;
  // Whether the session's sandbox is running. A throw reads as active (unproven keeps data).
  readonly probeActive: () => Promise<boolean>;
  // Removes one checkpoint directory of the session by id.
  readonly evict: (id: string) => Promise<void>;
}

export async function enforceSnapshotQuota(
  sessionId: string,
  newBytes: number,
  quota: QuotaLimits,
  seams: SnapshotQuotaSeams,
): Promise<void> {
  const records = await seams.listRecords();
  const committed = records.filter((record) => record.complete);
  const committedBytes = committed.reduce((sum, record) => sum + record.bytes, 0);
  const stateBytes = await seams.readStateBytes();
  const breached = (evictedCount: number, evictedBytes: number): boolean =>
    checkQuotaFit({
      sessionId,
      checkpointCount: committed.length + 1 - evictedCount,
      checkpointBytes: committedBytes + newBytes - evictedBytes,
      stateBytes,
      limits: quota,
    }) !== undefined;
  if (!breached(0, 0)) {
    return;
  }
  let active: boolean;
  try {
    active = await seams.probeActive();
  } catch {
    active = true;
  }
  const plan = selectEvictionCandidates(records, active);
  let evictedCount = 0;
  let evictedBytes = 0;
  for (const candidate of plan.evict) {
    if (!breached(evictedCount, evictedBytes)) {
      break;
    }
    await seams.evict(candidate.id);
    evictedCount += 1;
    evictedBytes += candidate.bytes;
  }
  if (breached(evictedCount, evictedBytes)) {
    throw makeRealmError("POLICY_DENIED");
  }
}
