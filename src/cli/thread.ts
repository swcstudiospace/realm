// realm thread: delta threads from the worktree registry (v19.0, Phase 120, FAB-05). Pure
// file read: no daemon is needed and nothing is written. The state directory arrives from the
// entry edge, so this module reads no environment.
//
//   realm thread list
//     Prints one JSON array of every registered thread, each object holding threadId,
//     graphId, sessionId, worktreeRoot and state, sorted by thread id.
//   realm thread status <threadId> | realm thread status --thread <threadId>
//     Prints the one thread's object as JSON. An unknown thread is SCHEMA_INVALID.
//
// Exit codes follow the other subcommands: 0 success, 1 a catalogue refusal, 2 a usage error
// or an unresolvable state directory.

import { ERROR_CATALOGUE, makeRealmError, type ErrorCode } from "../core/errors.js";
import { isSessionId } from "../session/paths.js";
import { listThreadEntries, readThreadEntry } from "../session/thread-registry.js";
import { refusalResult } from "./outcome.js";
import type { CliResult } from "./main.js";

const THREAD_USAGE = "Usage: realm thread list | realm thread status <threadId> | realm thread status --thread <threadId>";

export interface ThreadDeps {
  // Resolves the realm state directory beside the runtime configuration, as the other
  // state-dir CLI commands do; a failure is a catalogue code.
  readonly stateDir: () => { readonly stateDir: string } | { readonly code: ErrorCode };
}

type ThreadArgs =
  | { readonly op: "list" }
  | { readonly op: "status"; readonly threadId: string };

function parseThreadArgs(argv: readonly string[]): ThreadArgs | undefined {
  const [op, ...rest] = argv;
  if (op === "list" && rest.length === 0) {
    return { op: "list" };
  }
  if (op !== "status") {
    return undefined;
  }
  const [first, second, ...extra] = rest;
  if (first !== undefined && second === undefined && extra.length === 0 && isSessionId(first)) {
    return { op: "status", threadId: first };
  }
  if (first === "--thread" && second !== undefined && extra.length === 0 && isSessionId(second)) {
    return { op: "status", threadId: second };
  }
  return undefined;
}

// Runs `realm thread <argv>`. The words after `thread` arrive parsed; the state directory
// resolver is injectable for tests.
export function runThreadCommand(argv: readonly string[], deps: ThreadDeps): CliResult {
  const args = parseThreadArgs(argv);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${THREAD_USAGE}\n` };
  }
  const resolved = deps.stateDir();
  if ("code" in resolved) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `realm thread: cannot resolve a state directory (${resolved.code}: ${ERROR_CATALOGUE[resolved.code].reason})\n`,
    };
  }
  try {
    if (args.op === "list") {
      const threads = listThreadEntries(resolved.stateDir);
      return { exitCode: 0, stdout: `${JSON.stringify(threads, null, 2)}\n`, stderr: "" };
    }
    const thread = readThreadEntry(resolved.stateDir, args.threadId);
    if (thread === null) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { exitCode: 0, stdout: `${JSON.stringify(thread, null, 2)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusalResult("thread", error);
  }
}
