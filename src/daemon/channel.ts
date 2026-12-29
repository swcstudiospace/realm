// Control channel wire format and run-directory guards (P6-D2, P6-D3, P6-D10, P6-D11).
// Requests and replies cross the Unix socket at controlSocketPath(stateDir) as
// newline-delimited JSON carrying request ids; every reply carries the request id plus
// either a result or an existing catalogue ErrorCode. Control requests are bounded per method
// by CONTROL_TIMEOUT_MS; other socket operations by SOCKET_TIMEOUT_MS through withTimeout. The run directory is created-or-checked at
// mode 0700 and the socket is chmod 0600 after listen; any other mode, a non-directory,
// or a foreign owner refuses with SCHEMA_INVALID. This module owns the wire format plus
// the filesystem guards only; it starts no long-running process and parses no argv.
// Request lines are capped at MAX_CONTROL_LINE_BYTES; a longer line is refused unread with a null-id SCHEMA_INVALID reply.

import type { Socket } from "node:net";
import { chmodSync, mkdirSync, statSync, type Stats } from "node:fs";
import { ERROR_CODES, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { dialWithin, withTimeout } from "../core/timeout.js";
import { controlSocketPath, isSessionId } from "../session/paths.js";

export const CONTROL_METHODS = [
  "status",
  "up",
  "down",
  "doctor",
  "tool",
  "metrics",
  "broker",
  "host-boot",
  "egress-phase",
  "capability-attach",
  "desktop-attach",
  "rollback-plan",
  "rollback-execute",
  "snapshot-boundary",
  "lease",
  "verify-clean",
  "break-glass",
  "break-glass-approve",
  "directory-grants",
  "directory-grants-admin",
  "confinement-proof",
  "crew",
  "session-budgets",
  "dataplane",
] as const;
export type ControlMethod = (typeof CONTROL_METHODS)[number];

const KNOWN_METHODS: readonly string[] = CONTROL_METHODS;
const KNOWN_CODES: readonly string[] = ERROR_CODES;

// Default bound for every socket operation in milliseconds (OQ-P6-01).
export const SOCKET_TIMEOUT_MS = 5000;

// Bound for one control request, per method. down must outlast the controller teardown bound
// (TEARDOWN_TIMEOUT_MS in lifecycle/bounds.ts, 70 s) plus the reply allowance twice (the waiter check in releaseSession) plus
// DOWN_QUEUE_WAIT_MS of queue wait, or the CLI gives up while the daemon is still tearing down. The value is mirrored, not imported (P6-D10),
// and the channel test pins it to that formula over the real constants. up must outlast the policy startup budget plus a margin for the reply, or the
// caller reports TOOL_TIMEOUT while the daemon is still inside its own budget. doctor runs the registered items plus the
// runtime checks; probes run together, each bounded at 5 s, so it gets 60 s. tool runs one dispatcher call under its
// own bound, so it gets that bound plus 10 s for the reply. host-boot records one report in memory plus at most one audit
// line, so it gets the 5 s of status and metrics. capability-attach mints one token and writes at most one audit line, so it gets the
// same 5 s.
// STARTUP_BUDGET_DEFAULT_MS mirrors both the default and the maximum of startupBudgetMs in
// policy.schema.json, so policy load refuses a budget the up request cannot wait for. The up bound is
// that maximum plus UP_REPLY_MARGIN_MS. It is mirrored, not imported: this module keeps its
// five-import allowlist (P6-D10), and no control caller reads the daemon-owned policy. The channel
// test asserts the schema maximum equals this constant and that the maximum plus the margin is no
// more than the up bound.
const STARTUP_BUDGET_DEFAULT_MS = 200_000;
// Slack on top of the startup budget for the daemon's reply and the socket round trip.
const UP_REPLY_MARGIN_MS = 30_000;
// The dispatcher's per-call bound (TOOL_CALL_TIMEOUT_MS in src/tools/dispatch.ts). It is mirrored,
// not imported: this module keeps its five-import allowlist (P6-D10), and importing the dispatcher
// would load the tool and lifecycle graph into every channel consumer. The channel test asserts
// that the tool bound exceeds the dispatcher constant, so drift fails the suite.
const TOOL_CALL_BOUND_MS = 30_000;
// Allowance for one down request to wait in the daemon-side control queue under sustained host load.
// 58 evidence (58-WINDOW.md 2026-11-27 final live run): the 5 s allowance blew under load 20-46 and the
// CLI reported TOOL_TIMEOUT while the daemon was still inside its teardown budget (teardown itself
// completed). 30 s keeps the down bound (70 + 2x5 + 30 = 110 s) inside the harness 120 s down bound.
const DOWN_QUEUE_WAIT_MS = 30_000;
export const CONTROL_TIMEOUT_MS: Readonly<Record<ControlMethod, number>> = Object.freeze({
  status: 5_000,
  up: STARTUP_BUDGET_DEFAULT_MS + UP_REPLY_MARGIN_MS,
  down: 70_000 + 2 * 5_000 + DOWN_QUEUE_WAIT_MS,
  doctor: 60_000,
  tool: TOOL_CALL_BOUND_MS + 10_000,
  metrics: 5_000,
  // broker reads one session's declared capabilities and decision counts from memory: the 5 s of status and metrics.
  broker: 5_000,
  "host-boot": 5_000,
  "egress-phase": 5_000,
  "capability-attach": 5_000,
  // Phase 71 U2 (WS2): the attach probe runs inside the daemon under the
  // transport bound, so the client bound only covers the socket round trip.
  "desktop-attach": SOCKET_TIMEOUT_MS,
  // Rollback (n2-4 SPE-45731): the plan reads one chain (fast); the replay runs
  // at most ROLLBACK_EXECUTE_MAX_STEPS steps of at most REPLAY_STEP_TIMEOUT_MS each,
  // so the execute bound covers the worst case (100 * 60 s) with margin. Both
  // constants are mirrored, not imported: this module keeps its five-import
  // allowlist (P6-D10). The channel test pins this bound above their product.
  "rollback-plan": 30_000,
  "rollback-execute": 6_300_000,
  // Phase-boundary snapshot (Realm 20 E2): the checkpoint library runs three bounded steps (scan, copy, scan) of
  // CHECKPOINT_OP_TIMEOUT_MS (300 s) each, then one lineage write. The bound is those three steps plus 120 s for the quota
  // gate, the lineage write and the reply. The step bound is mirrored, not imported (the five-import allowlist); the
  // boundary test pins this value above three steps.
  "snapshot-boundary": 3 * 300_000 + 120_000,
  lease: 5_000, // E5: one lease record read or written, as status and metrics.
  // Clean-room verification (Realm 20, E14): one request stages a copy (120 s), starts the room under the policy startup
  // budget (230 s), runs one command (30 s, the dispatcher's call bound) and tears the room down (75 s). The bound is the
  // sum of those phases plus the reply margin; the channel test pins it above the sum.
  "verify-clean": 480_000,
  // Break-glass (Realm 20 E20) reads and writes one small store file and at most two audit lines: the 5 s of status. The
  // confinement proof (E16) adds one bounded libpod inspect and info call and a policy read, so it gets 30 s.
  "break-glass": 5_000,
  "break-glass-approve": 5_000,
  // Directory grants (Realm for AI Surfaces) read and write one small store file and at most two audit lines: the 5 s of status.
  "directory-grants": 5_000,
  "directory-grants-admin": 5_000,
  "confinement-proof": 30_000,
  // Loop crews (Realm 20, E13): create, status and dissolve are a few record reads and writes; a handoff runs two boundary
  // snapshots (1_020_000 each), an import (two 300 s steps), a restore (4 steps), a verification scan (300 s) and, on a failure
  // after the restore, a restore of the prior state. The bound is the worst case of those with margin, the same as rollback-execute;
  // the channel test pins it above their sum. The step bounds are mirrored, not imported (the five-import allowlist).
  crew: 6_300_000,
  // session-budgets (Realm 20, E15) reads or tightens an in-memory budget gate and appends at most one audit line: the 5 s of status.
  "session-budgets": 5_000,
  // The substrate data plane: most ops run a few in-sandbox scripts of 10 s each, but a fork brings up to eight
  // sandboxes up in turn, so the bound is that of the crew handoff.
  dataplane: 6_300_000,
});

// The socket is chmod to this mode after listen (P6-D3).
export const SOCKET_MODE = 0o600;

// The run directory is created-or-checked at this mode (P6-D3).
const RUN_DIR_MODE = 0o700;
// Mode of directories created as missing ancestors of the state directory: the default, which the umask narrows.
const DEFAULT_DIR_MODE = 0o777;

const PERMISSION_BITS = 0o777;

// The largest control line the channel buffers (1 MiB). A longer line is refused without being read whole.
export const MAX_CONTROL_LINE_BYTES = 1_048_576;

export type ControlId = string | number;

export interface ControlRequest {
  readonly id: ControlId;
  readonly method: string;
  readonly params?: unknown;
}

export interface ControlError {
  readonly code: ErrorCode;
  // Present only when the refusal carries a cause code, such as a libpod code under OPENSHELL_START_FAILED.
  readonly causeCode?: ErrorCode;
  // Present only when the refusal names what it refused (for example the admission
  // counts): bounded printable ASCII, validated by encodeReply and decodeReply.
  readonly detail?: string;
}

// The detail bound: at most 200 printable-ASCII characters, so no control character,
// non-ASCII text or unbounded string can ride a refusal across the socket.
const MAX_ERROR_DETAIL_CHARS = 200;
const ERROR_DETAIL_PATTERN = /^[\x20-\x7E]+$/;

export function isControlErrorDetail(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ERROR_DETAIL_CHARS && ERROR_DETAIL_PATTERN.test(value);
}

export interface ControlReply {
  // Null only on the oversized-line refusal, where no id from the line is trusted.
  readonly id: ControlId | null;
  readonly result?: unknown;
  readonly error?: ControlError;
}

export interface SendOptions {
  readonly timeoutMs?: number;
}

// The selection a project-addressed control request carries (contract C4): the canonical workspace root
// and the session id that root maps to. This module checks shape only. Whether sessionId is the id of the
// daemon's pinned root is the daemon's check, so the validator neither canonicalizes the path nor derives the id.
export interface ControlSelection {
  readonly workspaceRoot: string;
  readonly sessionId: string;
}

// The longest workspace root a control selection may carry.
const MAX_WORKSPACE_ROOT_LENGTH = 4096;

function isWorkspaceRoot(value: unknown): value is string {
  return (
    typeof value === "string" && value.length >= 1 && value.length <= MAX_WORKSPACE_ROOT_LENGTH && value.startsWith("/")
  );
}

// The correlation id shape (Phase 64). Mirrors isCorrelationId in
// src/observe/ids.ts without importing it, so this module keeps its
// five-import allowlist (P6-D10).
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// The graph id shape (R1): the same safe file-name set as src/continuum/ledger.ts.
const GRAPH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The arguments of a phase-boundary snapshot (E2): the phase marker the loop declares, an optional label that tells
// two boundaries of one phase apart, and the digest of the binding receipt the loop held, when it has one. Declared here,
// structurally identical to the checkpoint boundary request, so this module keeps its five-import allowlist (P6-D10).
export interface BoundaryParams {
  readonly phase: string;
  readonly label?: string;
  readonly iteration?: string;
  readonly receiptDigest?: string;
}

// The tenancy kind set (R3).
export type TenancyKind = "swarm-lane" | "gsd-phase" | "autonogrammer-machine" | "human" | "other";

// The work identity shapes (R3): exactly one of a claim, a plan phase, or a machine.
export type TenancyWork =
  | { readonly claimId: string; readonly correlation?: string }
  | { readonly planPhase: string; readonly planStep?: string }
  | { readonly machineId: string };

// The host-supplied tenancy (R3). Declared here, structurally identical to the
// contract Tenancy, so this module keeps its five-import allowlist (P6-D10).
export interface Tenancy {
  readonly kind: TenancyKind;
  readonly work: TenancyWork;
}

const TENANCY_KINDS: readonly string[] = ["swarm-lane", "gsd-phase", "autonogrammer-machine", "human", "other"];

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && GRAPH_ID_PATTERN.test(value);
}

// The tenancy work shapes (R3). Every id is SAFE_ID; the key set must be exactly
// one of the three shapes. Returns undefined for any other shape.
function tenancyWorkOf(value: unknown): TenancyWork | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (hasExactKeys(value, ["claimId"]) || hasExactKeys(value, ["claimId", "correlation"])) {
    const claimId: unknown = value["claimId"];
    const correlation: unknown = value["correlation"];
    if (!isSafeId(claimId) || (correlation !== undefined && !isSafeId(correlation))) {
      return undefined;
    }
    return correlation === undefined ? { claimId } : { claimId, correlation };
  }
  if (hasExactKeys(value, ["planPhase"]) || hasExactKeys(value, ["planPhase", "planStep"])) {
    const planPhase: unknown = value["planPhase"];
    const planStep: unknown = value["planStep"];
    if (!isSafeId(planPhase) || (planStep !== undefined && !isSafeId(planStep))) {
      return undefined;
    }
    return planStep === undefined ? { planPhase } : { planPhase, planStep };
  }
  if (hasExactKeys(value, ["machineId"])) {
    const machineId: unknown = value["machineId"];
    if (!isSafeId(machineId)) {
      return undefined;
    }
    return { machineId };
  }
  return undefined;
}

// The tenancy of an up request (R3): exactly { kind, work }. Returns undefined for any other shape.
function tenancyOfRecord(value: unknown): Tenancy | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["kind", "work"])) {
    return undefined;
  }
  const kind: unknown = value["kind"];
  if (typeof kind !== "string" || !TENANCY_KINDS.includes(kind)) {
    return undefined;
  }
  const work = tenancyWorkOf(value["work"]);
  if (work === undefined) {
    return undefined;
  }
  return { kind: kind as TenancyKind, work };
}

// True when the record carries exactly the listed own keys, no more and no fewer.
// A host label: a lowercase letter, then up to 31 lowercase letters, digits or hyphens.
const HOST_LABEL = /^[a-z][a-z0-9-]{0,31}$/;
// The most characters a token member may carry: the rcap2 wire bound (MAX_UCAN_TOKEN_CHARS in
// src/capability/token-v2.ts), which an rcap1 token and a root rcap2 token both sit far below. Mirrored, not
// imported: this module keeps its five-import allowlist (P6-D10).
const MAX_TOKEN_CHARS = 8192;
// The SIWS attach members (capabilityTokens.auth siws): a Solana address is base58 of 32 bytes (44 characters at
// most), a challenge request id is the gate's bounded id shape, and a signature is base64url of 64 bytes (86
// characters). Shapes only: canonicality, the signature and the pin are the gate's checks.
const SIWS_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIWS_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SIWS_SIGNATURE = /^[A-Za-z0-9_-]{1,128}$/;

function isHostLabel(value: unknown): boolean {
  return typeof value === "string" && HOST_LABEL.test(value);
}

function isTokenText(value: unknown): boolean {
  return typeof value === "string" && value.length <= MAX_TOKEN_CHARS;
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

// True when the record has every required key and no key beyond the required and optional ones.
function hasKeysWithin(record: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const own = Object.keys(record);
  return required.every((key) => own.includes(key)) && own.every((key) => required.includes(key) || optional.includes(key));
}

// A fencing token (E5): a positive safe integer.
const isFenceToken = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

// The optional guard members of a mutating control frame that is not a tool call (FF-L-4): a fencing token and a capability token.
// This checks their shapes; the daemon checks them against the lease and the gate (src/daemon/control-fence.ts).
const guardMembersOk = (params: Record<string, unknown>): boolean =>
  (!Object.hasOwn(params, "fence") || isFenceToken(params["fence"])) && (!Object.hasOwn(params, "token") || isTokenText(params["token"]));

// The key set of each lease op (E5). recover is the owner's recovery of an unreadable lease record (FF-L-10).
const LEASE_FRAME_KEYS = new Map<string, readonly string[]>([["recover", ["selection", "op"]], ["status", ["selection", "op"]], ["acquire", ["selection", "op", "holder"]], ["renew", ["selection", "op", "holder", "token"]], ["release", ["selection", "op", "holder", "token"]]]);

function selectionOfRecord(value: unknown): ControlSelection | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["workspaceRoot", "sessionId"])) {
    return undefined;
  }
  const workspaceRoot: unknown = value["workspaceRoot"];
  const sessionId: unknown = value["sessionId"];
  if (!isWorkspaceRoot(workspaceRoot) || typeof sessionId !== "string" || !isSessionId(sessionId)) {
    return undefined;
  }
  return { workspaceRoot, sessionId };
}

// The one validator for control selections. The daemon calls it on every request, and the client builds only
// values it accepts. up carries workspaceRoot plus an optional graphId (R1) and an optional tenancy (R3) and yields no selection; doctor may carry no params at all;
// host-boot carries exactly { report } and yields no selection. capability-attach carries exactly { selection, host },
// plus, under siws auth, an address (the challenge step) or an address, requestId and signature (the confirm step). tool
// Every refusal is SCHEMA_INVALID.
export function parseControlSelection(
  method: ControlMethod,
  params: unknown,
): {
  readonly selection: ControlSelection | null;
  readonly correlationId?: string;
  readonly graphId?: string;
  readonly tenancy?: Tenancy;
  readonly rollback?: { readonly toSeq: number; readonly planDigest?: string; readonly fence?: number };
  readonly boundary?: BoundaryParams;
} {
  if (method === "up") {
    if (!isRecord(params) || !isWorkspaceRoot(params["workspaceRoot"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const graphId: unknown = params["graphId"];
    const tenancyRaw: unknown = params["tenancy"];
    // up carries workspaceRoot plus optional graphId and optional tenancy; any other key is refused.
    const keys = Object.keys(params);
    if (!keys.every((key) => key === "workspaceRoot" || key === "graphId" || key === "tenancy")) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (graphId !== undefined && (typeof graphId !== "string" || !GRAPH_ID_PATTERN.test(graphId))) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const tenancy = tenancyRaw === undefined ? undefined : tenancyOfRecord(tenancyRaw);
    if (tenancyRaw !== undefined && tenancy === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return {
      selection: null,
      ...(graphId === undefined ? {} : { graphId }),
      ...(tenancy === undefined ? {} : { tenancy }),
    };
  }
  if (method === "doctor" && params === undefined) {
    return { selection: null };
  }
  // host-boot carries exactly { report } and no selection: a boot that failed before it had a session still reports. The
  // closed-vocabulary parse of the report is the daemon's (src/host/boot-report.ts); this module checks the frame only.
  if (method === "host-boot") {
    if (!isRecord(params) || !hasExactKeys(params, ["report"]) || !isRecord(params["report"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection: null };
  }
  // crew (Realm 20, E13) carries no selection: an op, and the closed key set of that op is the crew host's check
  // (src/daemon/crew-host.ts parseCrewRequest).
  if (method === "crew") {
    if (!isRecord(params) || typeof params["op"] !== "string") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection: null };
  }
  if (!isRecord(params)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const selection = selectionOfRecord(params["selection"]);
  if (selection === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  // capability-attach names the host (shape only; HOST_IDS is the daemon's check) and, optionally, the client instance.
  if (method === "capability-attach") {
    const { client, ...shape } = params;
    const bare = hasExactKeys(shape, ["selection", "host"]);
    const challenge = hasExactKeys(shape, ["selection", "host", "address"]);
    const confirm = hasExactKeys(shape, ["selection", "host", "address", "requestId", "signature"]);
    if (
      (!bare && !challenge && !confirm) ||
      !isHostLabel(params["host"]) || (Object.hasOwn(params, "client") && (typeof client !== "string" || !SIWS_REQUEST_ID.test(client))) ||
      ((challenge || confirm) && (typeof params["address"] !== "string" || !SIWS_ADDRESS.test(params["address"]))) ||
      (confirm &&
        (typeof params["requestId"] !== "string" ||
          !SIWS_REQUEST_ID.test(params["requestId"]) ||
          typeof params["signature"] !== "string" ||
          !SIWS_SIGNATURE.test(params["signature"])))
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }
  // tool carries its ToolCall under `tool` beside the selection, optionally the capability token the client holds
  // (CAPT-06), optionally the caller's correlation id (Phase 64) and optionally the fencing token of a lease holder (E5: a
  // positive integer, whose check against the session's lease is the daemon's). Any other key, a host or a principal included, is
  // refused here, so a request cannot name the identity the audit records. The token is a string of bounded length: the
  // channel checks the shape, the gate checks the secret. A valid correlation id is copied through beside the selection;
  // an absent or malformed one stays absent here (never refused for, never minted here) and the daemon mints over it.
  if (method === "tool") {
    if (
      !hasKeysWithin(params, ["selection", "tool"], ["token", "correlationId", "fence"]) ||
      (Object.hasOwn(params, "token") && !isTokenText(params["token"])) ||
      (Object.hasOwn(params, "fence") && !isFenceToken(params["fence"]))
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const caller = params["correlationId"];
    if (typeof caller !== "string" || !CORRELATION_ID_PATTERN.test(caller)) {
      return { selection };
    }
    return { selection, correlationId: caller };
  }
  // lease (E5): the selection and an op, with the members of that op (LEASE_FRAME_KEYS); their shapes are the lease service's check.
  if (method === "lease") {
    const op = params["op"];
    const keys = typeof op === "string" ? LEASE_FRAME_KEYS.get(op) : undefined;
    if (keys === undefined || !hasExactKeys(params, keys)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }

  // desktop-attach (Phase 71 U2, WS2) carries the selection and the
  // capability token the attach presents, plus optionally the caller's
  // correlation id (Phase 64). The channel checks the shape only: a missing
  // token is accepted here and refused at the gate (POLICY_DENIED, 0 session
  // bytes), so absence is never a schema question. A host, a principal, or
  // any other key is refused here, so a request cannot name the identity the
  // audit records.
  if (method === "desktop-attach") {
    const bare = hasExactKeys(params, ["selection"]);
    const withToken = hasExactKeys(params, ["selection", "token"]);
    const withCorrelation = hasExactKeys(params, ["selection", "correlationId"]);
    const withBoth = hasExactKeys(params, ["selection", "token", "correlationId"]);
    if (!bare && !withToken && !withCorrelation && !withBoth) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if ((withToken || withBoth) && !isTokenText(params["token"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const caller = withCorrelation || withBoth ? params["correlationId"] : undefined;
    if (typeof caller !== "string" || !CORRELATION_ID_PATTERN.test(caller)) {
      return { selection };
    }
    return { selection, correlationId: caller };
  }
  // Rollback (n2-4 SPE-45731): plan carries selection + toSeq; execute adds the
  // plan digest the operator confirmed. Values are shape-checked here; the
  // daemon re-derives the plan and refuses on digest mismatch.
  if (method === "rollback-plan") {
    if (!isRecord(params) || !hasExactKeys(params, ["selection", "toSeq"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection, rollback: { toSeq: rollbackToSeq(params["toSeq"]) } };
  }
  if (method === "rollback-execute") {
    // The optional fence (E5) is the fencing token of the session's lease holder, the credential a replay on a leased session runs
    // under; its check against the lease is the daemon's, as for a tool frame.
    if (!isRecord(params) || !hasKeysWithin(params, ["selection", "toSeq", "planDigest"], ["fence"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const digest = params["planDigest"];
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const fence = params["fence"];
    if (Object.hasOwn(params, "fence") && !isFenceToken(fence)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return {
      selection,
      rollback: { toSeq: rollbackToSeq(params["toSeq"]), planDigest: digest, ...(typeof fence === "number" ? { fence } : {}) },
    };
  }
  // snapshot-boundary (E2) carries selection + phase, and optionally a label, an iteration and a receipt digest.
  if (method === "snapshot-boundary") {
    if (!Object.keys(params).every((key) => ["selection", "phase", "label", "iteration", "receiptDigest", "fence", "token"].includes(key)) || !guardMembersOk(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const phase = optionalText(params["phase"], isSafeId);
    const label = optionalText(params["label"], isSafeId);
    const iteration = optionalText(params["iteration"], isSafeId);
    const receiptDigest = optionalText(params["receiptDigest"], (text) => /^[0-9a-f]{64}$/.test(text));
    if (phase === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return {
      selection,
      boundary: {
        phase,
        ...(label === undefined ? {} : { label }),
        ...(iteration === undefined ? {} : { iteration }),
        ...(receiptDigest === undefined ? {} : { receiptDigest }),
      },
    };
  }
  // egress-phase (Realm 20, E10) carries the selection and optionally the phase to switch to: a phase id of the
  // confinement graph (lowercase, at most 63 characters). Without it the request only reads the phase in force.
  if (method === "egress-phase") {
    if (!isRecord(params) || !hasKeysWithin(params, ["selection"], ["phase", "fence", "token", "bindingReceipt"]) || !guardMembersOk(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const phase = params["phase"];
    if (phase !== undefined && (typeof phase !== "string" || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(phase))) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }
  // Clean-room verification (Realm 20, E14): the bound workspace's selection, the source (a checkpoint id or a git ref), the
  // verification argv and optionally its bound, the ref-only `gate` flag, a `builder` claim, a fencing token and the capability token the
  // caller holds (the call is exec-equivalent, so the daemon fences it, then gates it like an exec). The daemon checks the values; this checks the frame.
  if (method === "verify-clean") {
    if (
      !hasKeysWithin(params, ["selection", "source", "argv"], ["timeoutMs", "gate", "builder", "fence", "token"]) ||
      !guardMembersOk(params) ||
      !isRecord(params["source"]) ||
      !Array.isArray(params["argv"]) ||
      (Object.hasOwn(params, "builder") && !isRecord(params["builder"]))
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }
  // break-glass and break-glass-approve carry the selection and their own members, which src/daemon/break-glass-control.ts checks.
  if (method === "break-glass" || method === "break-glass-approve") {
    return { selection };
  }
  // directory-grants and directory-grants-admin carry the selection and their own members, which
  // src/daemon/directory-grants-control.ts checks.
  if (method === "directory-grants" || method === "directory-grants-admin") {
    return { selection };
  }
  // session-budgets (Realm 20, E15) carries the selection and optionally the budgets to tighten, which src/daemon/session-budgets.ts checks.
  if (method === "session-budgets") {
    if (!isRecord(params) || !hasKeysWithin(params, ["selection"], ["budgets"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }
  // dataplane carries the selection, an op, that op's members (checked by src/daemon/dataplane-control.ts) and the guard
  // members of a mutating frame.
  if (method === "dataplane") {
    if (!isRecord(params) || typeof params["op"] !== "string" || !guardMembersOk(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { selection };
  }
  // Every other method carries the selection alone.
  if (!hasExactKeys(params, ["selection"])) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { selection };
}

// An optional text field: absent reads as undefined; present, it must be a string the check accepts.
function optionalText(value: unknown, accepts: (text: string) => boolean): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !accepts(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// The rollback toSeq: a non-negative integer; anything else is SCHEMA_INVALID.
function rollbackToSeq(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// The params every selected request sends. Only the two fields are copied, so nothing else crosses the wire.
export function selectionParams(selection: ControlSelection): { readonly selection: ControlSelection } {
  return { selection: { workspaceRoot: selection.workspaceRoot, sessionId: selection.sessionId } };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isControlId(value: unknown): value is ControlId {
  if (typeof value === "string") {
    return value.length > 0;
  }
  return typeof value === "number" && Number.isFinite(value);
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && KNOWN_CODES.includes(value);
}

export function isControlMethod(method: string): method is ControlMethod {
  return KNOWN_METHODS.includes(method);
}

// The reply for a request whose method is not in CONTROL_METHODS. The failure
// surfaces a catalogue code only; no raw message crosses the boundary.
export function unknownMethodReply(id: ControlId): ControlReply {
  return { id, error: { code: "SCHEMA_INVALID" } };
}

// A malformed line never throws across the boundary. Returns null when the line is
// well-formed (nothing to answer for) or when no id can be recovered; otherwise
// returns a catalogue-code reply carrying the recovered id.
export function replyForMalformedLine(line: string): ControlReply | null {
  try {
    decodeRequest(line);
    return null;
  } catch {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (isRecord(parsed) && isControlId(parsed["id"])) {
      return { id: parsed["id"], error: { code: "SCHEMA_INVALID" } };
    }
    return null;
  }
}

export function encodeRequest(request: ControlRequest): string {
  if (!isControlId(request.id)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof request.method !== "string" || request.method.length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (request.params === undefined) {
    return `${JSON.stringify({ id: request.id, method: request.method })}\n`;
  }
  return `${JSON.stringify({ id: request.id, method: request.method, params: request.params })}\n`;
}

export function decodeRequest(line: string): ControlRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isRecord(parsed)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const id: unknown = parsed["id"];
  const method: unknown = parsed["method"];
  if (!isControlId(id) || typeof method !== "string" || method.length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if ("params" in parsed) {
    return { id, method, params: parsed["params"] };
  }
  return { id, method };
}

export function encodeReply(reply: ControlReply): string {
  if (!isReplyId(reply.id)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (reply.error !== undefined) {
    const { code, causeCode, detail } = reply.error;
    if (
      reply.result !== undefined ||
      !isErrorCode(code) ||
      (causeCode !== undefined && !isErrorCode(causeCode)) ||
      (detail !== undefined && !isControlErrorDetail(detail))
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const wireError: { code: ErrorCode; causeCode?: ErrorCode; detail?: string } = { code };
    if (causeCode !== undefined) {
      wireError.causeCode = causeCode;
    }
    if (detail !== undefined) {
      wireError.detail = detail;
    }
    return `${JSON.stringify({ id: reply.id, error: wireError })}\n`;
  }
  if (reply.result === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return `${JSON.stringify({ id: reply.id, result: reply.result })}\n`;
}

export function decodeReply(line: string): ControlReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isRecord(parsed)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const id: unknown = parsed["id"];
  if (!isReplyId(id)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const hasResult = "result" in parsed;
  const hasError = "error" in parsed;
  if (hasResult === hasError) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (hasError) {
    const error: unknown = parsed["error"];
    if (
      !isRecord(error) ||
      !isErrorCode(error["code"]) ||
      !Object.keys(error).every((key) => key === "code" || key === "causeCode" || key === "detail")
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const causeCode: unknown = error["causeCode"];
    if (causeCode !== undefined && !isErrorCode(causeCode)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const detail: unknown = error["detail"];
    if (detail !== undefined && !isControlErrorDetail(detail)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const wireError: { code: ErrorCode; causeCode?: ErrorCode; detail?: string } = { code: error["code"] };
    if (causeCode !== undefined) {
      wireError.causeCode = causeCode;
    }
    if (detail !== undefined) {
      wireError.detail = detail;
    }
    return { id, error: wireError };
  }
  return { id, result: parsed["result"] };
}

// The control socket path names no daemon: nothing listens there (the socket file is missing, ENOENT) or nothing
// accepts the connection (ECONNREFUSED). It is still REALM_NOT_ACTIVE, so every caller that handles that code is
// unchanged; a caller that must tell "no daemon" from "a daemon that did not answer" tests instanceof. A dial timeout,
// a peer that closes before replying and an error reply are never this class.
export class DaemonAbsentError extends RealmError {
  constructor() {
    super("REALM_NOT_ACTIVE");
    this.name = "DaemonAbsentError";
  }
}

// The request was written to the socket and a failure followed before its reply was read and decoded: the peer closed,
// the reply timed out, or the reply was oversized, undecodable or for another request. The daemon may have received and
// acted on the request. The catalogue code is the code that failure carries: a transport code, or SCHEMA_INVALID for a
// reply that cannot be used. sent is always true. A failure before the write is never this class, and a reply the
// daemon answered with an error code is not a failure here.
export class SentRequestError extends RealmError {
  readonly sent = true;

  constructor(code: ErrorCode) {
    super(code);
    this.name = "SentRequestError";
  }
}

// The errno codes of a dial that reached no listener.
const NO_DAEMON_ERRNO: readonly string[] = ["ENOENT", "ECONNREFUSED"];

function isNoDaemonError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    NO_DAEMON_ERRNO.includes(error.code)
  );
}

// Any socket IO failure that is neither a timeout nor a decode refusal surfaces
// REALM_NOT_ACTIVE: the peer is absent or went away. RealmError instances
// (timeouts, decode refusals) pass through untouched, so every failure that
// leaves this module carries a catalogue code only.
function ioFailure(error: unknown): RealmError {
  if (error instanceof RealmError) {
    return error;
  }
  return makeRealmError("REALM_NOT_ACTIVE");
}

async function dial(socketPath: string, timeoutMs: number): Promise<Socket> {
  try {
    return await dialWithin(socketPath, timeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    if (isNoDaemonError(error)) {
      throw new DaemonAbsentError();
    }
    throw ioFailure(error);
  }
}

async function writeBounded(socket: Socket, line: string, timeoutMs: number): Promise<void> {
  const written = new Promise<void>((resolve, reject) => {
    socket.write(line, (cause: unknown) => {
      if (cause === undefined || cause === null) {
        resolve();
      } else {
        reject(ioFailure(cause));
      }
    });
  });
  try {
    await withTimeout(written, timeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    throw ioFailure(error);
  }
}

async function readBounded(socket: Socket, timeoutMs: number): Promise<string> {
  const line = new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    // A reply is capped at twice a request line: a read of 1 MiB crosses as base64. The bytes are counted chunk by chunk, so
    // an oversized reply is refused and its socket closed without the whole line ever being held.
    const onData = (chunk: unknown): void => {
      const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const end = bytes.indexOf(0x0a);
      const take = end === -1 ? bytes.length : end;
      size += take;
      if (size > 2 * MAX_CONTROL_LINE_BYTES) {
        cleanup();
        socket.destroy();
        reject(makeRealmError("SCHEMA_INVALID"));
        return;
      }
      chunks.push(bytes.subarray(0, take));
      if (end !== -1) {
        cleanup();
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    };
    const onError = (cause: unknown): void => {
      cleanup();
      reject(ioFailure(cause));
    };
    const onClose = (): void => {
      cleanup();
      reject(makeRealmError("REALM_NOT_ACTIVE"));
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
  try {
    return await withTimeout(line, timeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    throw ioFailure(error);
  }
}

function isReplyId(value: unknown): value is ControlId | null {
  return value === null || isControlId(value);
}

// The reply for a request line longer than MAX_CONTROL_LINE_BYTES. The line was never read whole,
// so no id from it is trusted: the reply carries a null id, and the server closes the socket after it.
export function oversizedLineReply(): ControlReply {
  return { id: null, error: { code: "SCHEMA_INVALID" } };
}

export type ControlLineRead =
  | { readonly ok: true; readonly line: string }
  | { readonly ok: false; readonly reason: "oversized" | "closed" };

// A buffered reader for every request line on one connection. It keeps the bytes after each
// newline, so a client may pipeline frames and the daemon dispatches them as they arrive instead
// of one request per connection. The cap applies per line: a line past MAX_CONTROL_LINE_BYTES
// reports oversized once, unread. A peer that half-closes after its frames reports closed once
// the buffered lines are drained, so replies to them can still be written before the socket
// ends. Each next() is bounded by its timeoutMs; a silent peer surfaces TOOL_TIMEOUT, and
// timeouts and socket failures surface as catalogue codes, as readBounded does.
export interface ControlLineReader {
  next(timeoutMs: number): Promise<ControlLineRead>;
}

export function createControlLineReader(socket: Socket): ControlLineReader {
  let buffer: Buffer = Buffer.alloc(0);
  let ended = false;
  let failure: RealmError | undefined;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    const pending = wake;
    wake = undefined;
    pending?.();
  };
  const onData = (chunk: unknown): void => {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    buffer = buffer.length === 0 ? bytes : Buffer.concat([buffer, bytes]);
    notify();
  };
  const onEnd = (): void => {
    ended = true;
    notify();
  };
  const onError = (cause: unknown): void => {
    failure = ioFailure(cause);
    ended = true;
    notify();
  };
  socket.on("data", onData);
  socket.once("end", onEnd);
  socket.once("close", onEnd);
  socket.once("error", onError);
  // Flow control (F-1): keep the socket paused except while next() waits for
  // the next line, so a peer that keeps sending while serveOne is blocked on
  // a barrier (in-flight bound, barrier drain, barrier dispatch) is buffered
  // by the kernel, never by this reader's heap.
  socket.pause();
  const cleanup = (): void => {
    socket.off("data", onData);
    socket.off("end", onEnd);
    socket.off("close", onEnd);
    socket.off("error", onError);
  };
  const takeLine = (): ControlLineRead | undefined => {
    const end = buffer.indexOf(0x0a);
    if (end !== -1) {
      const line = buffer.subarray(0, end);
      buffer = buffer.subarray(end + 1);
      if (line.length > MAX_CONTROL_LINE_BYTES) {
        return { ok: false, reason: "oversized" };
      }
      return { ok: true, line: line.toString("utf8") };
    }
    if (buffer.length > MAX_CONTROL_LINE_BYTES) {
      // No newline inside the cap: the line is oversized without being read whole.
      buffer = Buffer.alloc(0);
      return { ok: false, reason: "oversized" };
    }
    return undefined;
  };
  return {
    async next(timeoutMs: number): Promise<ControlLineRead> {
      const line = (async (): Promise<ControlLineRead> => {
        for (;;) {
          const taken = takeLine();
          if (taken !== undefined) {
            if (!taken.ok) {
              cleanup();
            }
            return taken;
          }
          if (ended) {
            cleanup();
            if (failure !== undefined) {
              throw failure;
            }
            return { ok: false, reason: "closed" };
          }
          socket.resume();
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          socket.pause();
        }
      })();
      try {
        return await withTimeout(line, timeoutMs, "TOOL_TIMEOUT");
      } catch (error: unknown) {
        // F-3: wake the inner loop before detaching the listeners, otherwise
        // the awaited promise never settles and retains buffer/socket.
        ended = true;
        notify();
        cleanup();
        throw ioFailure(error);
      }
    },
  };
}

// Reads and decodes the reply to a request already written to the socket. Any failure from here on means the request was
// delivered and the daemon may have acted on it, so it surfaces as SentRequestError with the failure's catalogue code:
// a transport code when the peer closed or went silent, SCHEMA_INVALID when the reply is oversized, undecodable or for
// another request.
async function readSentReply(socket: Socket, timeoutMs: number, id: ControlId): Promise<ControlReply> {
  try {
    const reply = decodeReply(await readBounded(socket, timeoutMs));
    if (reply.id !== id) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return reply;
  } catch (error: unknown) {
    throw new SentRequestError(ioFailure(error).code);
  }
}

// Sends one request over the socket at socketPath and resolves with the reply.
// Connect, write, and read are each bounded by timeoutMs (default
// SOCKET_TIMEOUT_MS); a peer that never answers rejects with TOOL_TIMEOUT. A failure once the request
// is written and its reply is read or decoded surfaces as SentRequestError, so a caller can tell an unknown outcome
// from a request never delivered. A dial or write failure is never SentRequestError.
export async function sendRequest(
  socketPath: string,
  request: ControlRequest,
  options?: SendOptions,
): Promise<ControlReply> {
  const timeoutMs = options?.timeoutMs ?? SOCKET_TIMEOUT_MS;
  const line = encodeRequest(request);
  const socket = await dial(socketPath, timeoutMs);
  try {
    await writeBounded(socket, line, timeoutMs);
  } catch (error: unknown) {
    socket.destroy();
    throw ioFailure(error);
  }
  try {
    return await readSentReply(socket, timeoutMs, request.id);
  } finally {
    socket.destroy();
  }
}

// Minimal stat shape ensureSocketDir reads; node:fs Stats satisfies it.
export type SocketStat = Pick<Stats, "mode" | "uid" | "isDirectory">;

// Filesystem and owner seams for ensureSocketDir. Omitted seams use node:fs and process.getuid.
export interface SocketDirDeps {
  readonly stat?: (path: string) => SocketStat;
  readonly mkdir?: (path: string, options: { readonly recursive: boolean; readonly mode: number }) => void;
  readonly getuid?: () => number;
}

// Stats one directory: undefined when the path is absent. Any other stat failure refuses with SCHEMA_INVALID.
function observeDir(stat: (path: string) => SocketStat, path: string): SocketStat | undefined {
  try {
    return stat(path);
  } catch (error: unknown) {
    const missing =
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    if (!missing) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return undefined;
  }
}

// Creates the state directory and the run directory at mode 0700 when the state directory is absent, so a
// fresh start never leaves the state directory at the default mode. When the state directory exists, an
// absent run directory is created at 0700. An existing directory is checked, never chmodded: a run directory
// that is not exactly 0700 owned by the current user refuses with SCHEMA_INVALID. Returns the run directory
// path. The stat/mkdir/getuid seams keep tests hermetic.
export function ensureSocketDir(stateDir: string, deps?: SocketDirDeps): string {
  const socketPath = controlSocketPath(stateDir);
  const slash = socketPath.lastIndexOf("/");
  if (slash === -1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const runDir = socketPath.slice(0, slash);
  const parent = runDir.lastIndexOf("/");
  if (parent === -1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const stateDirPath = runDir.slice(0, parent);
  const stat = deps?.stat ?? ((path: string): SocketStat => statSync(path));
  const mkdir =
    deps?.mkdir ??
    ((path: string, options: { readonly recursive: boolean; readonly mode: number }): void => {
      mkdirSync(path, options);
    });
  if (observeDir(stat, stateDirPath) === undefined) {
    // Missing ancestors above the state directory take the default mode, which the umask narrows. Only the state
    // directory and its run directory are created at RUN_DIR_MODE, one level at a time.
    const parentDir = stateDirPath.slice(0, stateDirPath.lastIndexOf("/"));
    try {
      if (parentDir !== "") {
        mkdir(parentDir, { recursive: true, mode: DEFAULT_DIR_MODE });
      }
      mkdir(stateDirPath, { recursive: false, mode: RUN_DIR_MODE });
      mkdir(runDir, { recursive: false, mode: RUN_DIR_MODE });
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return runDir;
  }
  const observed = observeDir(stat, runDir);
  if (observed === undefined) {
    try {
      mkdir(runDir, { recursive: true, mode: RUN_DIR_MODE });
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return runDir;
  }
  if (!observed.isDirectory()) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if ((observed.mode & PERMISSION_BITS) !== RUN_DIR_MODE) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const systemGetuid: (() => number) | undefined = process.getuid;
  const uid = (deps?.getuid ?? systemGetuid)?.();
  if (uid === undefined || observed.uid !== uid) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return runDir;
}

export interface ChmodDeps {
  readonly chmod?: (path: string, mode: number) => void;
}

// Applies SOCKET_MODE to the bound socket path after listen (P6-D3). Any failure
// refuses with SCHEMA_INVALID so the socket never serves unguarded.
export function chmodSocket(socketPath: string, deps?: ChmodDeps): void {
  const chmod = deps?.chmod ?? ((path: string, mode: number): void => {
    chmodSync(path, mode);
  });
  try {
    chmod(socketPath, SOCKET_MODE);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}
