// The disk footprint the diskMb budget bounds (Realm 20, E15, FF-H-1): the bytes of the session's workspace, of its scratch
// volume and of its checkpoint directory. The workspace (the bind mount) and /scratch (a named volume) are the two
// disk-backed trees a sandbox writes into, so build output, fixtures and anything an exec produces there are counted; the
// checkpoint directory is what the snapshots of the workspace add. The sandbox's root filesystem is read-only and its other
// writable paths are size-capped tmpfs. This observes and refuses further calls; it is not a storage quota.

import { duBytes, nodeFsSeams } from "../quotas/inventory.js";
import { readScratchDir } from "../runtime/scratch-record.js";
import { checkpointSessionDirOf } from "../session/paths.js";

interface FootprintScope {
  readonly stateDir: string;
  readonly sessionId: string;
  // The canonical root of the session's workspace.
  readonly workspaceRoot: string;
}

// Logical bytes under the workspace root, the scratch volume and the session's checkpoint directory. A missing directory
// reads as zero; one that cannot be read fails the measurement, so nothing under it escapes the budget. With onUnreadable
// (the disk monitor) it is reported there and counts as zero instead: the readable remainder is a lower bound that is
// still judged.
export async function sessionFootprintBytes(scope: FootprintScope, onUnreadable?: () => void): Promise<number> {
  const walk = onUnreadable === undefined ? { strict: true } : { onUnreadable };
  const scratchDir = readScratchDir(scope.stateDir, scope.sessionId);
  const [workspace, scratch, checkpoints] = await Promise.all([
    duBytes(scope.workspaceRoot, nodeFsSeams, walk),
    scratchDir === undefined ? 0 : duBytes(scratchDir, nodeFsSeams, walk),
    duBytes(checkpointSessionDirOf(scope.stateDir, scope.sessionId), nodeFsSeams, walk),
  ]);
  return workspace + scratch + checkpoints;
}
