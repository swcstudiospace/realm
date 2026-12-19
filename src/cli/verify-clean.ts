// realm verify-clean: a clean-room verification sandbox (Realm 20, E14, SPE-51412). Two invocations:
//
//   realm verify-clean --workspace <abs> (--checkpoint <id> | --ref <ref>) [--timeout-ms <n>] -- <argv...>
//     Asks the daemon to build a one-shot, ephemeral sandbox from a copy of the named checkpoint or git ref of the bound
//     workspace, with egress denied, no git credentials and no host secrets, to run the argv in it, and to tear it down. The
//     self-verifying receipt of src/core/clean-room-receipt.ts goes to stdout as JSON. Exit 0 only when the command exited
//     0; exit 1 when it exited non-zero or timed out (the receipt is printed either way) or the call was refused.
//
//   realm verify-clean --verify <receipt file>
//     Re-computes the receipt's canonical digest and prints the verdict as JSON; exit 0 only when it is valid. The digest
//     proves the body is unchanged since issuance, not that the run happened.
//
// The module reads no process.env: words arrive parsed, the socket path and the send function arrive in VerifyCleanDeps.

import { readFileSync } from "node:fs";
import { verifyCleanRoomReceipt, type CleanRoomReceipt } from "../core/clean-room-receipt.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import { isCleanRoomSource, type CleanRoomSource } from "../session/clean-room-stage.js";
import type { CliResult, SendControlRequest } from "./main.js";

interface VerifyCleanDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // Test seam: reads a receipt file. Defaults to readFileSync.
  readonly readReceiptFile?: (path: string) => string;
}

const VERIFY_CLEAN_USAGE =
  "Usage: realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--timeout-ms <ms>] -- <command argv...> | realm verify-clean --verify <receipt file>";

type VerifyCleanArgs =
  | { readonly mode: "run"; readonly workspace: string; readonly source: CleanRoomSource; readonly argv: readonly string[]; readonly timeoutMs: number | undefined }
  | { readonly mode: "verify"; readonly file: string };

function parseVerifyCleanArgs(words: readonly string[]): VerifyCleanArgs | undefined {
  const separator = words.indexOf("--");
  const flags = separator === -1 ? words : words.slice(0, separator);
  const argv = separator === -1 ? [] : words.slice(separator + 1);
  let workspace: string | undefined;
  let source: CleanRoomSource | undefined;
  let timeoutMs: number | undefined;
  let file: string | undefined;
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index];
    const value = flags[index + 1];
    if (value === undefined) {
      return undefined;
    }
    if (flag === "--workspace" && workspace === undefined) {
      workspace = value;
    } else if (flag === "--checkpoint" && source === undefined) {
      source = { kind: "checkpoint", id: value };
    } else if (flag === "--ref" && source === undefined) {
      source = { kind: "ref", ref: value };
    } else if (flag === "--timeout-ms" && timeoutMs === undefined && /^[0-9]+$/.test(value)) {
      timeoutMs = Number.parseInt(value, 10);
    } else if (flag === "--verify" && file === undefined) {
      file = value;
    } else {
      return undefined;
    }
  }
  if (file !== undefined) {
    return workspace === undefined && source === undefined && timeoutMs === undefined && separator === -1 ? { mode: "verify", file } : undefined;
  }
  if (workspace === undefined || !workspace.startsWith("/") || source === undefined || !isCleanRoomSource(source) || argv.length === 0) {
    return undefined;
  }
  return { mode: "run", workspace, source, argv, timeoutMs };
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm verify-clean: ${error.reason}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  const message = error instanceof Error ? error.message : "unknown failure";
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: `realm verify-clean: ${message}\n` };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: `realm verify-clean: ${message}\n` };
}

function runVerify(file: string, deps: VerifyCleanDeps): CliResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse((deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(file)) as unknown;
  } catch (error: unknown) {
    return refusal(error instanceof SyntaxError ? makeRealmError("SCHEMA_INVALID") : error);
  }
  const verdict = verifyCleanRoomReceipt(parsed);
  return { exitCode: verdict.valid ? 0 : 1, stdout: `${JSON.stringify(verdict)}\n`, stderr: verdict.valid ? "" : `realm verify-clean: the receipt is ${verdict.reason}\n` };
}

async function runRoom(args: Extract<VerifyCleanArgs, { mode: "run" }>, deps: VerifyCleanDeps): Promise<CliResult> {
  let selection;
  try {
    selection = selectionOf(args.workspace);
  } catch (error: unknown) {
    return refusal(error);
  }
  try {
    const reply = await deps.send(
      deps.socketPath,
      {
        id: 1,
        method: "verify-clean",
        params: { selection, source: args.source, argv: args.argv, ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }) },
      },
      deps.timeoutMs ?? CONTROL_TIMEOUT_MS["verify-clean"],
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    // The daemon's receipt is checked before it is relayed: a reply that is not a valid receipt is never printed as one.
    if (!verifyCleanRoomReceipt(reply.result).valid) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const receipt = reply.result as CleanRoomReceipt;
    const passed = receipt.outcome === "exited" && receipt.exitCode === 0;
    return {
      exitCode: passed ? 0 : 1,
      stdout: `${JSON.stringify(receipt)}\n`,
      stderr: passed ? "" : `realm verify-clean: the command ${receipt.outcome === "timeout" ? "timed out" : `exited ${String(receipt.exitCode)}`}\n`,
    };
  } catch (error: unknown) {
    return refusal(error);
  }
}

export function runVerifyCleanCommand(words: readonly string[], deps: VerifyCleanDeps): Promise<CliResult> {
  const args = parseVerifyCleanArgs(words);
  if (args === undefined) {
    return Promise.resolve({ exitCode: 2, stdout: "", stderr: `${VERIFY_CLEAN_USAGE}\n` });
  }
  return args.mode === "verify" ? Promise.resolve(runVerify(args.file, deps)) : runRoom(args, deps);
}
