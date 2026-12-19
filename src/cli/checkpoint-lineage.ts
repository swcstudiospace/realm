// realm checkpoint boundary | lineage | verify (Realm 20 E2 and E8): the argument parsing, the receipt read and the output of
// the three commands that sit beside create and restore (checkpoint.ts). `lineage` and `verify` need only the state
// directory and a session id, so they read the lineage file (src/session/lineage.ts) and never a daemon or a sandbox.
// `boundary` shares the project selection, the stopped-sandbox proof and the refusal mapping of create and restore, so
// checkpoint.ts runs it; this module only owns what is specific to the three commands.
//
//   realm checkpoint boundary --workspace <absolute path> --phase <phase> [--label <label>] [--receipt <absolute file>]
//   realm checkpoint lineage (--workspace <absolute path> | --session <sessionId>) [--json]
//   realm checkpoint verify (--workspace <absolute path> | --session <sessionId>) [--head <hash>]
//
// The receipt is a binding receipt (src/core/binding-receipt.ts) as `realm preflight` prints it. Its digest is recorded
// on the snapshot as provenance. The file must be a well-formed receipt whose own digest holds and whose workspace and
// session are the selected project's: a receipt of another project is refused. Its expiry is not checked, because a
// receipt issued at the start of a phase may have expired by the phase's end.

import { readFileSync } from "node:fs";
import { bindingReceiptDigest, isBindingReceipt } from "../core/binding-receipt.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import type { ControlSelection } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import type { BoundaryResult } from "../session/checkpoint-lineage.js";
import { LineageStore } from "../session/lineage.js";
import { isSessionId } from "../session/paths.js";
import type { CliResult } from "./main.js";

// The most bytes of a receipt file that is read: a receipt is a few hundred bytes of JSON.
const MAX_RECEIPT_BYTES = 64 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BoundaryArgs {
  readonly command: "boundary";
  readonly workspace: string;
  readonly phase: string;
  readonly label?: string;
  readonly receiptFile?: string;
  // Set by the command once the receipt file has been read and checked: the digest the snapshot records.
  readonly receiptDigest?: string;
}

export interface LineageArgs {
  readonly command: "lineage" | "verify";
  readonly workspace?: string;
  readonly sessionId?: string;
  readonly json: boolean;
  readonly head?: string;
}

// Splits flags into values by name. A flag that is not in `valued` or `bare`, a repeated flag, or a valued flag with no
// value is a usage error (undefined).
function flagsOf(
  words: readonly string[],
  valued: readonly string[],
  bare: readonly string[],
): { readonly values: ReadonlyMap<string, string>; readonly bare: ReadonlySet<string> } | undefined {
  const values = new Map<string, string>();
  const seenBare = new Set<string>();
  for (let index = 0; index < words.length; index += 1) {
    const flag = words[index];
    if (flag === undefined) {
      return undefined;
    }
    if (bare.includes(flag) && !seenBare.has(flag)) {
      seenBare.add(flag);
    } else if (valued.includes(flag) && !values.has(flag)) {
      const value = words[index + 1];
      if (value === undefined) {
        return undefined;
      }
      values.set(flag, value);
      index += 1;
    } else {
      return undefined;
    }
  }
  return { values, bare: seenBare };
}

// An absolute POSIX path by string operations, as the up, mcp and acp commands check it.
function isAbsolutePath(value: string): boolean {
  return value.startsWith("/");
}

export function parseBoundaryArgs(words: readonly string[]): BoundaryArgs | undefined {
  const [command, ...rest] = words;
  if (command !== "boundary") {
    return undefined;
  }
  const flags = flagsOf(rest, ["--workspace", "--phase", "--label", "--receipt"], []);
  const workspace = flags?.values.get("--workspace");
  const phase = flags?.values.get("--phase");
  const label = flags?.values.get("--label");
  const receiptFile = flags?.values.get("--receipt");
  if (
    workspace === undefined ||
    phase === undefined ||
    !isAbsolutePath(workspace) ||
    !isSessionId(phase) ||
    (label !== undefined && !isSessionId(label)) ||
    (receiptFile !== undefined && !isAbsolutePath(receiptFile))
  ) {
    return undefined;
  }
  return {
    command,
    workspace,
    phase,
    ...(label === undefined ? {} : { label }),
    ...(receiptFile === undefined ? {} : { receiptFile }),
  };
}

export function parseLineageArgs(words: readonly string[]): LineageArgs | undefined {
  const [command, ...rest] = words;
  if (command !== "lineage" && command !== "verify") {
    return undefined;
  }
  const flags = flagsOf(rest, ["--workspace", "--session", "--head"], ["--json"]);
  if (flags === undefined) {
    return undefined;
  }
  const workspace = flags.values.get("--workspace");
  const sessionId = flags.values.get("--session");
  const head = flags.values.get("--head");
  const json = flags.bare.has("--json");
  // Exactly one of the two selectors. --head belongs to verify and --json to lineage.
  if ((workspace === undefined) === (sessionId === undefined)) {
    return undefined;
  }
  if (
    (workspace !== undefined && !isAbsolutePath(workspace)) ||
    (sessionId !== undefined && !isSessionId(sessionId)) ||
    (head !== undefined && (command !== "verify" || !SHA256_HEX.test(head))) ||
    (json && command !== "lineage")
  ) {
    return undefined;
  }
  return {
    command,
    json,
    ...(workspace === undefined ? {} : { workspace }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(head === undefined ? {} : { head }),
  };
}

// The digest of the receipt in the file, after the receipt is checked against the selected project.
export function readReceiptDigest(file: string, selection: ControlSelection): string {
  let text: string;
  try {
    const bytes = readFileSync(file);
    if (bytes.length > MAX_RECEIPT_BYTES) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    text = bytes.toString("utf8");
  } catch (error) {
    throw error instanceof RealmError ? error : makeRealmError("SCHEMA_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isBindingReceipt(parsed) || bindingReceiptDigest(parsed) !== parsed.digest) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (parsed.sessionId !== selection.sessionId || parsed.workspace !== selection.workspaceRoot) {
    throw makeRealmError("POLICY_DENIED");
  }
  return parsed.digest;
}

export function boundaryOutput(result: BoundaryResult): CliResult {
  const { warnings, ...printed } = result;
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ command: "boundary", ...printed })}\n`,
    // One stderr line per cleanup warning. The commit held, so the exit code stays 0.
    stderr: warnings.map((warning) => `warning: ${warning}\n`).join(""),
  };
}

// lineage and verify: read the lineage of the selected session. The session is the one the workspace maps to
// (selectionOf, as the other subcommands select it) or the one named. A refusal is thrown for the caller to map to its
// catalogue code, as create and restore do; a lineage that fails verification is a result of verify, exit 1.
export function runLineageCommand(args: LineageArgs, stateDir: string): CliResult {
  const sessionId = args.sessionId ?? selectionOf(args.workspace ?? "").sessionId;
  const store = new LineageStore(stateDir, sessionId);
  if (args.command === "verify") {
    const verification = store.verify(args.head === undefined ? {} : { expectedHead: args.head });
    return {
      exitCode: verification.ok ? 0 : 1,
      stdout: `${JSON.stringify({ command: "verify", sessionId, ...verification })}\n`,
      stderr: "",
    };
  }
  const nodes = store.list();
  const head = nodes[nodes.length - 1];
  if (args.json) {
    const edges = nodes.flatMap((node) => node.parents.map((parent) => ({ from: parent, to: node.id })));
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ command: "lineage", sessionId, head: head?.hash ?? null, records: nodes.length, nodes, edges })}\n`,
      stderr: "",
    };
  }
  const lines = nodes.map((node) => {
    const tag = node.phase === undefined ? "-" : node.label === undefined ? node.phase : `${node.phase}/${node.label}`;
    return [
      String(node.seq),
      node.id,
      node.kind,
      `parents=${node.parents.length === 0 ? "-" : node.parents.join(",")}`,
      tag,
      node.contentDigest.slice(0, 12),
      node.createdAt,
    ].join("\t");
  });
  const header = `session ${sessionId} head ${head?.hash ?? "-"}`;
  return { exitCode: 0, stdout: `${[header, ...lines].join("\n")}\n`, stderr: "" };
}
