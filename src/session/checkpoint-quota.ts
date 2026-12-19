// The quota gate of the checkpoint library's snapshot (Phase 62), split from checkpoint.ts. The gate only plans: the
// checkpoints it chose to evict are removed by `commitEvictions`, after the new snapshot has committed, so a snapshot that
// fails (a changed workspace, a failed copy, a changed sandbox state) never deletes older history for nothing.
import { appendAudit } from "../audit/log.js";
import { duBytes, listCheckpointRecords, nodeFsSeams } from "../quotas/inventory.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import { enforceSnapshotQuota } from "../quotas/snapshot-gate.js";
import { LineageStore } from "./lineage.js";
import { checkpointSessionDirOf } from "./paths.js";
import { join } from "node:path";

// Runs one step of the library under its per-step bound.
export type Bound = <T>(work: Promise<T>) => Promise<T>;

export interface PlanEvictionsRequest {
  readonly stateRoot: string;
  readonly sessionId: string;
  readonly newBytes: number;
  readonly quota: QuotaLimits;
  readonly bound: Bound;
  readonly sandboxRunning: (sessionId: string) => boolean | Promise<boolean>;
  // The create is a phase-boundary or pre-reset snapshot, which the lineage holds once its node is written.
  readonly heldByLineage: boolean;
}

// The checkpoints the quota gate must never evict: the boundary snapshots (a phase's rewind target) and the snapshots a reset
// node names (the pre-reset state a rollback restores). Read from the session's lineage file here, so every quota-gated
// create protects them whoever calls the library. A lineage that does not verify throws, which refuses the create.
function lineageHeldIds(stateRoot: string, sessionId: string): ReadonlySet<string> {
  return new Set(
    new LineageStore(stateRoot, sessionId)
      .list()
      .filter((node) => node.kind === "boundary" || node.kind === "reset")
      .map((node) => node.checkpointId),
  );
}

// Applies the caps to the create about to run and returns the ids of the checkpoints to remove once it has committed.
// Refuses with the gate's POLICY_DENIED when nothing evictable makes the create fit.
export async function planEvictions(request: PlanEvictionsRequest): Promise<readonly string[]> {
  const { stateRoot, sessionId, bound } = request;
  const evictions: string[] = [];
  await enforceSnapshotQuota(
    sessionId,
    request.newBytes,
    request.quota,
    {
      listRecords: () => bound(listCheckpointRecords(stateRoot, sessionId)),
      readStateBytes: () => bound(duBytes(stateRoot, nodeFsSeams)),
      probeActive: () => bound(Promise.resolve(request.sandboxRunning(sessionId))),
      evict: (id: string) => {
        evictions.push(id);
        return Promise.resolve();
      },
      lineageHeld: () => lineageHeldIds(stateRoot, sessionId),
    },
    { heldByLineage: request.heldByLineage },
  );
  return evictions;
}

// Removes the planned checkpoints, one audit line each (the id only, never content). A removal or an audit append that
// fails is a warning, not an error: the committed snapshot stands, the remaining evictions still run, and a checkpoint
// left behind is planned again by the next create.
export async function commitEvictions(
  stateRoot: string,
  sessionId: string,
  ids: readonly string[],
  remove: (path: string) => Promise<void>,
): Promise<readonly string[]> {
  const warnings: string[] = [];
  for (const id of ids) {
    const path = join(checkpointSessionDirOf(stateRoot, sessionId), id);
    try {
      await remove(path);
    } catch {
      warnings.push(`CLEANUP_FAILED: ${path}`);
      continue;
    }
    try {
      appendAudit(stateRoot, { sessionId, tool: "checkpoint.evict", outcome: "ok", phase: "result", path: id });
    } catch {
      warnings.push(`AUDIT_WRITE_FAILED: ${path}`);
    }
  }
  return warnings;
}
