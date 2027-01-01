// The daemon's production seams and their helpers: the options a handle is built from, the default execution,
// the libpod client and the AgentOS supervisors, the control socket file and its liveness probe, and the selection, status
// and refusal helpers of the control dispatch. startDaemon and buildDaemonHandle compose them; this module reads no process
// environment.

import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { AnchorPublisher, CheckpointLedger } from "../audit/checkpoint-chain.js";
import type { EgressRule, Policy, PolicyMode } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { LeaseView } from "../core/lease-contract.js";
import { isolationPolicyOf, type IsolationStatus } from "../core/isolation.js";
import type { ExecutionService } from "../core/ports.js";
import { runtimeBackendOf, type RuntimeStatus } from "../runtime/backend.js";
import { createNomadKataBackend } from "../runtime/nomad-kata.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { displayStatus, type DisplayStatus } from "../core/status.js";
import { dialWithin, sleep, withTimeout } from "../core/timeout.js";
import { duBytes, listCheckpointRecords, nodeFsSeams, type CheckpointRecord, type FsSeams } from "../quotas/inventory.js";
import {
  projectCheckpointExhaustion,
  resolveQuotaLimits,
  type QuotaInput,
  type SessionQuotaUsage,
} from "../quotas/quotas.js";
import { AgentOsSupervisor, type AgentOsDriver } from "../runtime/agentos.js";
import type { EventEmitter } from "../events/emitter.js";
import { containerResourcesOf } from "../runtime/budget-resources.js";
import type { RuntimeConfig } from "../runtime/config.js";
import { LibpodClient } from "../runtime/libpod-client.js";
import type { OpenShellRunner } from "../runtime/openshell.js";
import type { PhaseEgressContracts } from "../runtime/egress-contract.js";
import { SessionExecution, type SessionContainers, type SupervisorFor } from "../runtime/session-execution.js";
import { checkpointSessionDirOf, type EnvironmentLike } from "../session/paths.js";
import type { SubstrateConfig } from "../knowledge/substrate.js";
import type { DriftSummary } from "../health/drift.js";
import type { HealthSummary } from "../health/slo.js";
import { isControlErrorDetail, type ControlId, type ControlReply, type ControlSelection } from "./channel.js";
import { codeOf, type SessionEntry } from "./sessions.js";
import type { BreakGlass } from "./break-glass.js";
import type { DirectoryGrants } from "./directory-grants.js";
import { AUDIT_LINE_MAX_BYTES, readAuditHead } from "../audit/chain.js";
import { AnchorError, merkleRoot } from "../audit/anchor.js";
import {
  binaryDigestsDigest,
  doctorDigest,
  equivocationDigest,
  headPinDigest,
  heartbeatDigest,
  hostBootHeadDigest,
  metricsDigest,
  principalBatchDigest,
  rollbackReceiptDigest,
  type BinaryDigestPair,
  type DoctorDigestEntry,
  type EquivocationEvidence,
  type PrincipalBatchEntry,
  type RollbackReceiptDigestInput,
  type AnchorJobKind,
} from "../audit/anchor-digests.js";
import { detectEquivocationInAuditTail } from "../audit/equivocation.js";
import type { MetricsSnapshot } from "../observe/metrics.js";

// Default bound for one AgentOS driver call in the production supervisor. The
// only purpose is to keep a hung driver from hanging daemon startup; the
// controller still enforces the policy startup budget around the whole path.
// The supervisor wraps every driver call in this budget, and a sandbox create takes tens of seconds. It
// must exceed the driver's create budget (AGENTOS_START_TIMEOUT_MS in main.ts, 180 s) with margin.
const AGENTOS_CALL_TIMEOUT_MS = 200_000;

export interface BuildDaemonHandleOptions {
  readonly runtimeInput: unknown;
  readonly policyPath: string;
  readonly policy?: Policy;
  readonly sessionId: string;
  // Adapter seam (P6-D12). When exec is omitted the production
  // adapter is built from the seams below; tests inject the existing fakes here.
  readonly exec?: ExecutionService;
  readonly runOpenShell?: OpenShellRunner;
  readonly clock?: () => Date;
  // Production construction seams, used only when exec is omitted.
  readonly libpod?: SessionContainers;
  readonly libpodSocketPath?: string;
  readonly agentosFor?: SupervisorFor;
  readonly agentosDriver?: AgentOsDriver;
  // Host environment filtered to OPENSHELL_ENV_NAMES for the runner (never
  // read from the process: this module reads no environment).
  readonly env?: EnvironmentLike;
  // The three roots from config.json (runtimeRootsOf). The driver reads the same file. A stale REALM_DRIVER_*_ROOT
  // variable is ignored. Without a root a session create is refused before any libpod call.
  readonly secretRoot?: string;
  readonly sandboxStateRoot?: string;
  // Host readers of the create-time conformance proof: the container's OCI config text and its /proc status. Absent, the host
  // reads are used. The startup adoption verdict takes the same readers.
  readonly readOciConfig?: (path: string) => string;
  readonly readProcStatus?: (pid: number) => string;
  // The bound of one session's teardown in milliseconds. Defaults to TEARDOWN_TIMEOUT_MS. A test injects a small value; production never sets it.
  readonly teardownTimeoutMs?: number;
  // Explicit operator opt-in to accept a rootful Podman (REALM_ALLOW_ROOTFUL_PODMAN="1"). Absent, the hardening binding
  // carries the libpod rootless flag unchanged. Passed through to SessionExecution and the adoption verdict.
  readonly allowRootfulPodman?: boolean;
  // The cross-process workspace binding wait budget (upLockWaitMs for up). Absent, a held binding
  // refuses with LOCK_CONFLICT, never waits.
  readonly bindingWaitMs?: number;
  // The async anchor publisher for the tool-call checkpoint ledger (n2-3), built by
  // the daemon entry from the operator's anchor key. Absent, anchor jobs are
  // recorded and stay pending.
  readonly anchorPublisher?: AnchorPublisher;
  // The session's anchor pseudonym resolver (Phase 92), built by the daemon entry for the
  // daemon-keypair publisher. Absent, anchor jobs keep their sessionId-bearing record shape.
  readonly anchorPseudonymOf?: (sessionId: string) => string | undefined;
  // The host-local skill directories of the knowledge tools (Phase 96), resolved by the daemon
  // entry from REALM_SKILL_DIRS or the HOME defaults. Absent, the skills tools read no directory.
  readonly skillDirs?: readonly string[];
  // The events fabric's emitter (E19), shared by every session's handle. Absent, the handle emits nothing.
  readonly events?: EventEmitter;
  // The substrate endpoint of lessons_search source "substrate" (Phase 97), resolved by the
  // daemon entry from REALM_SUBSTRATE_MCP_URL/REALM_SUBSTRATE_TOKEN. Absent, that source
  // refuses POLICY_DENIED (substrate not configured).
  readonly substrate?: SubstrateConfig;
  // The break-glass service (Realm 20, E20), built by startDaemon. Its live egress grants are added to the rules every
  // sandbox create renders and every egress decision reads. Absent, egress is the policy's own (and the phase contract's).
  readonly breakGlass?: Pick<BreakGlass, "widenEgress" | "widenPolicy">;
  // The directory-grant service (Realm for AI Surfaces), built by startDaemon. Its live grants are what the session's
  // tool dispatcher routes grants/<id8>/ paths to, read on every call so a revoked grant stops resolving at once.
  // Absent, no directory is granted and the prefix is an ordinary workspace-relative path.
  readonly directoryGrants?: Pick<DirectoryGrants, "activeFor">;
  // Told, for each brokered request policy admitted, whether the credential source answered (the health monitor's broker SLI). Set
  // per session by startDaemon.
  readonly onBrokerOutcome?: (ok: boolean) => void;
  // Told when the session's credential relay becomes held. Set per session by startDaemon.
  readonly onRelayHeld?: (restarts: number) => void;
}

// The egress rules widened by the session's live break-glass grants (Realm 20, E20), read on every call so an expired grant is gone
// from the next one; undefined without a break-glass service.
export function egressWidener(
  breakGlass: Pick<BreakGlass, "widenEgress"> | undefined,
  sessionId: string,
): ((rules: readonly EgressRule[]) => readonly EgressRule[]) | undefined {
  return breakGlass === undefined ? undefined : (rules) => breakGlass.widenEgress(sessionId, rules);
}

// The policy with the workspace roots of the session's live break-glass path grants added (only the roots: the handle binds its
// workspace once, at build, while egress is widened on every read). Without a service, or with no grant live, the same policy.
export function rootsWidened(breakGlass: Pick<BreakGlass, "widenPolicy"> | undefined, sessionId: string, policy: Policy): Policy {
  return breakGlass === undefined ? policy : { ...policy, workspaceRoots: breakGlass.widenPolicy(sessionId, policy).workspaceRoots };
}

// The report of status, up and down. `notice` is present only after a startup reap that destroyed something, so a reply with
// nothing destroyed has no `notice` key.
interface StatusReport {
  readonly snapshot: StateSnapshot;
  readonly display: DisplayStatus;
  readonly mode: PolicyMode;
  readonly notice?: string;
}

// The reply of status, up and down: the report of the selected session, with the realpath of the root the selection names and
// the session id it maps to.
export interface StatusResult extends StatusReport {
  readonly boundRoot: string;
  readonly sessionId: string;
  // The per-project quota line (Phase 62). Present only when the inventory read finished inside
  // the bound; an unreadable or overlong walk omits it and never fails the status.
  readonly usage?: SessionQuotaUsage;
  // The session lease (E5): present when the leases policy mode is enforce and the session has a lease or the receipt of a
  // wedge reap. The fencing token is never reported.
  readonly lease?: LeaseView;
  // The health verdict of the session (Realm 20 E12) and the drift summary of its last sentinel report (Realm 20 E11). Present only
  // when the daemon runs the health monitor and has judged the session; an older daemon or a session not yet judged omits them.
  readonly health?: HealthSummary;
  readonly drift?: DriftSummary;
  // The confinement phase in force (Realm 20 E10), with the phase the sandbox's network policy was rendered from and whether it is
  // the phase in force's. Present only for a session whose policy merged a confinement overlay.
  readonly egressPhase?: { readonly phase: string; readonly sandboxPhase: string | null; readonly appliedToSandbox: boolean };
  // The session's credential relay, reported only while it is held (git-broker-relay.ts): it keeps failing and is being
  // restarted with a backoff, so brokered credentials are not answered.
  readonly gitRelay?: { readonly state: "held"; readonly restarts: number };
  // The isolation tier in effect for the session's policy (v19.0, FAB-01..03): the tier and its admitted roots.
  readonly isolation?: IsolationStatus;
  // The runtime backend in effect (v19.0, FAB-12..14): podman, or nomad-kata with its active guest allocation id.
  readonly runtime?: RuntimeStatus;
}

export function statusResult(snapshot: StateSnapshot, mode: PolicyMode, notice: string | undefined): StatusReport {
  return {
    snapshot,
    display: displayStatus(snapshot),
    mode,
    ...(notice === undefined ? {} : { notice }),
  };
}

// How long one status caller waits for the usage walk, in milliseconds. Usage is
// informational: it must never hold the status reply open. The wait used to be 5_000 —
// exactly the control channel's status bound (CONTROL_TIMEOUT_MS.status in
// daemon/channel.ts) — so a session whose walk outlasted it (a large checkpoint tree;
// SPE-51270) had every status reply land past the client's own timeout and became
// unreachable while healthy. A caller now waits only this long, then replies with the
// last completed walk, or without usage; the walk itself continues for the next caller.
const STATUS_USAGE_WAIT_MS = 250;

// How long one raw usage walk is reused, in milliseconds. Status polls arrive far more often than
// checkpoint trees change, and a walk over a large tree can outlive the per-caller bound below: without
// sharing, every poll launched a fresh unbounded recursive walk and overlapping walks saturated the
// daemon. Callers within the cooldown share the in-flight or completed walk instead of starting another.
const USAGE_WALK_COOLDOWN_MS = 60_000;

// The raw result of one usage walk: the records and the session checkpoint bytes, before any
// per-caller limits or projection. Only this raw shape is cached, never a projected usage,
// so each caller still applies its own quotas and nowMs to the shared walk.
interface RawSessionUsageWalk {
  readonly records: readonly CheckpointRecord[];
  readonly checkpointBytes: number;
}

interface UsageWalkEntry {
  // When the current or last walk for the key started.
  startedAtMs: number;
  // The walk in flight, or null when none is running. An entry with a walk in flight is
  // never replaced (SPE-51270): replacing one used to strand its traversal to compete
  // with its successor, so polling a slow session piled abandoned walks on the daemon.
  promise: Promise<RawSessionUsageWalk> | null;
  // The last completed walk for the key, served to a caller whose wait on a newer walk
  // expires, so a status reply can carry recent usage without waiting for the walk.
  result: RawSessionUsageWalk | undefined;
}

// The raw usage walks, keyed by stateDir and sessionId: one entry per session ever walked,
// holding its in-flight walk and its last completed result. Settled entries past the cooldown
// are pruned opportunistically when a new walk starts, so the map stays bounded by the
// sessions walked within one cooldown window plus the walks in flight.
const usageWalks = new Map<string, UsageWalkEntry>();

// Best-effort per-session quota usage for the status reply (Phase 62). Never throws and never
// fails the status: an unreadable inventory or an overlong walk omits the usage. nowMs is a
// parameter so tests stay hermetic. The raw walk is single-flight per session: concurrent polls
// and polls within USAGE_WALK_COOLDOWN_MS of a walk start share that walk, while each caller
// still computes its own limits and projection from the shared raw result with its own nowMs.
// A caller waits at most STATUS_USAGE_WAIT_MS for the walk, then falls back to the last
// completed walk for the session, and omits usage only when there is none; the shared walk
// continues for the next caller either way.
export async function sessionQuotaUsage(
  stateDir: string,
  quotas: QuotaInput,
  sessionId: string,
  nowMs: number,
  seams: FsSeams = nodeFsSeams,
): Promise<SessionQuotaUsage | undefined> {
  try {
    const key = `${stateDir}\0${sessionId}`;
    let entry = usageWalks.get(key);
    if (entry === undefined) {
      entry = { startedAtMs: 0, promise: null, result: undefined };
      usageWalks.set(key, entry);
    }
    // A new walk starts only when none is in flight for this session and the last completed
    // walk is absent or past the cooldown. An in-flight walk is never replaced (SPE-51270).
    if (
      entry.promise === null &&
      (entry.result === undefined || nowMs - entry.startedAtMs >= USAGE_WALK_COOLDOWN_MS)
    ) {
      for (const [otherKey, other] of usageWalks) {
        if (otherKey !== key && other.promise === null && nowMs - other.startedAtMs >= USAGE_WALK_COOLDOWN_MS) {
          usageWalks.delete(otherKey);
        }
      }
      entry.startedAtMs = nowMs;
      const walk = Promise.all([
        listCheckpointRecords(stateDir, sessionId, seams),
        duBytes(checkpointSessionDirOf(stateDir, sessionId), seams),
      ]).then(([records, checkpointBytes]): RawSessionUsageWalk => ({ records, checkpointBytes }));
      const tracked = walk.then(
        (raw) => {
          entry.result = raw;
          entry.promise = null;
          return raw;
        },
        (error: unknown) => {
          entry.promise = null;
          throw error;
        },
      );
      entry.promise = tracked;
      // A walk nobody ends up waiting on must not surface as an unhandled rejection.
      tracked.catch(() => {});
    }
    // The caller waits STATUS_USAGE_WAIT_MS at most: on timeout or walk failure it falls
    // back to the last completed walk for the session, and omits usage only when there is
    // none. The walk continues either way for the next caller.
    let raw: RawSessionUsageWalk | undefined;
    if (entry.promise !== null) {
      raw =
        (await withTimeout(entry.promise, STATUS_USAGE_WAIT_MS, "TOOL_TIMEOUT").catch(() => undefined)) ??
        entry.result;
    } else {
      raw = entry.result;
    }
    if (raw === undefined) {
      return undefined;
    }
    const { records, checkpointBytes } = raw;
    const committed = records.filter((record) => record.complete);
    const limits = resolveQuotaLimits(quotas);
    return {
      checkpoints: committed.length,
      checkpointBytes,
      limits,
      projection: projectCheckpointExhaustion(
        committed,
        limits.maxCheckpointBytesPerSession,
        nowMs,
      ),
    };
  } catch {
    return undefined;
  }
}

// The selection a selected method must carry. parseControlSelection guarantees it for every such method.
export function requireSelection(selection: ControlSelection | null): ControlSelection {
  if (selection === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return selection;
}

// The workspace root an up names. parseControlSelection has checked its shape.
export function workspaceRootOf(params: unknown): string {
  if (
    typeof params === "object" &&
    params !== null &&
    "workspaceRoot" in params &&
    typeof params.workspaceRoot === "string"
  ) {
    return params.workspaceRoot;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The runtime input of one session's handle: the daemon's own, with the session's pinned directory as its workspace root.
export function runtimeInputAt(runtimeInput: unknown, workspaceRoot: string): unknown {
  if (typeof runtimeInput !== "object" || runtimeInput === null || Array.isArray(runtimeInput)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { ...runtimeInput, workspaceRoot };
}

// The refusal reply for a thrown error: its catalogue code, plus the cause code when the error has one, plus its
// detail when the error carries one as a bounded printable-ASCII string. An invalid detail is omitted, never
// forwarded, so the refusal still reaches the operator with its code alone.
export function refusalReply(id: ControlId | null, error: unknown): ControlReply {
  const wireError: { code: ErrorCode; causeCode?: ErrorCode; detail?: string } = { code: codeOf(error) };
  if (error instanceof RealmError && error.causeCode !== undefined) {
    wireError.causeCode = error.causeCode;
  }
  const detail: unknown = error instanceof RealmError && "detail" in error ? error.detail : undefined;
  if (isControlErrorDetail(detail)) {
    wireError.detail = detail;
  }
  return { id, error: wireError };
}

// Removes the control socket file. A failure is returned as SCHEMA_INVALID, the refusal every other filesystem
// failure in this module uses, so it is never dropped.
export function removeSocketFile(socketPath: string): RealmError | undefined {
  try {
    rmSync(socketPath, { force: true });
    return undefined;
  } catch {
    return makeRealmError("SCHEMA_INVALID");
  }
}

// The supervisors of one driver, one per session. Each is built on the session's first use and returned for that session from
// then on, so a session's supervision state is one object, shared by the execution path and the doctor probe.
export function supervisorsOver(driver: AgentOsDriver): SupervisorFor {
  const supervisors = new Map<string, AgentOsSupervisor>();
  return (sessionId: string): AgentOsSupervisor => {
    const existing = supervisors.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const made = new AgentOsSupervisor({
      driver,
      sessionId,
      callTimeoutMs: AGENTOS_CALL_TIMEOUT_MS,
      random: Math.random,
      sleep,
      now: () => performance.now(),
    });
    supervisors.set(sessionId, made);
    return made;
  };
}

// The libpod client both entry points build: the caller's, or one over libpodSocketPath when the caller names a socket
// instead, and undefined when neither is given. startDaemon and defaultExec share it, so both reach the same socket.
export function libpodOf(options: {
  readonly libpod?: SessionContainers;
  readonly libpodSocketPath?: string;
  readonly allowRootfulPodman?: boolean;
}): SessionContainers | undefined {
  return options.libpod ??
    (options.libpodSocketPath !== undefined
      ? new LibpodClient(options.libpodSocketPath, {
          ...(options.allowRootfulPodman !== undefined ? { allowRootfulPodman: options.allowRootfulPodman } : {}),
        })
      : undefined);
}

export function defaultExec(
  config: RuntimeConfig,
  policy: Policy,
  options: BuildDaemonHandleOptions,
  runOpenShell: OpenShellRunner,
  egress?: PhaseEgressContracts,
): ExecutionService {
  // The Nomad/Kata backend (v19.0, FAB-12..14): runtime.backend nomad-kata drives the controller lifecycle through Nomad
  // and never touches the libpod client, so no Podman socket is needed or consulted; an unavailable backend refuses.
  if (runtimeBackendOf(policy) === "nomad-kata") {
    return createNomadKataBackend({ config: { image: config.image, stateDir: config.stateDir }, policy });
  }
  const libpod = libpodOf(options);
  if (libpod === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const agentosFor =
    options.agentosFor ?? (options.agentosDriver !== undefined ? supervisorsOver(options.agentosDriver) : undefined);
  // No driver and no supervisor leaves AgentOS unbound: SessionExecution then refuses every runtime-touching
  // call with AGENTOS_NOT_CONFIGURED, so the handle still builds.
  // The pids, memory and cpu budgets of the policy (E15): the create requests them and the verifier holds the container to them.
  const resources = containerResourcesOf(policy.budgets);
  return new SessionExecution({
    libpod,
    runner: runOpenShell,
    ...(resources !== undefined ? { resources } : {}),
    ...(agentosFor !== undefined ? { agentosFor } : {}),
    ...(options.allowRootfulPodman !== undefined ? { allowRootfulPodman: options.allowRootfulPodman } : {}),
    ...(options.secretRoot !== undefined ? { secretRoot: options.secretRoot } : {}),
    ...(options.sandboxStateRoot !== undefined ? { sandboxStateRoot: options.sandboxStateRoot } : {}),
    ...(options.readOciConfig !== undefined ? { readOciConfig: options.readOciConfig } : {}),
    ...(options.readProcStatus !== undefined ? { readProcStatus: options.readProcStatus } : {}),
    env: options.env,
    config: {
      image: config.image,
      stateDir: config.stateDir,
    },
    egressAllow: policy.egressAllow,
    isolation: isolationPolicyOf(policy),
    workspaceRoots: policy.workspaceRoots,
    ...(options.substrate === undefined ? {} : { substrateBridge: { url: options.substrate.url } }),
    // With a confinement overlay each create renders the egress contract of the phase then in force (E10), and with break-glass
    // grants live (E20) it renders the rules they add; with neither, the policy's fixed list is rendered.
    ...(egress === undefined && options.breakGlass === undefined
      ? {}
      : {
          egressAllowSource: (): readonly EgressRule[] =>
            egress?.renderForSandbox() ?? options.breakGlass?.widenEgress(options.sessionId, policy.egressAllow) ?? policy.egressAllow,
          // A running sandbox may carry any rule of the session's ceiling (every phase lies inside it) and the live grants.
          egressCeiling: (): readonly EgressRule[] =>
            options.breakGlass?.widenEgress(options.sessionId, policy.egressAllow) ?? policy.egressAllow,
        }),
  });
}

// Dials a Unix socket and closes it at once, mirroring the doctor default
// (checks.ts). Rejects on refusal or a missing socket with the socket's error,
// and with PODMAN_MACHINE_DOWN when no connection completes within timeoutMs.
export async function defaultConnectSocket(socketPath: string, timeoutMs: number): Promise<void> {
  const socket = await dialWithin(socketPath, timeoutMs, "PODMAN_MACHINE_DOWN");
  socket.destroy();
}

// What a probe of the control socket path found. "alive": a connection completed, so a live owner answers. "absent": nothing
// listens there (a refused connection or a missing path), so the path is stale and may be removed. "timeout": no connection
// completed within the bound. "unknown": any other dial failure, such as EAGAIN from a full accept backlog. Only "absent"
// proves that no owner holds the path (the same rule as isListening in src/runtime/driver/server.ts).
export type SocketProbe = "alive" | "absent" | "timeout" | "unknown";

// Probes the control socket path. dialWithin rejects with a RealmError only on a timeout; any other failure arrives as the
// socket's own Error, whose code says why the dial failed. The dial is a parameter so a test can fail it deterministically.
export function probeSocketAlive(
  socketPath: string,
  timeoutMs: number,
  dial: typeof dialWithin = dialWithin,
): Promise<SocketProbe> {
  return dial(socketPath, timeoutMs, "DAEMON_START_TIMEOUT").then(
    (socket): SocketProbe => {
      socket.destroy();
      return "alive";
    },
    (error: unknown): SocketProbe => {
      if (error instanceof RealmError) {
        return "timeout";
      }
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return code === "ECONNREFUSED" || code === "ENOENT" ? "absent" : "unknown";
    },
  );
}

// Phase 93 cadence sources the daemon does not own. Each returns redacted facts
// only (doctor rows, binary name+sha256 pairs, rollback receipt facts, principal
// segment roots, equivocation evidence); absent, that digest is simply not enqueued. Production wiring
// (daemon/main.ts supplies binaryDigestsOf and doctorChecksOf, startup snapshots
// from doctor/checks-host.ts hostBinaryDigests and one doctor runChecks run, and
// enables the cadence only in daemon-keypair mode) is recorded in
// docs/integration/monitoring-tee.md, "Production wiring status". The principal
// batch is likewise produced within the tick when no principalBatchOf supplier
// is supplied: the tick scans only the audit lines appended since the last
// tick (the per-tick window at startAnchorCadence below) and groups them by
// stamped did. A supplied principalBatchOf overrides that scan. Rollback
// receipts are not polled through a cadence
// source: they are enqueued event-driven by enqueueRollbackReceiptDigest below on
// rollback-execute success. Equivocation is likewise event-driven within the
// tick, not periodic polling of a supplier's snapshot: when no equivocationOf
// supplier is supplied, the tick itself runs the bounded tail scan
// (detectEquivocationInAuditTail in audit/equivocation.ts) over the session's
// audit file and enqueues the one detection, if any. A supplied equivocationOf
// overrides that scan; undefined there means no evidence that tick. The
// deterministic cadence receipt dedups a recurring fork across ticks, so the
// same evidence mints one job while it stays in the window.
export interface AnchorCadenceSources {
  readonly doctorChecksOf?: () => readonly DoctorDigestEntry[];
  readonly binaryDigestsOf?: () => readonly BinaryDigestPair[];
  readonly rollbackReceiptsOf?: (sessionId: string) => readonly RollbackReceiptDigestInput[];
  readonly principalBatchOf?: (sessionId: string) => readonly PrincipalBatchEntry[];
  readonly equivocationOf?: (sessionId: string) => readonly EquivocationEvidence[] | undefined;
}

// The publish cadence (Phase 93): a daemon-level timer that enqueues each tick's
// redacted digests through the Phase 92 queue. Per-session facts (heartbeat,
// head-pin, principal batch, rollback receipts, equivocation) go to that session's ledger;
// daemon-global facts (metrics, host-boot head, doctor, binary digests) go to the
// first admitted session's ledger only, so one tick mints one job per kind.
// Every enqueue is fail-closed: no pseudonym means no cadence job for that session
// (a sessionId-bearing cadence record is never minted), no publisher means the
// job stays pending, and a throwing source or builder is contained per digest so
// the timer never surfaces into a tool call or the control dispatch.
export interface AnchorCadenceOptions {
  readonly intervalMs: number;
  readonly stateDir: string;
  readonly pseudonymOf: (sessionId: string) => string | undefined;
  readonly metricsOf: () => MetricsSnapshot;
  readonly entriesOf: () => Iterable<SessionEntry>;
  readonly sources?: AnchorCadenceSources;
}

function enqueueDigest(
  ledger: CheckpointLedger,
  kind: Exclude<AnchorJobKind, "audit">,
  digestSha256: string,
  pseudonym: string,
): void {
  try {
    ledger.enqueueAnchorDigest({ kind, digestSha256, pseudonym });
  } catch {
    // The ledger contains its own failures; this guard keeps one bad digest from
    // stopping the rest of the tick. No error text reaches a sink.
  }
}

export type RollbackReceiptEnqueue =
  | { readonly outcome: "enqueued"; readonly receiptId: string }
  | { readonly outcome: "skipped" }
  | { readonly outcome: "failed"; readonly code: ErrorCode };

// Feature 9, event-driven (not cadence-polled): enqueue one successful rollback
// receipt's digest on its session ledger. Never throws. Without a pseudonym the
// enqueue is skipped fail-closed (a sessionId-bearing cadence record is never
// minted); a malformed receipt or a contained ledger failure is "failed" with
// the catalogue code, so the caller can warn without failing the rollback.
export function enqueueRollbackReceiptDigest(input: {
  readonly ledger: CheckpointLedger;
  readonly sessionId: string;
  readonly receipt: RollbackReceiptDigestInput;
  readonly pseudonymOf?: ((sessionId: string) => string | undefined) | undefined;
}): RollbackReceiptEnqueue {
  try {
    const pseudonym = input.pseudonymOf?.(input.sessionId);
    if (pseudonym === undefined) {
      return { outcome: "skipped" };
    }
    const digestSha256 = rollbackReceiptDigest(input.receipt);
    const receiptId = input.ledger.enqueueAnchorDigest({ kind: "rollback", digestSha256, pseudonym });
    if (receiptId === undefined) {
      return { outcome: "failed", code: input.ledger.lastError ?? "AUDIT_WRITE_FAILED" };
    }
    return { outcome: "enqueued", receiptId };
  } catch (error: unknown) {
    const code = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
    return { outcome: "failed", code };
  }
}

// The principal-batch per-tick window (owner HITL 2026-12-11): each tick
// attests only audit lines appended since the previous tick. The closure in
// startAnchorCadence holds one byte offset per session, initialised to the
// audit file's size at cadence start, so lines already present then (and any
// appended while the daemon was down, before a restart re-initialises the
// offsets) are unattested — the restart gap. The read is bounded like the
// equivocation tail scan (chain.ts readAuditTailLines): at most 64 complete
// lines examined and at most AUDIT_LINE_MAX_BYTES of line bytes charged per
// tick. A line over that bound is consumed and dropped (never buffered; its
// full scanned length charges the byte budget, so at most one over-bound
// line drops per tick and the rest wait for later ticks), so it cannot
// wedge the window at its start forever. consumedEnd advances exactly to
// the end of each consumed line (attested, excluded, or dropped) and no
// further. An incomplete trailing line — including an unterminated
// over-bound line — is left unconsumed and rescanned from consumedEnd on
// every later tick: chunk-by-chunk never buffered whole, so memory stays
// bounded, but the scan churn is bounded per tick only by that line's
// length so far (to EOF each tick) until a terminator arrives and it is
// consumed (attested if within bound, dropped if over) — an accepted,
// documented rescans-per-tick cost for a torn tail, never a wedge (F-1
// residual). Lines beyond the caps in a busy window are picked up by later
// ticks, earliest first. A within-bound line that only exceeds this tick's
// REMAINING byte budget is likewise left unconsumed, deliberately: the
// next tick's budget resets to the full cap, the line (at most the cap
// alone) fits on its own, and it attests then — deferral, never loss or
// a wedge (F-9). Before reading, the opened fd's identity is checked
// against the path (dev+ino, F-11): a swap between open and check makes
// the file unreadable for this tick (offset kept), never a read of a
// different inode than the one sized.
const PRINCIPAL_WINDOW_MAX_LINES = 64;
const PRINCIPAL_WINDOW_MAX_BYTES = AUDIT_LINE_MAX_BYTES;
const PRINCIPAL_WINDOW_CHUNK_BYTES = 64 * 1024;
const PRINCIPAL_DID_KEY = /^did:key:z[1-9A-HJ-NP-Za-km-z]{32,64}$/;
// Whether `file` still names the inode behind an already-open fd: lstat
// (not stat, so a swapped-in symlink names itself, never its target) must
// agree with the fd's fstat on device and inode. Checked immediately
// after open+fstat and before any read (F-11): a path swapped between
// open and this check reads as unreadable/absent (callers return their
// absent value, never throw). A swap after the check cannot affect the
// reads — they are on the checked fd's inode either way.
function pathNamesFd(file: string, stats: Stats): boolean {
  try {
    const named = lstatSync(file);
    return named.dev === stats.dev && named.ino === stats.ino;
  } catch {
    return false;
  }
}

// The size of one regular audit file, 0 when absent, unreadable, not a
// regular file, or no longer the inode that was opened (path swap between
// open and the identity check, F-11). Never throws.
function auditFileSize(file: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    return stats.isFile() && pathNamesFd(file, stats) ? stats.size : 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// The did:key a line stamps, or undefined: lines without one, with a malformed
// one, or unparsed are excluded from the batch, never attested.
function principalOfLine(line: Uint8Array): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(line).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const did = (value as Record<string, unknown>)["did"];
  return typeof did === "string" && PRINCIPAL_DID_KEY.test(did) ? did : undefined;
}

// One tick's principal batch for one session: the complete lines appended
// since the offset held for it in `offsets`, grouped by stamped did, each
// mapped to the Merkle root over its own line bytes (anchor.ts merkleRoot).
// Advances the offset past every consumed complete line (attested or
// excluded) and past every over-bound line (consumed, dropped, never
// attested, charged at its scanned length against the byte budget);
// leaves an incomplete trailing line, and a within-bound line that only
// exceeds this tick's remaining byte budget, unconsumed for the next
// tick — where the budget resets to the full cap and the line, at most
// the cap alone, fits and attests then (F-9 deferral, not loss). Undefined
// when the window is empty or carries no did:key line — the builder throws
// on an empty batch, so it is never called empty. A file that shrank below
// the offset (truncation/rotation) rescans from 0 under the same caps.
// Never throws: an unreadable file yields undefined and keeps its offset
// (a never-seen session records 0, so a later-created file is read from its
// start under the caps); a session first seen after cadence start records
// the current file size, so its first window is empty.
function principalBatchWindow(file: string, offsets: Map<string, number>, sessionId: string): readonly PrincipalBatchEntry[] | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    if (!offsets.has(sessionId)) {
      offsets.set(sessionId, 0);
    }
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      if (!offsets.has(sessionId)) {
        offsets.set(sessionId, 0);
      }
      return undefined;
    }
    if (!pathNamesFd(file, stats)) {
      // Path swapped between open and check (F-11): treat as unreadable —
      // keep any held offset, record 0 for a never-seen session exactly as
      // the open-failure branch above, and read nothing from the fd.
      if (!offsets.has(sessionId)) {
        offsets.set(sessionId, 0);
      }
      return undefined;
    }
    let offset = offsets.get(sessionId);
    if (offset === undefined) {
      offsets.set(sessionId, stats.size);
      return undefined;
    }
    if (offset > stats.size) {
      offset = 0;
    }
    if (offset === stats.size) {
      offsets.set(sessionId, offset);
      return undefined;
    }
    // Read line by line in fixed chunks, so memory stays bounded by the
    // largest accepted line however long an over-bound line is. A line over
    // AUDIT_LINE_MAX_BYTES (which, as the first line of a window, is also
    // the lineBytes + lineLength > cap case, the cap being that bound) is
    // skipped chunk by chunk without ever being buffered and is consumed:
    // the offset advances past its newline, it is excluded from the batch,
    // and its full scanned length charges the byte budget, so the tick
    // ends after it (at most one over-bound line per tick) and following
    // lines wait for a later tick — bounded churn, never a wedge. A line
    // within the line bound that only exceeds this tick's REMAINING byte
    // budget (lineBytes + lineLength > cap with lineLength <= cap) is left
    // unconsumed — consumedEnd stays at its start and the partially
    // scanned buffer is discarded — because the next tick's budget resets
    // to the full cap, where the line fits alone and attests then (F-9):
    // a one-tick deferral with a rescan, never a dropped line. An
    // incomplete trailing line is likewise left unconsumed (partial read
    // at EOF, no newline: consumedEnd stays at its start and the scan
    // exits cleanly, resuming there next tick). That includes an
    // unterminated OVER-BOUND line, which is rescanned chunk-by-chunk
    // from consumedEnd every tick until its terminator arrives: memory
    // bounded (never buffered once over-bound), per-tick churn bounded
    // by that line's length so far — the documented F-1 residual cost of
    // a torn over-bound tail, accepted rather than buffering it whole.
    const groups: [string, Buffer[]][] = [];
    let consumedEnd = offset;
    let lineBytes = 0;
    let windowLines = 0;
    let cursor = offset;
    const chunk = Buffer.alloc(PRINCIPAL_WINDOW_CHUNK_BYTES);
    while (windowLines !== PRINCIPAL_WINDOW_MAX_LINES) {
      if (cursor === stats.size) {
        break;
      }
      const parts: Buffer[] = [];
      let lineLength = 0;
      let oversized = false;
      let lineEnd = -1;
      let scan = cursor;
      while (lineEnd === -1) {
        if (scan === stats.size) {
          break;
        }
        const wanted = Math.min(chunk.length, stats.size - scan);
        let filled = 0;
        while (filled !== wanted) {
          const read = readSync(fd, chunk, filled, wanted - filled, scan + filled);
          if (read === 0) {
            break;
          }
          filled += read;
        }
        if (filled === 0) {
          break;
        }
        const view = chunk.subarray(0, filled);
        const newline = view.indexOf(0x0a);
        if (newline >= 0) {
          lineLength += newline;
          if (!oversized) {
            if (lineLength > AUDIT_LINE_MAX_BYTES) {
              oversized = true;
              parts.length = 0;
            } else if (newline > 0) {
              parts.push(Buffer.from(view.subarray(0, newline)));
            }
          }
          lineEnd = scan + newline + 1;
        } else {
          lineLength += filled;
          if (!oversized) {
            if (lineLength > AUDIT_LINE_MAX_BYTES) {
              oversized = true;
              parts.length = 0;
            } else {
              parts.push(Buffer.from(view));
            }
          }
          scan += filled;
          if (filled !== wanted) {
            break;
          }
        }
      }
      if (lineEnd === -1) {
        break;
      }
      windowLines += 1;
      if (oversized) {
        lineBytes += lineLength;
        consumedEnd = lineEnd;
        cursor = lineEnd;
        if (lineBytes > PRINCIPAL_WINDOW_MAX_BYTES) {
          break;
        }
        continue;
      }
      if (lineBytes + lineLength > PRINCIPAL_WINDOW_MAX_BYTES) {
        break;
      }
      const line = Buffer.concat(parts, lineLength);
      lineBytes += lineLength;
      consumedEnd = lineEnd;
      cursor = lineEnd;
      const principal = principalOfLine(line);
      if (principal !== undefined) {
        const group = groups.find(function ([groupPrincipal]) { return groupPrincipal === principal; });
        if (group === undefined) {
          groups.push([principal, [line]]);
        } else {
          group[1].push(line);
        }
      }
    }
    offsets.set(sessionId, consumedEnd);
    if (groups.length === 0) {
      return undefined;
    }
    return groups.map(function ([principal, lines]) {
      return { principal, rootSha256: Buffer.from(merkleRoot(lines)).toString("hex") };
    });
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

// Starts the cadence timer and returns its stop. The first tick runs after one
// interval, never synchronously at start, so boot is unchanged.
export function startAnchorCadence(options: AnchorCadenceOptions): () => void {
  // Per-session principal-batch window offsets, held only in this closure.
  // Sessions enumerated at cadence start initialise to their audit file's
  // current size, so lines already present (and any appended while the
  // daemon was down) stay unattested; a session first seen later initialises
  // on first sight inside principalBatchWindow. A throwing resolver here
  // skips the eager pass only — the tick's first-sight init still applies.
  const principalOffsets = new Map<string, number>();
  try {
    for (const entry of options.entriesOf()) {
      if (!principalOffsets.has(entry.sessionId)) {
        principalOffsets.set(entry.sessionId, auditFileSize(join(options.stateDir, "audit", `${entry.sessionId}.jsonl`)));
      }
    }
  } catch {
    // Eager init is best-effort; first sight in a tick initialises.
  }
  const tick = (): void => {
    // Shared-input resolution (entries iteration, pseudonymOf, readAuditHead)
    // sits in this outer try: a throw there skips the tick. Each source
    // supplier + digest build + enqueue sits in its own inner try (F-4), so
    // one throwing source, builder or entry digest never skips the rest of
    // the tick and never escapes the interval callback (F-2). No error text
    // reaches a sink from either layer.
    try {
      let first = true;
      for (const entry of options.entriesOf()) {
        const pseudonym = options.pseudonymOf(entry.sessionId);
        if (pseudonym === undefined) {
          continue;
        }
        const enqueue = entry.handle.ledger;
        const auditFile = join(options.stateDir, "audit", `${entry.sessionId}.jsonl`);
        const head = readAuditHead(auditFile);
        if (head.state === "head") {
          try {
            enqueueDigest(enqueue, "heartbeat", heartbeatDigest({ seq: head.head.seq, headSha256: head.head.hash, pseudonym }), pseudonym);
          } catch {
            // Contained per digest.
          }
          try {
            enqueueDigest(enqueue, "head-pin", headPinDigest({ seq: head.head.seq, hash: head.head.hash }), pseudonym);
          } catch {
            // Contained per digest.
          }
        }
        try {
          const supplier = options.sources?.principalBatchOf;
          let principals: readonly PrincipalBatchEntry[];
          if (supplier !== undefined) {
            principals = supplier(entry.sessionId);
          } else {
            principals = principalBatchWindow(auditFile, principalOffsets, entry.sessionId) ?? [];
          }
          if (principals.length > 0) {
            enqueueDigest(enqueue, "principal-batch", principalBatchDigest(principals), pseudonym);
          }
        } catch {
          // A throwing supplier or malformed batch skips this digest only.
        }
        try {
          for (const receipt of options.sources?.rollbackReceiptsOf?.(entry.sessionId) ?? []) {
            try {
              enqueueDigest(enqueue, "rollback", rollbackReceiptDigest(receipt), pseudonym);
            } catch {
              // Contained per receipt.
            }
          }
        } catch {
          // A throwing supplier skips this entry's receipts only.
        }
        try {
          const supplier = options.sources?.equivocationOf;
          let evidences: readonly EquivocationEvidence[];
          if (supplier !== undefined) {
            evidences = supplier(entry.sessionId) ?? [];
          } else {
            const detection = detectEquivocationInAuditTail(auditFile);
            evidences = detection === undefined ? [] : [detection.evidence];
          }
          for (const evidence of evidences) {
            try {
              enqueueDigest(enqueue, "equivocation", equivocationDigest(evidence), pseudonym);
            } catch {
              // Contained per evidence.
            }
          }
        } catch {
          // A throwing supplier skips this entry's equivocation only.
        }
        if (first) {
          first = false;
          try {
            enqueueDigest(enqueue, "metrics", metricsDigest(options.metricsOf()), pseudonym);
          } catch {
            // Contained per digest.
          }
          const bootHead = readAuditHead(join(options.stateDir, "audit", "host-boot.jsonl"));
          if (bootHead.state === "head") {
            try {
              enqueueDigest(enqueue, "host-boot", hostBootHeadDigest(bootHead.head.hash), pseudonym);
            } catch {
              // Contained per digest.
            }
          }
          try {
            const doctor = options.sources?.doctorChecksOf?.() ?? [];
            if (doctor.length > 0) {
              enqueueDigest(enqueue, "doctor", doctorDigest(doctor), pseudonym);
            }
          } catch {
            // A throwing supplier or malformed rows skip this digest only.
          }
          try {
            const binaries = options.sources?.binaryDigestsOf?.() ?? [];
            if (binaries.length > 0) {
              enqueueDigest(enqueue, "binary-digests", binaryDigestsDigest(binaries), pseudonym);
            }
          } catch {
            // A throwing supplier or malformed pairs skip this digest only.
          }
        }
      }
    } catch {
      // A throwing resolver or head read skips this tick.
    }
  };
  const timer = setInterval(tick, options.intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}
