// Staleness of a repeated boundary snapshot (Realm 20 E2, FF-S-12). A boundary snapshot is idempotent per (phase, label,
// iteration): a repeat answers with the node the first call made and takes nothing. When a loop re-enters a phase under the
// same key, that node describes the first entry, so the repeat compares the workspace with the snapshot it is about to
// return and reports whether they still match. It is information, never a refusal: the repeat still returns the node, and the
// loop decides whether to name a new iteration (which takes a new snapshot).

import { type ErrorCode, RealmError } from "../core/errors.js";
import { readCheckpoint, sameEntries, scanWorkspaceEntries } from "./checkpoint.js";
import { checkpointDirOf } from "./paths.js";
import { verifyWorkspaceEntry, type WorkspaceEntry } from "./workspace-registry.js";

// The code of the warning a repeat carries when the workspace no longer matches its snapshot.
const STALE_BOUNDARY_WARNING =
  "STALE_BOUNDARY: the workspace differs from the snapshot taken at this boundary; name a new iteration to take a new one";

// What the comparison found: `stale` is undefined when it could not be made, with a warning that names the catalogue code.
export interface Staleness {
  readonly stale: boolean | undefined;
  readonly warnings: readonly string[];
}

// Compares the workspace's manifest entries with the checkpoint's manifest. The scan is bounded by the checkpoint library.
export async function boundaryStaleness(entry: WorkspaceEntry, stateRoot: string, checkpointId: string): Promise<Staleness> {
  try {
    const stored = await readCheckpoint(checkpointDirOf(stateRoot, entry.sessionId, checkpointId));
    const current = await scanWorkspaceEntries(verifyWorkspaceEntry(entry));
    const stale = !sameEntries(stored.entries, current);
    return { stale, warnings: stale ? [STALE_BOUNDARY_WARNING] : [] };
  } catch (error) {
    const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    return { stale: undefined, warnings: [`${code}: staleness of the boundary snapshot could not be checked`] };
  }
}
