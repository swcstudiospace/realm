// realm lease: the session lease from the command line (Realm 20, E5, SPE-51389). status, acquire, renew and release send the
// `lease` control request for one workspace's session and print its result as one JSON line; verify checks a wedge reap
// receipt offline, by its canonical content digest (and, when given, the digest the audit chain line carries), and prints the
// verdict as one JSON line. Exit codes follow the other subcommands: 0 success (verify: the receipt is accepted), 1 a catalogue
// refusal (the code on stdout, a fixed reason on stderr) or a receipt that is refused, 2 a usage error.
//
// The module reads no process.env: words arrive parsed, and the socket path and the send function arrive in LeaseDeps.

import { readFileSync } from "node:fs";
import { RealmError, makeRealmError } from "../core/errors.js";
import { isFencingToken, isLeaseHolder, isReapReceipt, reapReceiptDigest, verifyReapReceipt } from "../core/lease-contract.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import type { CliResult, SendControlRequest } from "./main.js";

const LEASE_USAGE =
  "Usage: realm lease status --workspace <absolute path> | realm lease acquire --holder <id> --workspace <absolute path> | realm lease renew|release --holder <id> --token <fencing token> --workspace <absolute path> | realm lease verify <receipt file> [--audit-digest <sha256>] (status, acquire, renew and release print the daemon's reply as one JSON line; verify prints the receipt verdict and exits 0 only when the receipt is accepted)";

export interface LeaseDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // Reads a receipt file. Production reads the file; a test passes a fake.
  readonly readReceiptFile?: (path: string) => string;
}

type LeaseArgs =
  | { readonly kind: "control"; readonly workspace: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: "verify"; readonly file: string; readonly auditDigest: string | undefined };

const OPS_WITH_HOLDER = ["acquire", "renew", "release"];
const DIGEST = /^[0-9a-f]{64}$/;

// The flags of one op: each at most once. Anything unknown, repeated or missing its value is a usage error (undefined).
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

function parseLeaseArgs(words: readonly string[]): LeaseArgs | undefined {
  const [op, ...rest] = words;
  if (op === "verify") {
    const [file, ...flagWords] = rest;
    const flags = file === undefined || file.startsWith("--") ? undefined : flagsOf(flagWords, ["--audit-digest"]);
    const auditDigest = flags?.get("--audit-digest");
    if (file === undefined || flags === undefined || (auditDigest !== undefined && !DIGEST.test(auditDigest))) {
      return undefined;
    }
    return { kind: "verify", file, auditDigest };
  }
  if (op !== "status" && op !== "acquire" && op !== "renew" && op !== "release") {
    return undefined;
  }
  const withHolder = OPS_WITH_HOLDER.includes(op);
  const withToken = op === "renew" || op === "release";
  const flags = flagsOf(rest, ["--workspace", ...(withHolder ? ["--holder"] : []), ...(withToken ? ["--token"] : [])]);
  const workspace = flags?.get("--workspace");
  const holder = flags?.get("--holder");
  const tokenText = flags?.get("--token");
  if (flags === undefined || workspace === undefined || !workspace.startsWith("/") || flags.size !== 1 + (withHolder ? 1 : 0) + (withToken ? 1 : 0)) {
    return undefined;
  }
  if (!withHolder) {
    return { kind: "control", workspace, params: { op } };
  }
  if (!isLeaseHolder(holder)) {
    return undefined;
  }
  if (!withToken) {
    return { kind: "control", workspace, params: { op, holder } };
  }
  const token = tokenText !== undefined && /^[0-9]+$/.test(tokenText) ? Number.parseInt(tokenText, 10) : undefined;
  return isFencingToken(token) ? { kind: "control", workspace, params: { op, holder, token } } : undefined;
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm lease: ${error.reason}\n` };
  }
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: "realm lease: the daemon did not answer on its control socket\n" };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm lease: the request failed\n" };
}

function verifyReceipt(args: Extract<LeaseArgs, { kind: "verify" }>, deps: LeaseDeps): CliResult {
  let raw: string;
  try {
    raw = (deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(args.file);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm lease: the receipt file could not be read: ${args.file}\n` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = undefined;
  }
  const verdict = verifyReapReceipt(parsed, args.auditDigest === undefined ? {} : { auditDigest: args.auditDigest });
  // The recomputed digest is the one to compare with the audit chain line of the reap (its sha256 member).
  const body = isReapReceipt(parsed) ? { ...verdict, recomputedDigest: reapReceiptDigest(parsed) } : verdict;
  return { exitCode: verdict.accepted ? 0 : 1, stdout: `${JSON.stringify(body)}\n`, stderr: "" };
}

export async function runLeaseCommand(words: readonly string[], deps: LeaseDeps): Promise<CliResult> {
  const args = parseLeaseArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${LEASE_USAGE}\n` };
  }
  if (args.kind === "verify") {
    return verifyReceipt(args, deps);
  }
  try {
    const selection = selectionOf(args.workspace);
    const reply = await deps.send(deps.socketPath, { id: 1, method: "lease", params: { selection, ...args.params } }, deps.timeoutMs ?? CONTROL_TIMEOUT_MS.lease);
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}
