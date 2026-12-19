// realm crew: loop crews from the command line (Realm 20, E13, SPE-52108). create, status, handoff and dissolve send the `crew`
// control request and print its result as one JSON line; verify checks a handoff receipt offline, by its canonical content digest
// (and, when given, the crew and handoff it must name), and prints the verdict as one JSON line. Exit codes follow the other
// subcommands: 0 success (verify: the receipt is accepted), 1 a catalogue refusal (the code on stdout, a fixed reason on stderr) or
// a receipt that is refused, 2 a usage error.
//
// The reply of create and handoff carries the lease grant of the member that now holds the pipeline: its token is that member's
// credential, so a caller passes it only to that member's driver.
//
// The module reads no process.env: words arrive parsed, and the socket path and the send function arrive in CrewDeps.

import { readFileSync } from "node:fs";
import { handoffReceiptDigest, isCrewId, isCrewRole, isHandoffId, isHandoffReceipt, verifyHandoffReceipt } from "../core/crew-contract.js";
import { RealmError, makeRealmError } from "../core/errors.js";
import { isFencingToken } from "../core/lease-contract.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import type { CliResult, SendControlRequest } from "./main.js";

const CREW_USAGE =
  "Usage: realm crew create --member <role>=<absolute workspace path> --member <role>=<absolute workspace path> [--member ...] | realm crew status [--crew <id>] | realm crew handoff --crew <id> --token <fencing token> | realm crew dissolve --crew <id> | realm crew verify <receipt file> [--crew <id>] [--handoff <id>] (create, status, handoff and dissolve print the daemon's reply as one JSON line; verify prints the receipt verdict and exits 0 only when the receipt is accepted)";

export interface CrewDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // Reads a receipt file. Production reads the file; a test passes a fake.
  readonly readReceiptFile?: (path: string) => string;
}

type CrewArgs =
  | { readonly kind: "control"; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: "verify"; readonly file: string; readonly crewId: string | undefined; readonly handoffId: string | undefined };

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

// One `--member <role>=<path>` pair: the role, then the absolute path of its workspace.
function memberOf(text: string): { readonly role: string; readonly workspaceRoot: string } | undefined {
  const at = text.indexOf("=");
  const role = text.slice(0, at);
  const workspaceRoot = text.slice(at + 1);
  return at > 0 && isCrewRole(role) && workspaceRoot.startsWith("/") ? { role, workspaceRoot } : undefined;
}

function parseCreate(words: readonly string[]): CrewArgs | undefined {
  const members: { readonly role: string; readonly workspaceRoot: string }[] = [];
  for (let index = 0; index < words.length; index += 2) {
    const member = words[index] === "--member" ? memberOf(words[index + 1] ?? "") : undefined;
    if (member === undefined) {
      return undefined;
    }
    members.push(member);
  }
  return members.length === 0 ? undefined : { kind: "control", params: { op: "create", members } };
}

function parseCrewArgs(words: readonly string[]): CrewArgs | undefined {
  const [op, ...rest] = words;
  if (op === "create") {
    return parseCreate(rest);
  }
  if (op === "verify") {
    const [file, ...flagWords] = rest;
    const flags = file === undefined || file.startsWith("--") ? undefined : flagsOf(flagWords, ["--crew", "--handoff"]);
    const crewId = flags?.get("--crew");
    const handoffId = flags?.get("--handoff");
    if (file === undefined || flags === undefined || (crewId !== undefined && !isCrewId(crewId)) || (handoffId !== undefined && !isHandoffId(handoffId))) {
      return undefined;
    }
    return { kind: "verify", file, crewId, handoffId };
  }
  if (op === "status") {
    const flags = flagsOf(rest, ["--crew"]);
    const crewId = flags?.get("--crew");
    if (flags === undefined || (crewId !== undefined && !isCrewId(crewId))) {
      return undefined;
    }
    return { kind: "control", params: crewId === undefined ? { op } : { op, crewId } };
  }
  if (op === "dissolve" || op === "handoff") {
    const flags = flagsOf(rest, op === "handoff" ? ["--crew", "--token"] : ["--crew"]);
    const crewId = flags?.get("--crew");
    if (flags === undefined || !isCrewId(crewId)) {
      return undefined;
    }
    if (op === "dissolve") {
      return { kind: "control", params: { op, crewId } };
    }
    const tokenText = flags.get("--token");
    const token = tokenText !== undefined && /^[0-9]+$/.test(tokenText) ? Number.parseInt(tokenText, 10) : undefined;
    return isFencingToken(token) ? { kind: "control", params: { op, crewId, token } } : undefined;
  }
  return undefined;
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm crew: ${error.reason}\n` };
  }
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: "realm crew: the daemon did not answer on its control socket\n" };
  }
  return { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm crew: the request failed\n" };
}

function verifyReceipt(args: Extract<CrewArgs, { kind: "verify" }>, deps: CrewDeps): CliResult {
  let raw: string;
  try {
    raw = (deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(args.file);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm crew: the receipt file could not be read: ${args.file}\n` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = undefined;
  }
  const verdict = verifyHandoffReceipt(parsed, { ...(args.crewId === undefined ? {} : { crewId: args.crewId }), ...(args.handoffId === undefined ? {} : { handoffId: args.handoffId }) });
  const body = isHandoffReceipt(parsed) ? { ...verdict, recomputedDigest: handoffReceiptDigest(parsed) } : verdict;
  return { exitCode: verdict.accepted ? 0 : 1, stdout: `${JSON.stringify(body)}\n`, stderr: "" };
}

export async function runCrewCommand(words: readonly string[], deps: CrewDeps): Promise<CliResult> {
  const args = parseCrewArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${CREW_USAGE}\n` };
  }
  if (args.kind === "verify") {
    return verifyReceipt(args, deps);
  }
  try {
    const reply = await deps.send(deps.socketPath, { id: 1, method: "crew", params: args.params }, deps.timeoutMs ?? CONTROL_TIMEOUT_MS.crew);
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}
