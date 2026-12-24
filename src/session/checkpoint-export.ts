// Exports a committed checkpoint's tree as a read-only source (Realm 20, E14). The clean room is built from a copy of a
// checkpoint, never from the live workspace, so this reads the checkpoint directory and writes only the destination it is
// given. The copy is verified against the checkpoint's own manifest (the content identity of src/session/checkpoint.ts): every
// path, type, mode, size, link target and sha256 must match, so a checkpoint edited on disk after it was taken is refused
// rather than verified against. It takes no session lock: a snapshot or restore writes the workspace and its own checkpoint
// directory, and a checkpoint deleted mid-copy fails the copy, which fails closed.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { copyTree, readCheckpoint, sameEntries, scanTree, TREE_DIR } from "./checkpoint.js";
import { checkpointDirOf } from "./paths.js";

// Copies checkpoint <checkpointId> of session <sessionId> into the existing, empty directory `destination`, verifies the copy
// against the manifest, and returns the digest of the manifest (the source evidence of a clean-room receipt). A checkpoint that
// is absent, partial or malformed is refused with SCHEMA_INVALID, a copy that differs from its manifest with SCHEMA_INVALID.
export async function exportCheckpointTree(stateRoot: string, sessionId: string, checkpointId: string, destination: string): Promise<string> {
  const checkpointDir = checkpointDirOf(stateRoot, sessionId, checkpointId);
  const manifest = await readCheckpoint(checkpointDir);
  await copyTree(join(checkpointDir, TREE_DIR), destination);
  const copied = await scanTree(destination);
  if (!sameEntries(manifest.entries, copied.entries)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return createHash("sha256").update(JSON.stringify(manifest.entries), "utf8").digest("hex");
}
