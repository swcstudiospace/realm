// realm checkpoint restore --phase (Realm 20 E2, FF-S-2): rewind to a phase by name. A boundary snapshot is stored under an
// opaque id derived from its key, so a loop that wants to rewind to "the entry of phase P" would otherwise have to look the id
// up by hand. This command resolves (phase, label, iteration) through the session's lineage to the boundary's checkpoint and
// restores it exactly as `restore --id` does; the stopped-sandbox proof, the lock and the lineage record are unchanged.
// The seam of a rewind of a live session is therefore: realm down, realm checkpoint restore --phase, realm up.

import { makeRealmError } from "../core/errors.js";
import { LineageStore } from "../session/lineage.js";
import { isSessionId } from "../session/paths.js";

export interface RewindArgs {
  readonly workspace: string;
  readonly phase: string;
  readonly label?: string;
  readonly iteration?: string;
}

const RESTORE_FLAGS = ["--workspace", "--phase", "--label", "--iteration"];

// The words after `checkpoint` of `restore --workspace <abs> --phase <p> [--label <l>] [--iteration <i>]`, flags in any order,
// each at most once. Undefined for any other shape, including `restore --id` and a relative workspace.
export function parseRewindArgs(words: readonly string[]): RewindArgs | undefined {
  const [command, ...rest] = words;
  if (command !== "restore" || !rest.includes("--phase") || rest.length % 2 !== 0) {
    return undefined;
  }
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === undefined || value === undefined || !RESTORE_FLAGS.includes(flag) || values.has(flag)) {
      return undefined;
    }
    values.set(flag, value);
  }
  const workspace = values.get("--workspace");
  const phase = values.get("--phase");
  const label = values.get("--label");
  const iteration = values.get("--iteration");
  if (
    workspace === undefined ||
    !workspace.startsWith("/") ||
    phase === undefined ||
    !isSessionId(phase) ||
    (label !== undefined && !isSessionId(label)) ||
    (iteration !== undefined && !isSessionId(iteration))
  ) {
    return undefined;
  }
  return {
    workspace,
    phase,
    ...(label === undefined ? {} : { label }),
    ...(iteration === undefined ? {} : { iteration }),
  };
}

// The checkpoint id of the boundary snapshot the key names. A key the lineage holds no boundary for is SCHEMA_INVALID, as an
// unknown checkpoint id is; a lineage that does not verify is refused by the store.
export function rewindCheckpointId(stateDir: string, sessionId: string, args: RewindArgs): string {
  const node = new LineageStore(stateDir, sessionId).findBoundary(args.phase, args.label, args.iteration);
  if (node === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return node.checkpointId;
}
