// realm preflight: the binding check as a callable fabric service (Realm 20,
// E6, SPE-51390) and the seam a loop presents a binding receipt to (E1,
// SPE-51387). Two invocations:
//
//   realm preflight --workspace <abs> [--ttl-seconds <n>]
//     Evaluates the workspace's live binding — the daemon session active
//     and the designated session's broker answering — and, on a pass,
//     issues the binding receipt of src/core/binding-receipt.ts as JSON
//     on stdout (exit 0). On a failed evaluation it prints the evaluation
//     JSON and exits 1: a failed evaluation issues no credential.
//
//   realm preflight --verify <receipt file> --workspace <abs>
//     The phase seam: parses the presented receipt, re-evaluates the named
//     binding's liveness for the seam's workspace, and prints the seam
//     verdict JSON of the receipt contract; exit 0 only when accepted.
//
// Callers are loops (Core, Substrate) at loop start and at phase seams: the
// receipt digest proves only self-consistency (it recomputes from its own
// body), not issuance — anyone can recompute it over a forged body, so a
// consumer can cite the digest alone only as a self-consistency witness,
// never as proof the pre-flight ever ran. The verdict still goes through
// the contract seam with the supported host, window, and live binding.
// The module's live probes are seams: tests
// inject fakes, production wires the daemon control socket and the broker
// dial-probe.
//
// The doctor's muse-ssh presence marker is deliberately not a probe here:
// it is written by the confined MCP process at attach and removed at close
// (src/host/boot-observer.ts), so it is live only while a client call is
// in flight — gating issuance on it would refuse exactly the standalone
// loop-start call this service exists to serve. The binding's stable live
// facts are the daemon's session state and the designated broker's answer.

import { readFileSync } from "node:fs";
import {
  BINDING_RECEIPT_CONTRACT_ID,
  BINDING_RECEIPT_SUPPORTED_HOST,
  BINDING_RECEIPT_VERSION,
  BINDING_RECEIPT_MAX_TTL_SECONDS,
  BINDING_RECEIPT_MIN_TTL_SECONDS,
  isBindingReceipt,
  issueBindingReceipt,
  verifyBindingReceipt,
  type BindingCheck,
} from "../core/binding-receipt.js";
import { dialWithin } from "../core/timeout.js";
import type { EventEmitter } from "../events/emitter.js";
import { createEventFabric, emitReceiptIssued } from "../events/fabric.js";
import { selectionOf } from "../daemon/client.js";
import type { ControlReply } from "../daemon/channel.js";
import type { EnvironmentLike } from "../session/paths.js";
import { brokerSocketPathFor } from "./ssh-broker.js";
import type { CliResult, SendControlRequest } from "./main.js";

export const PREFLIGHT_USAGE =
  "Usage: realm preflight --workspace <absolute path> [--ttl-seconds <seconds>] | realm preflight --verify <receipt file> --workspace <absolute path> (issue prints the binding receipt JSON and exits 0 on a pass, or the evaluation JSON and exit 1 on a failure; verify prints the seam verdict JSON and exits 0 only when the receipt is accepted)";

// The one host whose binding a version 1 pre-flight evaluates: the
// designated-session binding the loops run on. Another host is a usage
// error in this version, never a silent pass. Aliased to the contract's
// supported host so the seam and the contract cannot drift.
const SUPPORTED_HOST = BINDING_RECEIPT_SUPPORTED_HOST;

// The broker dial-probe bound: the same order as the broker's own liveness
// probe in src/cli/ssh-broker.ts, whose dial decides whether a broker
// directory is stale. A hung socket stub must not read as a live broker.
const BROKER_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;

const CHECK_SESSION = "daemon-session-active";
const CHECK_BROKER = "designated-broker-live";

// Local copy of the bounded id shape (the pattern is never shared, per
// src/core/binding-receipt.ts and src/cli/ssh-broker.ts): the daemon's
// session id is an untrusted field, so it is validated before it reaches
// the broker probe or receipt issuance. A malformed id is a failed check,
// never a crash or a socket path traversal.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// What the daemon's status reply says about one workspace's session.
export interface SessionReading {
  readonly state: string;
  readonly sessionId: string | undefined;
}

export interface PreflightDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  readonly env: EnvironmentLike;
  readonly now: () => Date;
  // Probe seams (the doctor-options pattern): tests inject fakes so no
  // daemon, socket or state directory is touched.
  readonly statusOf?: (workspace: string) => Promise<SessionReading | undefined>;
  readonly brokerLive?: (sessionId: string) => Promise<boolean>;
  readonly readReceiptFile?: (path: string) => string;
  // The state directory whose events spool a successful issuance is reported to (E19). Absent, and with no `events` emitter,
  // nothing is emitted. The CLI passes its resolved state directory; the report never fails the issuance.
  readonly stateDir?: string;
  // The emitter the issuance is reported to, instead of one built over stateDir. A test seam.
  readonly events?: EventEmitter;
}

interface PreflightArgs {
  readonly workspace: string;
  readonly ttlSeconds: number | undefined;
  readonly verify: string | undefined;
}

function parsePreflightArgs(words: readonly string[]): PreflightArgs | undefined {
  let workspace: string | undefined;
  let ttlSeconds: number | undefined;
  let verify: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--workspace") {
      if (workspace !== undefined) {
        return undefined;
      }
      workspace = words[index + 1];
      index += 1;
    } else if (word === "--ttl-seconds") {
      if (ttlSeconds !== undefined) {
        return undefined;
      }
      const raw = words[index + 1];
      index += 1;
      if (raw === undefined || !/^[0-9]+$/.test(raw)) {
        return undefined;
      }
      ttlSeconds = Number.parseInt(raw, 10);
      if (ttlSeconds < BINDING_RECEIPT_MIN_TTL_SECONDS || ttlSeconds > BINDING_RECEIPT_MAX_TTL_SECONDS) {
        return undefined;
      }
    } else if (word === "--verify") {
      if (verify !== undefined) {
        return undefined;
      }
      verify = words[index + 1];
      index += 1;
      if (verify === undefined) {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  if (workspace === undefined || !workspace.startsWith("/") || workspace.length <= 1 || workspace.split("/").includes("..")) {
    return undefined;
  }
  if (verify !== undefined && ttlSeconds !== undefined) {
    return undefined;
  }
  return { workspace, ttlSeconds, verify };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The production status probe: one control-socket status request for the
// workspace's selection. An error reply or an absent daemon is no reading.
async function defaultStatusOf(deps: PreflightDeps, workspace: string): Promise<SessionReading | undefined> {
  let reply: ControlReply;
  try {
    reply = await deps.send(
      deps.socketPath,
      { id: 1, method: "status", params: { selection: selectionOf(workspace) } },
      deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  } catch {
    return undefined;
  }
  if (reply.error !== undefined || !isRecord(reply.result)) {
    return undefined;
  }
  const snapshot = isRecord(reply.result["snapshot"]) ? reply.result["snapshot"] : undefined;
  const state = snapshot !== undefined && typeof snapshot["state"] === "string" ? snapshot["state"] : undefined;
  const sessionId =
    typeof reply.result["sessionId"] === "string"
      ? reply.result["sessionId"]
      : snapshot !== undefined && typeof snapshot["sessionId"] === "string"
        ? snapshot["sessionId"]
        : undefined;
  if (state === undefined) {
    return undefined;
  }
  return { state, sessionId };
}

// The production broker probe: a dial of the session's broker socket, the
// broker's own liveness test. Any failure — refusal, absence, timeout — is
// not live (fail-closed).
async function defaultBrokerLive(deps: PreflightDeps, sessionId: string): Promise<boolean> {
  try {
    const socket = await dialWithin(brokerSocketPathFor(sessionId, undefined, deps.env), BROKER_PROBE_TIMEOUT_MS, "TOOL_TIMEOUT");
    socket.destroy();
    return true;
  } catch {
    return false;
  }
}

interface EvaluatedCheck extends BindingCheck {
  readonly detail: string;
}

interface BindingEvaluation {
  readonly pass: boolean;
  readonly sessionId: string | undefined;
  readonly checks: readonly EvaluatedCheck[];
}

// Evaluates the workspace's live binding on the two facts a loop
// credential rests on. Every probe is fail-closed: a probe that throws is a
// failed check with the failure named, never a pass.
async function evaluateBinding(deps: PreflightDeps, workspace: string): Promise<BindingEvaluation> {
  const checks: EvaluatedCheck[] = [];
  let reading: SessionReading | undefined;
  try {
    reading = await (deps.statusOf ?? ((target) => defaultStatusOf(deps, target)))(workspace);
  } catch {
    reading = undefined;
  }
  const rawSessionId = reading?.sessionId;
  const sessionId = rawSessionId !== undefined && SESSION_ID_PATTERN.test(rawSessionId) ? rawSessionId : undefined;
  checks.push({
    id: CHECK_SESSION,
    outcome: reading !== undefined && reading.state === "active" && sessionId !== undefined ? "pass" : "fail",
    detail:
      reading === undefined
        ? "the daemon did not answer a status request for the workspace"
        : reading.state !== "active"
          ? `the daemon reports the session ${reading.state}`
          : rawSessionId === undefined
            ? "the daemon reports the session active without a session id"
            : sessionId === undefined
              ? "the daemon reports a malformed session id"
              : `the daemon reports session ${sessionId} active`,
  });
  let broker = false;
  if (sessionId !== undefined) {
    try {
      broker = await (deps.brokerLive ?? ((id) => defaultBrokerLive(deps, id)))(sessionId);
    } catch {
      broker = false;
    }
  }
  checks.push({
    id: CHECK_BROKER,
    outcome: broker ? "pass" : "fail",
    detail:
      sessionId === undefined
        ? "no session id to probe the designated broker for"
        : broker
          ? `the designated broker for session ${sessionId} answers at its socket`
          : `the designated broker for session ${sessionId} does not answer at its socket`,
  });
  return { pass: checks.every((check) => check.outcome === "pass"), sessionId, checks };
}

async function runIssue(deps: PreflightDeps, args: PreflightArgs): Promise<CliResult> {
  const evaluation = await evaluateBinding(deps, args.workspace);
  if (!evaluation.pass || evaluation.sessionId === undefined) {
    const verdict = {
      issued: false,
      contractId: BINDING_RECEIPT_CONTRACT_ID,
      contractVersion: BINDING_RECEIPT_VERSION,
      workspace: args.workspace,
      sessionId: evaluation.sessionId ?? null,
      checks: evaluation.checks,
    };
    return {
      exitCode: 1,
      stdout: `${JSON.stringify(verdict)}\n`,
      stderr: `realm preflight: the binding evaluation failed for ${args.workspace}; no receipt issued\n`,
    };
  }
  let receipt: ReturnType<typeof issueBindingReceipt>;
  try {
    receipt = issueBindingReceipt({
      workspace: args.workspace,
      sessionId: evaluation.sessionId,
      host: SUPPORTED_HOST,
      checks: evaluation.checks.map((check) => ({ id: check.id, outcome: check.outcome })),
      issuedAt: deps.now(),
      ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
    });
  } catch {
    const verdict = {
      issued: false,
      contractId: BINDING_RECEIPT_CONTRACT_ID,
      contractVersion: BINDING_RECEIPT_VERSION,
      workspace: args.workspace,
      sessionId: evaluation.sessionId,
      checks: evaluation.checks,
    };
    return {
      exitCode: 1,
      stdout: `${JSON.stringify(verdict)}\n`,
      stderr: `realm preflight: the binding evaluation failed for ${args.workspace}; no receipt issued\n`,
    };
  }
  const fabric = deps.events === undefined && deps.stateDir !== undefined ? createEventFabric({ stateDir: deps.stateDir, clock: deps.now }) : undefined;
  const events = deps.events ?? fabric;
  if (events !== undefined) {
    emitReceiptIssued(events, receipt);
  }
  fabric?.close();
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(receipt)}\n`,
    stderr: `realm preflight: binding receipt issued for ${args.workspace} (session ${receipt.sessionId}), expires ${receipt.expiresAt}\n`,
  };
}

async function runVerify(deps: PreflightDeps, args: PreflightArgs): Promise<CliResult> {
  const verifyPath = args.verify as string;
  let raw: string;
  try {
    raw = (deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(verifyPath);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm preflight: the receipt file could not be read: ${verifyPath}\n` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = undefined;
  }
  // The seam's own live re-evaluation: the binding the receipt names is live
  // only while the seam's workspace still runs that session and its
  // designated broker still answers.
  let reading: SessionReading | undefined;
  try {
    reading = await (deps.statusOf ?? ((target) => defaultStatusOf(deps, target)))(args.workspace);
  } catch {
    reading = undefined;
  }
  const liveSessionId =
    reading !== undefined && reading.sessionId !== undefined && SESSION_ID_PATTERN.test(reading.sessionId) ? reading.sessionId : undefined;
  let bindingLive = false;
  if (reading !== undefined && reading.state === "active" && liveSessionId !== undefined) {
    try {
      bindingLive = await (deps.brokerLive ?? ((id) => defaultBrokerLive(deps, id)))(liveSessionId);
    } catch {
      bindingLive = false;
    }
  }
  const baseVerdict = verifyBindingReceipt(parsed, {
    workspace: args.workspace,
    sessionId: liveSessionId ?? "",
    now: deps.now(),
    bindingLive,
  });
  const receipt = isBindingReceipt(parsed) ? parsed : undefined;
  // The seam guards the muse-ssh binding only: a well-formed receipt over
  // another host (with recomputed digests) is a binding mismatch here, even
  // though the contract alone would accept its shape. Well-formed is not
  // enough: the receipt must carry exactly the two probes this seam
  // re-evaluated (daemon-session-active, designated-broker-live), otherwise
  // an arbitrary all-pass set with recomputed digests would verify without
  // the pre-flight ever having run. A prior refusal (digest, window,
  // liveness) still speaks first; only an otherwise accepted receipt is
  // downgraded.
  const checkSetMatchesProbes =
    receipt !== undefined &&
    receipt.checks.length === 2 &&
    receipt.checks[0]?.id === CHECK_SESSION &&
    receipt.checks[1]?.id === CHECK_BROKER;
  const verdict =
    receipt !== undefined && (!checkSetMatchesProbes || receipt.host !== SUPPORTED_HOST) && baseVerdict.accepted
      ? { accepted: false as const, contractId: BINDING_RECEIPT_CONTRACT_ID, contractVersion: BINDING_RECEIPT_VERSION, reason: "binding-mismatch" as const }
      : baseVerdict;
  const out = {
    ...verdict,
    workspace: args.workspace,
    sessionId: receipt?.sessionId ?? null,
    digest: receipt?.digest ?? null,
  };
  return {
    exitCode: verdict.accepted ? 0 : 1,
    stdout: `${JSON.stringify(out)}\n`,
    stderr: `realm preflight: seam verdict for ${args.workspace}: ${verdict.reason}\n`,
  };
}

// realm preflight: issue a binding receipt on a live PASS, or present one
// at a phase seam with --verify. Malformed invocations are usage errors.
export async function runPreflightCommand(words: readonly string[], deps: PreflightDeps): Promise<CliResult> {
  const args = parsePreflightArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${PREFLIGHT_USAGE}\n` };
  }
  return args.verify === undefined ? runIssue(deps, args) : runVerify(deps, args);
}
