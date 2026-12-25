// The disk footprint the diskMb budget bounds (Realm 20, E15, FF-H-1): the bytes of the session's workspace plus the bytes
// of its checkpoint directory. The workspace is the tree a sandbox writes into (the bind mount), so build output, fixtures
// and anything an exec produces there are counted; the checkpoint directory is what the snapshots of that tree add.
// The sandbox's own writable layer lives in container storage and is not walked here: no container storage quota is set.

import { duBytes, nodeFsSeams } from "../quotas/inventory.js";
import { checkpointSessionDirOf } from "../session/paths.js";

interface FootprintScope {
  readonly stateDir: string;
  readonly sessionId: string;
  // The canonical root of the session's workspace.
  readonly workspaceRoot: string;
}

// Logical bytes under the workspace root and under the session's checkpoint directory. A missing directory reads as zero;
// one that cannot be read fails the measurement, so nothing under it escapes the budget. With onUnreadable (the disk monitor)
// it is reported there and counts as zero instead: the readable remainder is a lower bound that is still judged.
export async function sessionFootprintBytes(scope: FootprintScope, onUnreadable?: () => void): Promise<number> {
  const walk = onUnreadable === undefined ? { strict: true } : { onUnreadable };
  const [workspace, checkpoints] = await Promise.all([
    duBytes(scope.workspaceRoot, nodeFsSeams, walk),
    duBytes(checkpointSessionDirOf(scope.stateDir, scope.sessionId), nodeFsSeams, walk),
  ]);
  return workspace + checkpoints;
}
