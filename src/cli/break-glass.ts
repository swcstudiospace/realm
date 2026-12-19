// realm break-glass (Realm 20, E20): the time-boxed, audited widening of a session's confinement, over the daemon's break-glass
// control methods. The base policy file is never edited; a grant is a record in the daemon's store that always expires.
//
//   realm break-glass request --grant <host:port|absolute path> --reason <text> --ttl <seconds> [--workspace <absolute path>]
//     Records a PENDING request and prints it (its id included). It widens nothing.
//   realm break-glass approve <request-id> [--ttl <seconds>] [--workspace <absolute path>]
//     The OWNER's decision, a local action on the user-only control socket: turns the pending request into an active grant of
//     at most the policy's breakGlass.maxTtlSeconds. It is not a tool and no host capability token reaches it. It is refused
//     (POLICY_DENIED, nothing sent) unless stdin is a terminal: only an owner at an interactive terminal approves, never a
//     script, a pipe or an agent's non-interactive shell.
//   realm break-glass list | status [--workspace <absolute path>]
//     Prints the session's requests and grants with the status that holds now, or the settings and counts.
//   realm break-glass revoke <request-id> [--workspace <absolute path>]
//     Ends a pending request or an active grant at once; the effective rules revert on the same call.
//
// Refusals print the catalogue code and exit 1 (the feature is off, the grant is outside the ceiling, the request is not
// pending); a usage error exits 2. The module reads no process environment.

import { isBreakGlassRequestId } from "../core/break-glass.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import type { CliResult, SendControlRequest } from "./main.js";

export interface BreakGlassCliDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // The working directory `--workspace` defaults to.
  readonly cwd: string;
  // Whether stdin is an interactive terminal; approve is refused when it is not. Absent, the process's own stdin.
  readonly stdinIsTty?: () => boolean;
}

const USAGE =
  "Usage: realm break-glass request --grant <host:port|absolute path> --reason <text> --ttl <seconds> | approve <request-id> [--ttl <seconds>] | list | status | revoke <request-id>, each with [--workspace <absolute path>] (request records a pending request and widens nothing; approve is the owner's decision and grants at most the policy's maxTtlSeconds; every grant expires on its own)";

type Parsed = {
  readonly workspace: string | undefined;
  readonly op: "request" | "approve" | "list" | "status" | "revoke";
  readonly params: Readonly<Record<string, unknown>>;
};

// The words as `--flag value` pairs after the operand the operation takes (none, or one request id). A repeated or unknown
// flag, or a flag without a value, is undefined.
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
  if (op === "request") {
    const flags = flagsOf(rest, ["--grant", "--reason", "--ttl", "--workspace"]);
    const grant = flags?.get("--grant");
    const reason = flags?.get("--reason");
    const ttl = ttlOf(flags?.get("--ttl") ?? "");
    return flags === undefined || grant === undefined || reason === undefined || ttl === undefined
      ? undefined
      : { op, workspace: flags.get("--workspace"), params: { grant, reason, ttlSeconds: ttl } };
  }
  if (op === "approve" || op === "revoke") {
    const [requestId, ...flagWords] = rest;
    const flags = flagsOf(flagWords, op === "approve" ? ["--ttl", "--workspace"] : ["--workspace"]);
    if (flags === undefined || !isBreakGlassRequestId(requestId)) {
      return undefined;
    }
    const ttlText = flags.get("--ttl");
    const ttl = ttlText === undefined ? undefined : ttlOf(ttlText);
    if (ttlText !== undefined && ttl === undefined) {
      return undefined;
    }
    return { op, workspace: flags.get("--workspace"), params: { requestId, ...(ttl === undefined ? {} : { ttlSeconds: ttl }) } };
  }
  if (op === "list" || op === "status") {
    const flags = flagsOf(rest, ["--workspace"]);
    return flags === undefined ? undefined : { op, workspace: flags.get("--workspace"), params: {} };
  }
  return undefined;
}

// The text printed after the code of an approve that was refused for want of an interactive terminal.
const NOT_INTERACTIVE_HINT = "approve needs an interactive terminal: stdin is not a TTY, so the owner must run it at a terminal";

function refusal(error: unknown, hint?: string): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: "", stderr: `realm break-glass: ${error.code}${hint === undefined ? "" : ` (${hint})`}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    exitCode: 1,
    stdout: "",
    stderr: `realm break-glass: ${code === "ENOENT" || code === "ECONNREFUSED" ? "REALM_NOT_ACTIVE" : "SCHEMA_INVALID"}\n`,
  };
}

export async function runBreakGlassCommand(words: readonly string[], deps: BreakGlassCliDeps): Promise<CliResult> {
  const parsed = parseWords(words);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${USAGE}\n` };
  }
  const approve = parsed.op === "approve";
  if (approve && !(deps.stdinIsTty ?? ((): boolean => process.stdin.isTTY))()) {
    return refusal(makeRealmError("POLICY_DENIED"), NOT_INTERACTIVE_HINT);
  }
  try {
    const selection = selectionOf(parsed.workspace ?? deps.cwd);
    const reply = await deps.send(
      deps.socketPath,
      {
        id: 1,
        method: approve ? "break-glass-approve" : "break-glass",
        params: { selection, ...(approve ? {} : { op: parsed.op }), ...parsed.params },
      },
      deps.timeoutMs ?? CONTROL_TIMEOUT_MS[approve ? "break-glass-approve" : "break-glass"],
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result, null, 2)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}
