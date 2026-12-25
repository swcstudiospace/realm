// The disk footprint the diskMb budget bounds (Realm 20, E15, FF-H-1): the bytes of the session's workspace, of its scratch
// volume and of its checkpoint directory. The workspace (the bind mount) and /scratch (a named volume) are the two
// disk-backed trees a sandbox writes into, so build output, fixtures and anything an exec produces there are counted; the
// checkpoint directory is what the snapshots of the workspace add. The sandbox's root filesystem is read-only and its other
// writable paths are size-capped tmpfs. This observes and refuses further calls; it is not a storage quota.

import { duBytes } from "../quotas/inventory.js";
import { readScratchDir } from "../runtime/scratch-record.js";
import { checkpointSessionDirOf } from "../session/paths.js";

interface FootprintScope {
  readonly stateDir: string;
  readonly sessionId: string;
  // The canonical root of the session's workspace.
  readonly workspaceRoot: string;
}

// Logical bytes under the workspace root, the scratch volume and the session's checkpoint directory. A missing directory
// reads as zero.
export async function sessionFootprintBytes(scope: FootprintScope): Promise<number> {
  const scratchDir = readScratchDir(scope.stateDir, scope.sessionId);
  const [workspace, scratch, checkpoints] = await Promise.all([
    duBytes(scope.workspaceRoot),
    scratchDir === undefined ? 0 : duBytes(scratchDir),
    duBytes(checkpointSessionDirOf(scope.stateDir, scope.sessionId)),
  ]);
  return workspace + scratch + checkpoints;
}
