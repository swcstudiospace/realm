// realm grant-dir (Realm for AI Surfaces): the owner's grant of an additional directory to
// a session, over the daemon's directory-grant control methods. The base policy file is
// never edited; a grant is a record in the daemon's store, checked against the policy's
// directoryGrantCeiling and the never-grantable lattice before it is written.
//
//   realm grant-dir add --workspace <absolute path> --path <absolute dir> --reason <text>
//       [--scope read-only|read-write] [--standing | --ttl <seconds>]
//     Grants the directory to the workspace's session and prints the record. This is the
//     ONLY widening act of the feature, and it is a subtree grant: everything under the
//     directory, at the scope named (read-only unless read-write is named), for the
//     session unless --standing or --ttl says longer. It is refused (POLICY_DENIED,
//     nothing sent) unless stdin is a terminal: only an owner at an interactive terminal
//     grants, never a script, a pipe or an agent's non-interactive shell — the break-glass
//     approve posture. There is no session-side verb: a session cannot ask for a grant.
//     add and revoke also send the owner key read from the state directory, which the
//     daemon requires; a confined session can read that key, so when the policy allows unrestricted unix sockets the
//     daemon refuses every add, and takes a revoke only with a proof file the CLI writes in the state directory.
//   realm grant-dir list | status [--workspace <absolute path>]
//     Prints the session's grants with the status that holds now, or the ceiling and counts.
//   realm grant-dir revoke <grant-id> [--workspace <absolute path>]
//     Ends a grant. The daemon tool router stops resolving the grant's prefix at once; a
//     confined session or sandbox that already holds the directory keeps it until it
//     exits or is next built, and the command prints that consequence. Also TTY-gated.
//
// Refusals print the catalogue code and exit 1 (the ceiling is exceeded, the directory is
// protected, a grant for it is already active); a usage error exits 2. The module reads no
// process environment.

import { isDirectoryGrantId } from "../core/directory-grants.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import { consumeOwnerProof, readGrantOwnerKey, writeOwnerProof } from "../session/directory-grant-store.js";
import type { CliResult, SendControlRequest } from "./main.js";

export interface GrantDirCliDeps {
  readonly socketPath: string;
  readonly stateDir: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // The working directory `--workspace` defaults to.
  readonly cwd: string;
  // Whether stdin is an interactive terminal; add and revoke are refused when it is not. Absent, the process's own stdin.
  readonly stdinIsTty?: () => boolean;
}

const USAGE =
  "Usage: realm grant-dir add --workspace <absolute path> --path <absolute dir> --reason <text> [--scope read-only|read-write] [--standing | --ttl <seconds>] | list | status | revoke <grant-id>, each with [--workspace <absolute path>] (add is the owner's grant of a subtree at the named scope, read-only and for the session by default; revoke ends a grant at the tool router at once and at the next session or sandbox build for access already held)";

// The consequence a revoke prints (§6 of the design): revocation is immediate where the
// daemon decides per call, and at the next build where an immutable ruleset or a live
// container already holds the directory.
const REVOKE_CONSEQUENCE =
  "the tool router stops resolving this grant's prefix at once; a confined session or sandbox already holding the directory keeps it until it exits or is next built";

type Parsed = {
  readonly workspace: string | undefined;
  readonly op: "add" | "list" | "status" | "revoke";
  readonly admin: boolean;
  readonly params: Readonly<Record<string, unknown>>;
};

// The words as `--flag value` pairs. A repeated or unknown flag, or a flag without a value, is undefined.
function flagsOf(words: readonly string[], allowed: readonly string[]): Map<string, string> | undefined {
  const flags = new Map<string, string>();
  for (let index = 0; index < words.length; index += 2) {
    const flag = words[index];
    const value = words[index + 1];
    if (flag === undefined || value === undefined || !allowed.includes(flag) || flags.has(flag)) {
      return undefined;
    }
    flags.set(flag, value);
  }
  return flags;
}

// A lifetime as a whole number of seconds from 1; the range the daemon accepts is its own check (SCHEMA_INVALID).
function ttlOf(text: string): number | undefined {
  return /^[1-9][0-9]{0,8}$/.test(text) ? Number(text) : undefined;
}

function parseWords(words: readonly string[]): Parsed | undefined {
  const [op, ...rest] = words;
  if (op === "add") {
    // --standing is the one value-less flag: lift it out where a flag stands, never where a value does.
    const pairWords = [...rest];
    let standing = false;
    for (let index = 0; index < pairWords.length; index += 2) {
      if (pairWords[index] === "--standing") {
        if (standing) {
          return undefined;
        }
        standing = true;
        pairWords.splice(index, 1);
        index -= 2;
      }
    }
    const flags = flagsOf(pairWords, ["--workspace", "--path", "--reason", "--scope", "--ttl"]);
    const path = flags?.get("--path");
    const reason = flags?.get("--reason");
    const scope = flags?.get("--scope");
    const ttlText = flags?.get("--ttl");
    const ttl = ttlText === undefined ? undefined : ttlOf(ttlText);
    if (
      flags === undefined ||
      path === undefined ||
      reason === undefined ||
      (scope !== undefined && scope !== "read-only" && scope !== "read-write") ||
      (ttlText !== undefined && ttl === undefined) ||
      (standing && ttl !== undefined)
    ) {
      return undefined;
    }
    return {
      op,
      admin: true,
      workspace: flags.get("--workspace"),
      params: {
        path,
        reason,
        ...(scope === undefined ? {} : { scope }),
        ...(standing ? { standing: true } : {}),
        ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
      },
    };
  }
  if (op === "revoke") {
    const [grantId, ...flagWords] = rest;
    const flags = flagsOf(flagWords, ["--workspace"]);
    if (flags === undefined || !isDirectoryGrantId(grantId)) {
      return undefined;
    }
    return { op, admin: true, workspace: flags.get("--workspace"), params: { grantId } };
  }
  if (op === "list" || op === "status") {
    const flags = flagsOf(rest, ["--workspace"]);
    return flags === undefined ? undefined : { op, admin: false, workspace: flags.get("--workspace"), params: {} };
  }
  return undefined;
}

// The text printed after the code of an add or revoke that was refused for want of an interactive terminal.
const NOT_INTERACTIVE_HINT = "granting needs an interactive terminal: stdin is not a TTY, so the owner must run it at a terminal";

function refusal(error: unknown, hint?: string): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: "", stderr: `realm grant-dir: ${error.code}${hint === undefined ? "" : ` (${hint})`}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    exitCode: 1,
    stdout: "",
    stderr: `realm grant-dir: ${code === "ENOENT" || code === "ECONNREFUSED" ? "REALM_NOT_ACTIVE" : "SCHEMA_INVALID"}\n`,
  };
}

// A confined caller cannot write the state directory: it sends no proof, and the daemon decides.
function ownerProof(stateDir: string): string | undefined {
  try {
    return writeOwnerProof(stateDir);
  } catch {
    return undefined;
  }
}

export async function runGrantDirCommand(words: readonly string[], deps: GrantDirCliDeps): Promise<CliResult> {
  const parsed = parseWords(words);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${USAGE}\n` };
  }
  if (parsed.admin && !(deps.stdinIsTty ?? ((): boolean => process.stdin.isTTY))()) {
    return refusal(makeRealmError("POLICY_DENIED"), NOT_INTERACTIVE_HINT);
  }
  const method = parsed.admin ? "directory-grants-admin" : "directory-grants";
  const proof = parsed.op === "revoke" ? ownerProof(deps.stateDir) : undefined;
  try {
    const selection = selectionOf(parsed.workspace ?? deps.cwd);
    const ownerKey = parsed.admin ? { ownerKey: readGrantOwnerKey(deps.stateDir) } : {};
    const reply = await deps.send(
      deps.socketPath,
      { id: 1, method, params: { selection, op: parsed.op, ...parsed.params, ...ownerKey, ...(proof === undefined ? {} : { proof }) } },
      deps.timeoutMs ?? CONTROL_TIMEOUT_MS[method],
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    const consequence = parsed.op === "revoke" ? `\nrevoked: ${REVOKE_CONSEQUENCE}\n` : "";
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result, null, 2)}\n${consequence}`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  } finally {
    // The daemon consumes the proof it needed; any other is removed here.
    consumeOwnerProof(deps.stateDir, proof);
  }
}
