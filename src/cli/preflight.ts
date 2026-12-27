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
// Callers are loops (Core, Substrate) at loop start and at phase seams. A receipt
// is a credential, not a digest: it carries an Ed25519 signature (the daemon's
// anchor key, src/cli/receipt-authority.ts) over its own digest, so only the
// holder of the key makes a receipt this seam accepts, and it names the
// session's binding instance (the runner epoch and the lease fencing counter),
// so a down and up, a reap, a reset or a fence invalidates it. Acquire the
// session lease before the pre-flight: an acquire advances the counter. The
// workspace in a receipt is the realpath of the requested workspace. The window
// is checked with a bounded clock-skew leeway and against the issuer's own record of when it issued the receipt on the monotonic
// clock (the issuance register, src/session/receipt-register.ts), so a rewound clock cannot extend it. Every issuance and every
// presentation, accepted or refused, is an audit pair in the session's audit
// chain and an event (src/cli/receipt-seam.ts). The module's live probes are
// seams: tests inject fakes, production wires the daemon control socket, the
// broker dial-probe and the state directory.
//
// The muse-ssh presence marker is deliberately not a probe for muse-ssh:
// it is written by the confined MCP process at attach and removed at close
// (src/host/boot-observer.ts), so it is live only while a client call is
// in flight — gating issuance on it would refuse exactly the standalone
// loop-start call this service exists to serve. The binding's stable live
// facts are the daemon's session state and the designated broker's answer.
// Every other host has no broker: its second fact is a live presence marker
// of that host attached to the evaluated session.

import { readFileSync, realpathSync } from "node:fs";
import type { AuditEntryInput } from "../audit/log.js";
import {
  BINDING_RECEIPT_CONTRACT_ID,
  BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
  BINDING_RECEIPT_DEFAULT_HOST,
  bindingCheckIdsFor,
  BINDING_RECEIPT_VERSION,
  BINDING_RECEIPT_MAX_TTL_SECONDS,
  BINDING_RECEIPT_MIN_TTL_SECONDS,
  issueBindingReceipt,
  verifyBindingReceipt,
  type BindingCheck,
} from "../core/binding-receipt.js";
import { dialWithin } from "../core/timeout.js";
import { readPresence } from "../host/presence.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import type { EventEmitter } from "../events/emitter.js";
import { emitReceiptIssued } from "../events/fabric.js";
import { selectionOf } from "../daemon/client.js";
import type { ControlReply } from "../daemon/channel.js";
import { sessionIdOfWorkspace, type EnvironmentLike } from "../session/paths.js";
import { authorityOf, receiptAuthorityOver, type ReceiptAuthoritySource } from "./receipt-authority.js";
import { appendSeamPair, presentedDigestOf, recordSeamVerdict, withSeamEvents } from "./receipt-seam.js";
import { brokerSocketPathFor } from "./ssh-broker.js";
import type { CliResult, SendControlRequest } from "./main.js";

export const PREFLIGHT_USAGE =
  "Usage: realm preflight --workspace <absolute path> [--host <id>] [--ttl-seconds <seconds>] | realm preflight --verify <receipt file> --workspace <absolute path> [--host <id>] (issue prints the binding receipt JSON and exits 0 on a pass, or the evaluation JSON and exit 1 on a failure; verify prints the seam verdict JSON and exits 0 only when the receipt is accepted)";

// The broker dial-probe bound: the same order as the broker's own liveness
// probe in src/cli/ssh-broker.ts, whose dial decides whether a broker
// directory is stale. A hung socket stub must not read as a live broker.
const BROKER_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;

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
  // Whether the host has a live attach to the session (every host but muse-ssh), instead of the presence markers under stateDir.
  readonly hostLive?: (host: HostId, sessionId: string) => Promise<boolean>;
  readonly readReceiptFile?: (path: string) => string;
  // The state directory whose events spool a successful issuance is reported to (E19). Absent, and with no `events` emitter,
  // nothing is emitted. The CLI passes its resolved state directory; the report never fails the issuance.
  readonly stateDir?: string;
  // The emitter the issuance is reported to, instead of one built over stateDir. A test seam.
  readonly events?: EventEmitter;
  // The audit writer of the seam's records, instead of appendAudit over stateDir. A test seam; a throw refuses the call.
  readonly audit?: (entry: AuditEntryInput) => void;
  // The signing key, the trusted public key and the binding instance, instead of those read from stateDir. A test seam. With
  // neither this nor stateDir, no receipt is issued and every presented receipt is unauthenticated.
  readonly authority?: ReceiptAuthoritySource | undefined;
  // The realpath of a workspace argument, instead of realpathSync. A test seam.
  readonly realpathOf?: (path: string) => string;
  // The clock-skew leeway of the window check, instead of BINDING_RECEIPT_DEFAULT_SKEW_SECONDS.
  readonly skewSeconds?: number;
}

function authoritySourceOf(deps: PreflightDeps): ReceiptAuthoritySource | undefined {
  return deps.authority ?? (deps.stateDir === undefined ? undefined : receiptAuthorityOver(deps.stateDir, deps.now));
}

interface PreflightArgs {
  readonly workspace: string;
  readonly ttlSeconds: number | undefined;
  readonly verify: string | undefined;
  readonly host: HostId;
}

function parsePreflightArgs(words: readonly string[]): PreflightArgs | undefined {
  let workspace: string | undefined;
  let ttlSeconds: number | undefined;
  let verify: string | undefined;
  let host: HostId | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--host") {
      const named = words[index + 1];
      index += 1;
      const known = HOST_IDS.find((id) => id === named);
      if (host !== undefined || known === undefined) {
        return undefined;
      }
      host = known;
    } else if (word === "--workspace") {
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
  return { workspace, ttlSeconds, verify, host: host ?? BINDING_RECEIPT_DEFAULT_HOST };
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

// The production host probe: a presence marker of a live `realm mcp|acp --host <id>` process whose attach to this session
// succeeded. A marker of another session, or of a refused, failed or lost attach, does not count. No state directory, or a
// marker directory that cannot be read, is not live (fail-closed).
async function defaultHostLive(deps: PreflightDeps, host: HostId, sessionId: string): Promise<boolean> {
  return deps.stateDir !== undefined && (await readPresence(deps.stateDir, host, { attachedSessionId: sessionId })).live > 0;
}

// The second fact of a host's binding (bindingCheckIdsFor): the designated broker for muse-ssh, a live attach of the host to
// the session for every other. A probe that throws is not live. It needs no running sandbox and writes nothing, so
// `realm reset run` asks it before it stops anything.
export async function bindingProbe(deps: PreflightDeps, host: HostId, sessionId: string): Promise<boolean> {
  try {
    if (host === BINDING_RECEIPT_DEFAULT_HOST) {
      return await (deps.brokerLive ?? ((id) => defaultBrokerLive(deps, id)))(sessionId);
    }
    return await (deps.hostLive ?? ((named, id) => defaultHostLive(deps, named, id)))(host, sessionId);
  } catch {
    return false;
  }
}

function probeDetail(host: HostId, sessionId: string | undefined, live: boolean): string {
  if (sessionId === undefined) {
    return host === BINDING_RECEIPT_DEFAULT_HOST ? "no session id to probe the designated broker for" : `no session id to probe host ${host} for`;
  }
  if (host === BINDING_RECEIPT_DEFAULT_HOST) {
    return `the designated broker for session ${sessionId} ${live ? "answers" : "does not answer"} at its socket`;
  }
  return live ? `host ${host} is attached to session ${sessionId}` : `no live attach of host ${host} to session ${sessionId}`;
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
async function evaluateBinding(deps: PreflightDeps, workspace: string, host: HostId): Promise<BindingEvaluation> {
  const checks: EvaluatedCheck[] = [];
  const [sessionCheck = "", hostCheck = ""] = bindingCheckIdsFor(host);
  let reading: SessionReading | undefined;
  try {
    reading = await (deps.statusOf ?? ((target) => defaultStatusOf(deps, target)))(workspace);
  } catch {
    reading = undefined;
  }
  const rawSessionId = reading?.sessionId;
  const sessionId = rawSessionId !== undefined && SESSION_ID_PATTERN.test(rawSessionId) ? rawSessionId : undefined;
  checks.push({
    id: sessionCheck,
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
  const live = sessionId !== undefined && (await bindingProbe(deps, host, sessionId));
  checks.push({ id: hostCheck, outcome: live ? "pass" : "fail", detail: probeDetail(host, sessionId, live) });
  return { pass: checks.every((check) => check.outcome === "pass"), sessionId, checks };
}

// The session id a presented value names, when it is a bounded id; never an arbitrary string.
function presentedSessionOf(value: unknown): string | null {
  const id = isRecord(value) ? value["sessionId"] : undefined;
  return typeof id === "string" && SESSION_ID_PATTERN.test(id) ? id : null;
}

function issueRefusal(workspace: string, sessionId: string | undefined, checks: readonly EvaluatedCheck[], reason: string | undefined): CliResult {
  const verdict = {
    issued: false,
    contractId: BINDING_RECEIPT_CONTRACT_ID,
    contractVersion: BINDING_RECEIPT_VERSION,
    workspace,
    sessionId: sessionId ?? null,
    ...(reason === undefined ? {} : { reason }),
    checks,
  };
  return {
    exitCode: 1,
    stdout: `${JSON.stringify(verdict)}\n`,
    stderr: `realm preflight: the binding evaluation failed for ${workspace}${reason === undefined ? "" : ` (${reason})`}; no receipt issued\n`,
  };
}

async function runIssue(deps: PreflightDeps, args: PreflightArgs): Promise<CliResult> {
  const evaluation = await evaluateBinding(deps, args.workspace, args.host);
  if (!evaluation.pass || evaluation.sessionId === undefined) {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, undefined);
  }
  // The issuance proof and the binding instance: with no signing key, or no readable instance (runner record, lease store), no
  // credential exists to issue.
  const source = authoritySourceOf(deps);
  const signer = source?.signer();
  if (signer === undefined) {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, "no-signing-key");
  }
  const instance = source?.instanceOf(evaluation.sessionId);
  if (instance === undefined) {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, "binding-instance-unreadable");
  }
  let receipt: ReturnType<typeof issueBindingReceipt>;
  try {
    receipt = issueBindingReceipt({
      workspace: args.workspace,
      sessionId: evaluation.sessionId,
      host: args.host,
      checks: evaluation.checks.map((check) => ({ id: check.id, outcome: check.outcome })),
      issuedAt: deps.now(),
      instance,
      signer,
      ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
    });
  } catch {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, undefined);
  }
  // The issuer's register records the issuance (on the monotonic clock) before the credential is handed out, so a seam that holds
  // the register can bound the receipt's window against it (FF-R-11): a receipt the register cannot record is not issued.
  try {
    source?.recordIssuance?.(receipt);
  } catch {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, "issuance-unrecorded");
  }
  // The issuance is anchored in the audit chain before the credential is handed out: a receipt whose issuance cannot be recorded
  // is not issued.
  const correlationId = appendSeamPair(deps, { sessionId: receipt.sessionId, tool: "binding.issue", refused: false, digest: receipt.digest, host: receipt.host });
  if (correlationId === undefined) {
    return issueRefusal(args.workspace, evaluation.sessionId, evaluation.checks, "audit-unavailable");
  }
  withSeamEvents(deps, (events) => {
    emitReceiptIssued(events, receipt, correlationId);
  });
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
  // only while the seam's workspace still runs that session and the named
  // host's probe still passes.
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
    bindingLive = await bindingProbe(deps, args.host, liveSessionId);
  }
  const verdict = verifyBindingReceipt(parsed, {
    workspace: args.workspace,
    sessionId: liveSessionId ?? "",
    host: args.host,
    now: deps.now(),
    bindingLive,
    authority: authorityOf(authoritySourceOf(deps), liveSessionId),
    skewSeconds: deps.skewSeconds ?? BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
  });
  const digest = presentedDigestOf(parsed);
  const out = {
    ...verdict,
    workspace: args.workspace,
    sessionId: presentedSessionOf(parsed),
    digest,
  };
  // The verdict is recorded before it is handed out; a verdict the audit chain refused is not given.
  const recorded = recordSeamVerdict(
    deps,
    {
      sessionId: liveSessionId ?? sessionIdOfWorkspace(args.workspace),
      seam: "verify",
      accepted: verdict.accepted,
      reason: verdict.reason,
      digest,
    },
    args.host,
  );
  if (!recorded) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ...out, accepted: false, reason: "audit-unavailable" })}\n`,
      stderr: `realm preflight: seam verdict for ${args.workspace}: audit-unavailable (the verdict could not be recorded)\n`,
    };
  }
  return {
    exitCode: verdict.accepted ? 0 : 1,
    stdout: `${JSON.stringify(out)}\n`,
    stderr: `realm preflight: seam verdict for ${args.workspace}: ${verdict.reason}\n`,
  };
}

// realm preflight: issue a binding receipt on a live PASS, or present one
// at a phase seam with --verify. Malformed invocations are usage errors. The
// workspace is canonicalised (realpath) first, so one session has one receipt
// spelling; a workspace that does not resolve is a usage error.
export async function runPreflightCommand(words: readonly string[], deps: PreflightDeps): Promise<CliResult> {
  const args = parsePreflightArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${PREFLIGHT_USAGE}\n` };
  }
  let workspace: string;
  try {
    workspace = (deps.realpathOf ?? ((path) => realpathSync(path)))(args.workspace);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm preflight: the workspace does not resolve: ${args.workspace}\n` };
  }
  const canonical: PreflightArgs = { ...args, workspace };
  return canonical.verify === undefined ? runIssue(deps, canonical) : runVerify(deps, canonical);
}
