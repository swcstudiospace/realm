// Daemon control client. A typed face over the control channel: each method sends one request
// through sendRequest (channel.ts), bounded by that method's CONTROL_TIMEOUT_MS entry, and checks
// the reply shape before returning it. The client owns no socket: every request dials, exchanges
// one NDJSON line, and closes. close() ends the client, so later requests refuse with
// REALM_NOT_ACTIVE; requests already in flight finish within their own bounds. Every failure
// leaves this module as a RealmError carrying a catalogue code. The module reads no environment
// and spawns no process.
//
// A client is built for one selection: a canonical workspace root and the session id it maps to. The selection is
// fixed at construction and never inferred from the socket or from a previous up, and every selected request carries
// it. close() marks this client closed and affects no other client and no session; a client holds no session state,
// so a new client for the same selection starts from nothing. The one thing a host client holds is the capability token
// it was given at attach (CAPT-06): a variable of the connectDaemon closure, in no property, log or error. Each client
// names its own random instance id at attach, so clients of one host never supersede each other's tokens.

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { ERROR_CODES, makeRealmError, RealmError } from "../core/errors.js";
import { STATES } from "../core/states.js";
import { STATUS_LABELS } from "../core/status.js";
import type { StateSnapshot } from "../core/state-machine.js";
import type { DisplayStatus } from "../core/status.js";
import {
  CONTROL_TIMEOUT_MS,
  isControlErrorDetail,
  parseControlSelection,
  selectionParams,
  sendRequest,
  type ControlMethod,
  type ControlReply,
  type ControlRequest,
  type ControlSelection,
  type Tenancy,
} from "./channel.js";
import { isCorrelationId } from "../observe/ids.js";
import { isMetricsSnapshot, type MetricsSnapshot } from "../observe/metrics.js";
import type { StatusValue, ToolOutcome } from "../tools/dispatch.js";
import type { PolicyMode } from "../contract/validate.js";
import type { HostId } from "../host/types.js";
import type { HostIdentity } from "../capability/host-identity.js";
import type { BlockedStep, RollbackPlan, RollbackReceipt, ReplayDone } from "../rollback/replay.js";
import { isSessionId, sessionIdOfWorkspace } from "../session/paths.js";
import type { SessionQuotaUsage } from "../quotas/quotas.js";
import type { LeaseView } from "../core/lease-contract.js";
import type { LeaseClientReply, LeaseClientRequest } from "../core/lease-contract.js";
import { leaseReplyOf } from "./lease-reply.js";
import type { DriftSummary } from "../health/drift.js";
import type { HealthSummary } from "../health/slo.js";
// The status value plus the policy mode the daemon reports (src/contract/validate.ts PolicyMode).
// notice is present only when the daemon's startup reap destroyed a previous sandbox; it is user-facing text.
export interface DaemonStatus extends StatusValue {
  readonly mode: PolicyMode;
  readonly notice?: string;
  // boundRoot is the realpath of the root the daemon is pinned to, on status and up replies. Absent from a daemon that predates
  // the field: the host then cannot know the root, so it keeps no client whose up was refused.
  readonly boundRoot?: string;
  // The session id of the pinned root (contract C4). Every status and up reply carries it.
  readonly sessionId: string;
  // The per-project quota line (Phase 62). Present on status replies whose inventory read finished
  // inside the bound; older daemons omit it.
  readonly usage?: SessionQuotaUsage;
  // The session lease (E5): present when the daemon enforces leases and the session has a lease or a wedge reap receipt. Older
  // daemons omit it. The fencing token is never reported.
  readonly lease?: LeaseView;
  // The health verdict (Realm 20 E12) and drift summary (Realm 20 E11) the daemon's monitor reports for the session. Absent from a
  // daemon that predates them, runs no monitor, or has not judged the session yet.
  readonly health?: HealthSummary;
  readonly drift?: DriftSummary;
}

export interface DaemonClient {
  // Reads the daemon's lifecycle snapshot, its display status, and its policy mode.
  status(): Promise<DaemonStatus>;
  // Asks the daemon to create the sandbox for this client's workspace root (idempotent).
  up(options?: { readonly graphId?: string; readonly tenancy?: Tenancy }): Promise<DaemonStatus>;
  // Dispatches one raw ToolCall. A refusal is a resolved ToolOutcome, not a throw. Same signature
  // as Pick<ToolDispatcher, "call">, so the MCP server and ACP adapter accept the client unchanged.
  // The optional context carries the caller's correlation id (Phase 64): a valid id is sent as the
  // channel field, anything else (absent or malformed) sends no field and the daemon mints over it. The optional fence (E5) is the
  // fencing token of the lease the caller holds: a mutating call on a leased session runs only under its current token.
  call(tool: unknown, context?: { readonly correlationId?: string; readonly fence?: number }): Promise<ToolOutcome>;
  // Derives a rollback plan for the session: the replayable prefix of the chain
  // above toSeq, the first unrestorable step, and the plan digest. Refuses with
  // ROLLBACK_REFUSED when the chain is broken or the range is empty.
  rollbackPlan(toSeq: number): Promise<RollbackPlan>;
  // Executes a confirmed plan: the digest must match the re-derived plan or the
  // call refuses. Returns the stop-with-receipt outcome, never a partial throw.
  rollbackExecute(toSeq: number, planDigest: string, context?: { readonly fence?: number }): Promise<RollbackReceipt>;
  // Reads the in-memory counters. Absent daemon is REALM_NOT_ACTIVE; there is no local report.
  metrics(): Promise<MetricsSnapshot>;
  // The session lease of this client's workspace (E5): read the policy cadence, acquire, renew or release. A refusal is the
  // daemon's catalogue code (LEASE_HELD, LEASE_STALE_TOKEN, SESSION_FENCED, POLICY_DENIED while leases are off). Optional because
  // only a host that takes a lease (src/host/host-lease.ts) uses it: a fake client that never leases need not implement it.
  lease?(request: LeaseClientRequest): Promise<LeaseClientReply>;
  // Ends the client. Idempotent. Later requests refuse with REALM_NOT_ACTIVE.
  close(): void;
}

const KNOWN_STATES: readonly string[] = STATES;
const KNOWN_LABELS: readonly string[] = Object.values(STATUS_LABELS);
const KNOWN_CODES: readonly string[] = ERROR_CODES;

// The policy mode union (src/contract/validate.ts). The Record gives one entry per PolicyMode member,
// so adding a mode fails to compile here until this list is updated.
const POLICY_MODE_FLAGS: Readonly<Record<PolicyMode, true>> = { advisory: true, "fail-closed": true };
const KNOWN_MODES: readonly string[] = Object.keys(POLICY_MODE_FLAGS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStateSnapshot(value: unknown): value is StateSnapshot {
  return (
    isRecord(value) &&
    typeof value["state"] === "string" &&
    KNOWN_STATES.includes(value["state"]) &&
    typeof value["reason"] === "string" &&
    typeof value["contractVersion"] === "string" &&
    typeof value["lastTransitionAt"] === "string"
  );
}

function isDisplayStatus(value: unknown): value is DisplayStatus {
  return (
    isRecord(value) &&
    typeof value["label"] === "string" &&
    KNOWN_LABELS.includes(value["label"]) &&
    typeof value["reason"] === "string" &&
    typeof value["lastTransitionAt"] === "string"
  );
}

function isStatusValue(value: unknown): value is StatusValue {
  return isRecord(value) && isStateSnapshot(value["snapshot"]) && isDisplayStatus(value["display"]);
}

function isPolicyMode(value: unknown): value is PolicyMode {
  return typeof value === "string" && KNOWN_MODES.includes(value);
}

function isDaemonStatus(value: unknown): value is DaemonStatus {
  return (
    isRecord(value) &&
    isPolicyMode(value["mode"]) &&
    (value["notice"] === undefined || typeof value["notice"] === "string") &&
    (value["boundRoot"] === undefined || typeof value["boundRoot"] === "string") &&
    (typeof value["sessionId"] === "string" && isSessionId(value["sessionId"])) &&
    isStatusValue(value)
  );
}

function isToolOutcome(value: unknown): value is ToolOutcome {
  if (!isRecord(value)) {
    return false;
  }
  if (value["outcome"] === "refused") {
    const tool = value["tool"];
    const code = value["code"];
    const causeCode = value["causeCode"];
    return (
      (tool === null || typeof tool === "string") &&
      typeof code === "string" &&
      KNOWN_CODES.includes(code) &&
      typeof value["retryable"] === "boolean" &&
      (causeCode === undefined || (typeof causeCode === "string" && KNOWN_CODES.includes(causeCode)))
    );
  }
  if (value["outcome"] === "done") {
    return typeof value["tool"] === "string" && "value" in value;
  }
  return false;
}

function isReplayStep(value: unknown): value is { kind: string; seq: number; correlationId: string; path: string } {
  return (
    isRecord(value) &&
    (value["kind"] === "restore" || value["kind"] === "delete-created") &&
    typeof value["seq"] === "number" &&
    Number.isInteger(value["seq"]) &&
    typeof value["correlationId"] === "string" &&
    typeof value["path"] === "string"
  );
}

function isBlockedStep(value: unknown): value is BlockedStep {
  return (
    isRecord(value) &&
    typeof value["seq"] === "number" &&
    Number.isInteger(value["seq"]) &&
    typeof value["correlationId"] === "string" &&
    typeof value["tool"] === "string" &&
    typeof value["reason"] === "string"
  );
}

function isRollbackPlan(value: unknown): value is RollbackPlan {
  if (!isRecord(value)) {
    return false;
  }
  const steps = value["steps"];
  const blockedAt = value["blockedAt"];
  const pending = value["pending"];
  return (
    typeof value["sessionId"] === "string" &&
    typeof value["toSeq"] === "number" &&
    typeof value["headSeq"] === "number" &&
    Array.isArray(steps) &&
    steps.every(isReplayStep) &&
    (blockedAt === null || isBlockedStep(blockedAt)) &&
    Array.isArray(pending) &&
    pending.every((seq) => typeof seq === "number") &&
    typeof value["sessionFields"] === "string" &&
    typeof value["digest"] === "string" &&
    /^[0-9a-f]{64}$/.test(value["digest"])
  );
}

function isReplayDone(value: unknown): value is ReplayDone {
  return (
    isRecord(value) &&
    (value["kind"] === "restore" || value["kind"] === "delete-created") &&
    typeof value["seq"] === "number" &&
    Number.isInteger(value["seq"])
  );
}

function isRollbackReceipt(value: unknown): value is RollbackReceipt {
  if (!isRecord(value)) {
    return false;
  }
  const done = value["done"];
  const blockedAt = value["blockedAt"];
  const pending = value["pending"];
  return (
    typeof value["planDigest"] === "string" &&
    /^[0-9a-f]{64}$/.test(value["planDigest"]) &&
    Array.isArray(done) &&
    done.every(isReplayDone) &&
    (blockedAt === null || isBlockedStep(blockedAt)) &&
    Array.isArray(pending) &&
    pending.every((seq) => typeof seq === "number") &&
    typeof value["completedAt"] === "string"
  );
}

// The one derivation of a selection in src/: the realpath of the workspace root and the session id that root maps to.
// An empty path (which realpath would read as the working directory) or one that does not resolve is POLICY_DENIED,
// as bindRoot refuses it.
export function selectionOf(workspaceRoot: string): ControlSelection {
  if (workspaceRoot === "") {
    throw makeRealmError("POLICY_DENIED");
  }
  let real: string;
  try {
    real = realpathSync(workspaceRoot);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  return { workspaceRoot: real, sessionId: sessionIdOfWorkspace(real) };
}

// The control-channel `down` for one workspace, as the CLI sends it. A daemon refusal rethrows as its catalogue code. A host
// boot path never calls it; the Omp /realm-down command does, on the user's explicit action.
export async function sendDown(socketPath: string, workspaceRoot: string): Promise<void> {
  const reply = await sendRequest(
    socketPath,
    { id: 1, method: "down", params: { selection: selectionOf(workspaceRoot) } },
    { timeoutMs: CONTROL_TIMEOUT_MS.down },
  );
  if (reply.error !== undefined) {
    throw makeRealmError(reply.error.code);
  }
}

// What a host client adds to the plain one (CAPT-06, D-32-08). Without a host the client never attaches and never sends a
// token member, so its behaviour is the behaviour of a client from before capability tokens.
export interface ConnectDaemonOptions {
  // The host id this client attaches as. realm mcp and realm acp pass their --host id and the Omp extension passes omp.
  // realm status, realm checkpoint and the doctor pass none.
  readonly host?: HostId;
  // Loads the host's SIWS signing identity, called only when an attach carries or answers a challenge.
  // Injected by the host entry, which owns the environment and the key file; this module reads no
  // environment. Absent: the client attaches bare, which a siws daemon refuses.
  readonly loadSiwsIdentity?: () => HostIdentity;
  // Milliseconds. Test seam for the renewal and the mode off cache; defaults to Date.now.
  readonly now?: () => number;
}

// A token is renewed this long before its expiry, and a mode off answer is remembered for this long.
const RENEW_MARGIN_MS = 120_000;
const MODE_OFF_MEMORY_MS = 60_000;
// The token bound mirrors the channel's: the rcap2 wire bound, which an rcap1 token sits far below.
// The challenge bound only refuses a reply that cannot be a SIWS message (a few hundred characters).
const MAX_TOKEN_CHARS = 8192;
const MAX_CHALLENGE_CHARS = 2048;

type AttachReply =
  | { readonly mode: "off" }
  | { readonly mode: "enforce"; readonly token: string; readonly expiresAt: number }
  | { readonly mode: "enforce"; readonly challenge: { readonly message: string; readonly requestId: string } };

// The three shapes of the capability-attach reply: off, a token, or (under siws auth) a challenge to sign.
// Anything else is SCHEMA_INVALID. The token is read here and never put in an error, a log or a property: the
// caller keeps it in a closure.
function attachReplyOf(value: unknown): AttachReply {
  if (isRecord(value) && value["mode"] === "off") {
    return { mode: "off" };
  }
  if (isRecord(value) && value["mode"] === "enforce") {
    const challenge = value["challenge"];
    if (challenge !== undefined) {
      if (isRecord(challenge)) {
        const message = challenge["message"];
        const requestId = challenge["requestId"];
        if (
          typeof message === "string" &&
          message.length <= MAX_CHALLENGE_CHARS &&
          typeof requestId === "string" &&
          requestId.length <= 64
        ) {
          return { mode: "enforce", challenge: { message, requestId } };
        }
      }
      throw makeRealmError("SCHEMA_INVALID");
    }
    const token = value["token"];
    const expiresAt = value["expiresAt"];
    if (typeof token === "string" && token.length <= MAX_TOKEN_CHARS && typeof expiresAt === "number" && Number.isSafeInteger(expiresAt)) {
      return { mode: "enforce", token, expiresAt };
    }
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// One client for one selection. The selection is validated here, before any socket is opened: up's shape first,
// then status's shape. Its params are copied, so the fixed selection cannot be changed after construction.
export function connectDaemon(
  socketPath: string,
  selection: ControlSelection,
  options: ConnectDaemonOptions = {},
): DaemonClient {
  parseControlSelection("up", { workspaceRoot: selection.workspaceRoot });
  parseControlSelection("status", { selection });
  const selected = selectionParams(selection);
  const { host } = options;
  const now = options.now ?? ((): number => Date.now());
  const clientId = randomUUID();
  let nextId = 0;
  let closed = false;
  // The capability token, held only here: a variable of this closure, never a property of the client, never logged, never put
  // in an error. expiresAtMs is the token's expiry; offUntilMs is when a mode off (or older daemon) answer is asked again.
  const held: { token: string | undefined; expiresAtMs: number; offUntilMs: number; pending: Promise<string | undefined> | undefined } = {
    token: undefined,
    expiresAtMs: 0,
    offUntilMs: 0,
    pending: undefined,
  };
  // Errors that never received a daemon reply (transport failures from sendRequest). A reply error is proof the
  // daemon answered, so an attach that failed that way demonstrably did not establish a new token; a transport
  // failure after a minting send is not proof, and the renewal fallback must not treat the held token as live.
  const transportFailures = new WeakSet<object>();

  // One request over the channel. sendRequest dials a fresh connection per request, so concurrent
  // calls from one client are in flight at the daemon at the same time; nothing here single-flights
  // them (the shared capability attach below is the one deliberate exception).
  // A reply detail that passes the wire bound attaches as an own enumerable property and extends the message
  // past the catalogue reason, the same text the daemon's own refused error carries; an invalid detail is
  // SCHEMA_INVALID. Channel failures already arrive as RealmError; any other throw can only come from encoding the
  // request body (a value JSON cannot serialize), so it maps to SCHEMA_INVALID.
  const request = async (method: ControlMethod, params?: unknown): Promise<unknown> => {
    if (closed) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    nextId += 1;
    const message: ControlRequest =
      params === undefined ? { id: nextId, method } : { id: nextId, method, params };
    let reply: ControlReply;
    try {
      reply = await sendRequest(socketPath, message, { timeoutMs: CONTROL_TIMEOUT_MS[method] });
    } catch (error: unknown) {
      const failure = error instanceof RealmError ? error : makeRealmError("SCHEMA_INVALID");
      transportFailures.add(failure);
      throw failure;
    }
    if (reply.error !== undefined) {
      const { code, causeCode, detail } = reply.error;
      if (detail !== undefined && !isControlErrorDetail(detail)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const refused = makeRealmError(code, causeCode);
      if (detail !== undefined) {
        Object.defineProperty(refused, "detail", {
          value: detail,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        refused.message = `${refused.reason} ${detail}`;
      }
      throw refused;
    }
    return reply.result;
  };

  // The token for the next tool request, or undefined when none is to be sent: no host, a daemon whose mode is off (asked
  // again after MODE_OFF_MEMORY_MS), or an older daemon that does not know the method (its SCHEMA_INVALID is read as off,
  // which is right because such a daemon enforces nothing). The first call, and any call within RENEW_MARGIN_MS of the
  // expiry, attaches. Concurrent callers share one attach. The held token is replaced only by an answer from the daemon; a
  // failed attach is thrown as its RealmError unless the held token has not expired yet, which is then used.
  const attach = async (attachAs: HostId, mintState: { uncertain: boolean }): Promise<string | undefined> => {
    const at = now();
    // The SIWS identity, loaded only when the entry injected a loader. Under siws auth the first request
    // carries the address and the daemon answers with a challenge to sign; under label auth the address
    // member is inert and the token comes back at once. A loader that fails falls back to a bare attach,
    // which a siws daemon refuses: the failure stays closed either way.
    let identity: HostIdentity | undefined;
    if (options.loadSiwsIdentity !== undefined) {
      try {
        identity = options.loadSiwsIdentity();
      } catch {
        identity = undefined;
      }
    }
    // A daemon from before per-client records refuses the client member as SCHEMA_INVALID; the attach is then sent
    // without it. A SCHEMA_INVALID answer to that one too means a daemon that does not know the method.
    let named = true;
    const send = (members: Readonly<Record<string, string>>): Promise<unknown> =>
      request("capability-attach", { ...selected, host: attachAs, ...(named ? { client: clientId } : {}), ...members });
    // A send that can mint: uncertainty is set before it and cleared only by a received daemon refusal (or by a
    // reply classifying as off/challenge below), never by a lost or malformed reply.
    const sendMinting = async (members: Readonly<Record<string, string>>): Promise<unknown> => {
      mintState.uncertain = true;
      try {
        return await send(members);
      } catch (error: unknown) {
        if (!transportFailures.has(error as object)) {
          mintState.uncertain = false;
        }
        throw error;
      }
    };
    const opening = identity === undefined ? {} : { address: identity.address };
    const off = (): void => {
      mintState.uncertain = false;
      held.token = undefined;
      held.offUntilMs = at + MODE_OFF_MEMORY_MS;
    };
    // A transport failure (no daemon reply received) is not an old-daemon shape refusal: retrying bare would
    // send a second minting attach after a reply whose loss proves nothing about whether a token was minted.
    const unknownShape = (error: unknown): boolean =>
      error instanceof RealmError && error.code === "SCHEMA_INVALID" && !transportFailures.has(error);
    let answer: unknown;
    try {
      answer = await sendMinting(opening);
    } catch (error: unknown) {
      if (!unknownShape(error)) {
        throw error;
      }
      named = false;
      try {
        answer = await sendMinting(opening);
      } catch (bare: unknown) {
        if (!unknownShape(bare)) {
          throw bare;
        }
        off();
        return undefined;
      }
    }
    // A reply that is none of the shapes is SCHEMA_INVALID and is thrown: only the daemon's own refusal means an older daemon.
    let reply = attachReplyOf(answer);
    if (reply.mode === "enforce" && "challenge" in reply) {
      mintState.uncertain = false;
      // The confirm step: sign the challenge's exact message bytes and send the signature back. A second
      // challenge, or a challenge with no identity to sign it, is a protocol violation (SCHEMA_INVALID).
      if (identity === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const signature = Buffer.from(identity.sign(new TextEncoder().encode(reply.challenge.message))).toString("base64url");
      // No bare retry for a confirm: the bare-retry fallback applies only to the opening send above. A
      // SCHEMA_INVALID confirm (old daemon/shape refusal) propagates; re-sending the opening bare could mint
      // a label token or new challenge after a confirm that may have been processed, discarding the SIWS proof.
      const confirmed = await sendMinting({
        address: identity.address,
        requestId: reply.challenge.requestId,
        signature,
      });
      reply = attachReplyOf(confirmed);
      if (reply.mode === "enforce" && "challenge" in reply) {
        throw makeRealmError("SCHEMA_INVALID");
      }
    }
    if (reply.mode === "off") {
      off();
      return undefined;
    }
    held.token = reply.token;
    held.expiresAtMs = reply.expiresAt * 1000;
    return reply.token;
  };
  const tokenForCall = (): Promise<string | undefined> => {
    if (host === undefined) {
      return Promise.resolve(undefined);
    }
    const at = now();
    if (held.token !== undefined && at < held.expiresAtMs - RENEW_MARGIN_MS) {
      return Promise.resolve(held.token);
    }
    if (held.token === undefined && at < held.offUntilMs) {
      return Promise.resolve(undefined);
    }
    if (held.pending === undefined) {
      // Per-attach uncertainty (not a shared closure flag): concurrent attaches cannot clear each other's state.
      const mintState = { uncertain: false };
      const fallbackToken = held.token;
      let pendingPromise: Promise<string | undefined>;
      pendingPromise = attach(host, mintState)
        .catch((error: unknown) => {
          // Fall back only when THIS attach demonstrably did not mint. On a lost/malformed reply this mint
          // may have superseded the held token server-side, so drop it (only if still the fallback token,
          // never a concurrent attach's fresh token) instead of resurrecting it.
          if (!mintState.uncertain && held.token !== undefined && now() < held.expiresAtMs) {
            return held.token;
          }
          if (mintState.uncertain && held.token === fallbackToken) {
            held.token = undefined;
          }
          throw error;
        })
        .finally(() => {
          // Clear only our own pending: a replacement attach started meanwhile must not be orphaned.
          if (held.pending === pendingPromise) {
            held.pending = undefined;
          }
        });
      held.pending = pendingPromise;
    }
    return held.pending;
  };

  return {
    async status(): Promise<DaemonStatus> {
      const result = await request("status", selected);
      if (!isDaemonStatus(result)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    async up(options?: { readonly graphId?: string; readonly tenancy?: Tenancy }): Promise<DaemonStatus> {
      const params = {
        workspaceRoot: selected.selection.workspaceRoot,
        ...(options?.graphId === undefined ? {} : { graphId: options.graphId }),
        ...(options?.tenancy === undefined ? {} : { tenancy: options.tenancy }),
      };
      parseControlSelection("up", params);
      const result = await request("up", params);
      if (!isDaemonStatus(result) || result.sessionId !== selected.selection.sessionId) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    async call(tool: unknown, context?: { readonly correlationId?: string; readonly fence?: number }): Promise<ToolOutcome> {
      const token = await tokenForCall();
      const correlationId = context?.correlationId;
      const fence = context?.fence;
      const send = (presented: string | undefined): Promise<unknown> =>
        request("tool", {
          tool,
          ...selected,
          ...(presented === undefined ? {} : { token: presented }),
          ...(fence === undefined ? {} : { fence }),
          ...(correlationId !== undefined && isCorrelationId(correlationId) ? { correlationId } : {}),
        });
      let result: unknown;
      try {
        result = await send(token);
      } catch (error: unknown) {
        if (!(error instanceof RealmError) || error.causeCode !== "CAPABILITY_SESSION_STALE") {
          throw error;
        }
        // The daemon refused the token before dispatch, so nothing ran: attach again (unless a concurrent call
        // already replaced the token) and send the call once more.
        if (held.token === token) {
          held.token = undefined;
        }
        let fresh: string | undefined;
        const attempt = tokenForCall();
        try {
          fresh = await attempt;
        } catch {
          // A concurrent attach that predated this refusal failed: attach afresh rather than failing this call.
          if (held.token === token) {
            held.token = undefined;
          }
          // Clear pending only when it still holds the failed attempt: a concurrent call may already have
          // started a replacement attach, which a blind clear would orphan into a second concurrent attach.
          if (held.pending === attempt) {
            held.pending = undefined;
          }
          fresh = await tokenForCall();
        }
        if (fresh !== undefined && fresh === token) {
          // The pending attach resolved to the very token just refused as stale (its fallback): ignore that
          // result and attach afresh, so the resend never replays a stale token.
          if (held.token === fresh) {
            held.token = undefined;
          }
          if (held.pending === attempt) {
            held.pending = undefined;
          }
          fresh = await tokenForCall();
        }
        result = await send(fresh);
      }
      if (!isToolOutcome(result)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    async lease(leaseRequest: LeaseClientRequest): Promise<LeaseClientReply> {
      const params = { ...selected, ...leaseRequest };
      parseControlSelection("lease", params);
      return leaseReplyOf(leaseRequest, await request("lease", params));
    },
    async metrics(): Promise<MetricsSnapshot> {
      const result = await request("metrics", selected);
      if (!isMetricsSnapshot(result)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    async rollbackPlan(toSeq: number): Promise<RollbackPlan> {
      const params = { selection: selected.selection, toSeq };
      parseControlSelection("rollback-plan", params);
      const result = await request("rollback-plan", params);
      if (!isRollbackPlan(result)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    async rollbackExecute(toSeq: number, planDigest: string, context?: { readonly fence?: number }): Promise<RollbackReceipt> {
      const fence = context?.fence;
      const params = { selection: selected.selection, toSeq, planDigest, ...(fence === undefined ? {} : { fence }) };
      parseControlSelection("rollback-execute", params);
      const result = await request("rollback-execute", params);
      if (!isRollbackReceipt(result)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return result;
    },
    close(): void {
      closed = true;
    },
  };
}
