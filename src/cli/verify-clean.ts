// realm verify-clean: a clean-room verification sandbox (Realm 20, E14, SPE-51412). Two invocations:
//
//   realm verify-clean --workspace <abs> (--checkpoint <id> | --ref <ref>) [--gate] [--timeout-ms <n>]
//       [--builder-exit <n>] [--builder-output-digest <sha256>] [--host <host id>] -- <argv...>
//     Asks the daemon to build a one-shot, ephemeral sandbox from a copy of the named checkpoint or git ref of the bound
//     workspace, with egress denied, no git credentials and no host secrets, to run the argv in it, and to tear it down. The
//     self-verifying receipt of src/core/clean-room-receipt.ts goes to stdout as JSON. Exit 0 only when the command exited
//     0 and, when a builder result was named, agrees with it; exit 1 when it exited non-zero, timed out or disagreed with the
//     builder (the receipt is printed either way) or the call was refused. `--ref` pins the receipt to the commit the ref
//     resolved to. `--gate` refuses a checkpoint source (a checkpoint carries the builder's untracked and ignored state, so
//     only a commit is a pristine tree). `--builder-exit` and `--builder-output-digest` (the `outputDigest` of the builder's
//     own receipt) name what the builder says the command produced; the receipt records the comparison. A room is
//     exec-equivalent: under capability tokens (the default) pass `--host <id>`, and the CLI attaches as that host and
//     presents its token, which must grant `exec.argv`.
//
//   realm verify-clean --verify <receipt file> [--offline]
//     Re-computes the receipt's canonical digest and prints the verdict as JSON; exit 0 only when it is valid. The digest
//     proves the body is unchanged since issuance, not that the run happened (any body can be re-digested), so the receipt is
//     also looked up in the audit chain of its workspace session: the result line the daemon wrote for it names the digest.
//     A receipt the chain does not anchor is refused (the verdict names the anchor result); --offline skips the chain.
//
// The module reads no process.env: words arrive parsed, the socket path and the send function arrive in VerifyCleanDeps.

import { readFileSync } from "node:fs";
import { auditAnchorOf } from "../audit/receipt-anchor.js";
import { isCleanRoomReceiptShape, verifyCleanRoomReceipt, type CleanRoomReceipt } from "../core/clean-room-receipt.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import { isCleanRoomSource, type CleanRoomSource } from "../session/clean-room-stage.js";
import type { CliResult, SendControlRequest } from "./main.js";

interface VerifyCleanDeps {
  readonly socketPath: string;
  // The state directory whose audit chain --verify reads for the receipt's anchor.
  readonly stateDir: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // Test seam: reads a receipt file. Defaults to readFileSync.
  readonly readReceiptFile?: (path: string) => string;
}

const VERIFY_CLEAN_USAGE =
  "Usage: realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--gate] [--timeout-ms <ms>] [--builder-exit <n>] [--builder-output-digest <sha256>] [--host <host id>] -- <command argv...> | realm verify-clean --verify <receipt file>";

type VerifyCleanArgs =
  | {
      readonly mode: "run";
      readonly workspace: string;
      readonly source: CleanRoomSource;
      readonly argv: readonly string[];
      readonly timeoutMs: number | undefined;
      readonly gate: boolean;
      readonly builder: { readonly exitCode: number; readonly outputDigest?: string } | undefined;
      readonly host: string | undefined;
    }
  | { readonly mode: "verify"; readonly file: string };
  "Usage: realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--fence <fencing token>] [--timeout-ms <ms>] -- <command argv...> | realm verify-clean --verify <receipt file> [--offline]";

type VerifyCleanArgs =
  | { readonly mode: "run"; readonly workspace: string; readonly source: CleanRoomSource; readonly argv: readonly string[]; readonly timeoutMs: number | undefined; readonly fence: number | undefined }
  | { readonly mode: "verify"; readonly file: string; readonly offline: boolean };

function parseVerifyCleanArgs(words: readonly string[]): VerifyCleanArgs | undefined {
  const separator = words.indexOf("--");
  const allFlags = separator === -1 ? words : words.slice(0, separator);
  const offlineCount = allFlags.filter((word) => word === "--offline").length;
  const flags = allFlags.filter((word) => word !== "--offline");
  const argv = separator === -1 ? [] : words.slice(separator + 1);
  let workspace: string | undefined;
  let source: CleanRoomSource | undefined;
  let timeoutMs: number | undefined;
  let file: string | undefined;
  let gate = false;
  let builderExit: number | undefined;
  let builderDigest: string | undefined;
  let host: string | undefined;
  let fence: number | undefined;
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index];
    if (flag === "--gate" && !gate) {
      gate = true;
      index -= 1;
      continue;
    }
    const value = flags[index + 1];
    if (value === undefined) {
      return undefined;
    }
    if (flag === "--builder-exit" && builderExit === undefined && /^-?[0-9]+$/.test(value)) {
      builderExit = Number.parseInt(value, 10);
    } else if (flag === "--builder-output-digest" && builderDigest === undefined && /^[0-9a-f]{64}$/.test(value)) {
      builderDigest = value;
    } else if (flag === "--host" && host === undefined && /^[a-z][a-z0-9-]{0,31}$/.test(value)) {
      host = value;
    } else if (flag === "--workspace" && workspace === undefined) {
      workspace = value;
    } else if (flag === "--checkpoint" && source === undefined) {
      source = { kind: "checkpoint", id: value };
    } else if (flag === "--ref" && source === undefined) {
      source = { kind: "ref", ref: value };
    } else if (flag === "--timeout-ms" && timeoutMs === undefined && /^[0-9]+$/.test(value)) {
      timeoutMs = Number.parseInt(value, 10);
    } else if (flag === "--verify" && file === undefined) {
      file = value;
    } else if (flag === "--fence" && fence === undefined && /^[1-9][0-9]{0,15}$/.test(value)) {
      fence = Number(value);
    } else {
      return undefined;
    }
  }
  if (file !== undefined) {
    return workspace === undefined && source === undefined && timeoutMs === undefined && !gate && builderExit === undefined && builderDigest === undefined && host === undefined && separator === -1
      ? { mode: "verify", file }
      : undefined;
  }
  // A builder output digest is a comparison against a builder claim, which needs the claim's exit code.
  if (builderDigest !== undefined && builderExit === undefined) {
    return workspace === undefined && source === undefined && timeoutMs === undefined && fence === undefined && separator === -1 && offlineCount <= 1
      ? { mode: "verify", file, offline: offlineCount === 1 }
      : undefined;
  }
  if (offlineCount > 0) {
    return undefined;
  }
  if (workspace === undefined || !workspace.startsWith("/") || source === undefined || !isCleanRoomSource(source) || argv.length === 0) {
    return undefined;
  }
  const builder = builderExit === undefined ? undefined : { exitCode: builderExit, ...(builderDigest === undefined ? {} : { outputDigest: builderDigest }) };
  return { mode: "run", workspace, source, argv, timeoutMs, gate, builder, host };
}

// The capability token of the host the CLI attaches as, or undefined when capability tokens are off. The token is held in this
// call's closure only and is never printed.
async function tokenFor(host: string, selection: ReturnType<typeof selectionOf>, deps: VerifyCleanDeps): Promise<string | undefined> {
  const reply = await deps.send(deps.socketPath, { id: 1, method: "capability-attach", params: { selection, host } }, CONTROL_TIMEOUT_MS["capability-attach"]);
  if (reply.error !== undefined) {
    throw makeRealmError(reply.error.code, reply.error.causeCode);
  }
  const result: unknown = reply.result;
  if (typeof result === "object" && result !== null && "mode" in result) {
    if (result.mode === "off") {
      return undefined;
    }
    if (result.mode === "enforce" && "token" in result && typeof result.token === "string") {
      return result.token;
    }
  }
  throw makeRealmError("SCHEMA_INVALID");
  return { mode: "run", workspace, source, argv, timeoutMs, fence };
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

function runVerify(file: string, offline: boolean, deps: VerifyCleanDeps): CliResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse((deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(file)) as unknown;
  } catch (error: unknown) {
    return refusal(error instanceof SyntaxError ? makeRealmError("SCHEMA_INVALID") : error);
  }
  const verdict = verifyCleanRoomReceipt(parsed);
  // The audit chain of the receipt's workspace session holds the result line the daemon wrote when it issued the receipt.
  const anchor =
    offline || !verdict.valid || !isCleanRoomReceiptShape(parsed)
      ? "skipped"
      : auditAnchorOf(deps.stateDir, parsed.workspaceSessionId, { tool: "verify.clean", digest: parsed.digest });
  const valid = verdict.valid && (anchor === "skipped" || anchor === "anchored");
  const reason = valid || !verdict.valid ? verdict.reason : `unanchored:${anchor}`;
  return { exitCode: valid ? 0 : 1, stdout: `${JSON.stringify({ ...verdict, valid, reason, anchor })}\n`, stderr: valid ? "" : `realm verify-clean: the receipt is ${reason}\n` };
}

async function runRoom(args: Extract<VerifyCleanArgs, { mode: "run" }>, deps: VerifyCleanDeps): Promise<CliResult> {
  let selection;
  try {
    selection = selectionOf(args.workspace);
  } catch (error: unknown) {
    return refusal(error);
  }
  try {
    const token = args.host === undefined ? undefined : await tokenFor(args.host, selection, deps);
    const reply = await deps.send(
      deps.socketPath,
      {
        id: 1,
        method: "verify-clean",
        params: {
          selection,
          source: args.source,
          argv: args.argv,
          ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
          ...(args.gate ? { gate: true } : {}),
          ...(args.builder === undefined ? {} : { builder: args.builder }),
          ...(token === undefined ? {} : { token }),
        },
        params: { selection, source: args.source, argv: args.argv, ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }), ...(args.fence === undefined ? {} : { fence: args.fence }) },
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
    const disagrees = receipt.comparison !== null && !receipt.comparison.matches;
    const reasons = [
      ...(passed ? [] : [`the command ${receipt.outcome === "timeout" ? "timed out" : `exited ${String(receipt.exitCode)}`}`]),
      ...(disagrees ? ["the result differs from the builder's claim"] : []),
    ];
    return {
      exitCode: passed && !disagrees ? 0 : 1,
      stdout: `${JSON.stringify(receipt)}\n`,
      stderr: reasons.length === 0 ? "" : `realm verify-clean: ${reasons.join("; ")}\n`,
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
  return args.mode === "verify" ? Promise.resolve(runVerify(args.file, args.offline, deps)) : runRoom(args, deps);
}
