// Daemon: single-owner start, reap-before-serve, selected method dispatch, and graceful shutdown (P6-D1, P6-D4, P6-D12).
// buildDaemonHandle wires createRealmHandle with the production adapters (SessionExecution over the
// libpod client, the production OpenShell runner, Date clock); tests inject
// the existing fakes at the same seam. startDaemon binds the control socket once per state directory,
// runs the startup maintenance (runStartupMaintenance: the selective reap, the orphan temp-file sweep and the audit
// reconciliation), opens the gate, then hydrates the adopted sessions while serving (CRASH-01, CRASH-02, CRASH-04), and dispatches the
// CONTROL_METHODS from the channel. Each admitted project (MULTI-02) has its own handle, held in a SessionEntry keyed by
// session id (sessions.ts); every selected request acts on the entry its selection names and on no other. A session's
// teardown bounds its wait by TEARDOWN_TIMEOUT_MS; socket I/O keeps SOCKET_TIMEOUT_MS. With no AgentOS driver or supervisor
// bound, a handle still builds and up refuses with AGENTOS_NOT_CONFIGURED. This module parses no argv,
// spawns no daemon process, and reads no process environment: every host value arrives through its options.

import type { Server } from "node:net";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { appendAudit } from "../audit/log.js";
import { createCapabilityGate } from "../capability/gate.js";
import { leasePolicyOf } from "../core/lease-contract.js";
import { newCorrelationId } from "../observe/ids.js";
import { nullLogger, type Logger } from "../observe/logger.js";
import { createMetrics, type Metrics } from "../observe/metrics.js";
import { startDaemonHealth, type DaemonHealthOptions } from "./health-wiring.js";
import { makeRealmError, RealmError, stackFramesOf, type ErrorCode } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import type { Policy } from "../contract/validate.js";
import { isolationStatusOf } from "../core/isolation.js";
import { loadPolicyFile } from "../core/policy.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { runtimeBackendOf, runtimeStatusOf, type RuntimeStatus } from "../runtime/backend.js";
import { createNomadKataBackend } from "../runtime/nomad-kata.js";
import { registerThread, setThreadState, threadForSession } from "../session/thread-registry.js";
import { acquireWorktreeClaim, type WorktreeClaimHandle } from "../session/worktree-claim.js";
import { sleep } from "../core/timeout.js";
import { defaultRunCommand, runChecks, type AgentOsReading, type CheckResult, type DoctorOptions } from "../doctor/checks.js";
import { bindRoot, type PinnedRoot } from "../fs/root.js";
import { TEARDOWN_TIMEOUT_MS } from "../lifecycle/bounds.js";
import { isLiveState, storedPinOf } from "../lifecycle/session-state.js";
import { createRealmHandle, type RealmHandle } from "../realm/compose.js";
import { loadRuntimeConfig } from "../runtime/config.js";
import { phaseEgressFor } from "../runtime/egress-contract.js";
import { MAX_CONCURRENT_SESSIONS } from "../runtime/hardening.js";
import { readHostProcStatus } from "../runtime/kernel-caps.js";
import { productionOpenShellRunner } from "../runtime/session-execution.js";
import { deleteSandbox } from "../runtime/openshell.js";
import { readHostOciConfig } from "../runtime/seccomp-evidence.js";
import { SANDBOX_DELETE_DEADLINE_MS } from "../runtime/teardown-stages.js";
import {
  probePodman,
  type ConnectSocket,
  type PodmanProbeResult,
  type RunCommand,
} from "../runtime/podman-probe.js";
import type { MonotonicSource } from "../session/lease.js";
import { acquireSessionLock, releaseSessionLock } from "../session/checkpoint-lock.js";
import { controlSocketPath, sessionIdOfWorkspace } from "../session/paths.js";
import { listResetJournals } from "../session/reset-journal.js";
import { SessionStore } from "../session/store.js";
import { writeWorkspacePin } from "../session/workspace-pin.js";
import { readWorkspaceEntry, removeWorkspaceEntry, writeWorkspaceEntry } from "../session/workspace-registry.js";
import { AdmissionLedger } from "./admission.js";
import { EMPTY_BROKER_STATUS } from "./broker-core.js";
import {
  chmodSocket,
  CONTROL_TIMEOUT_MS,
  ensureSocketDir,
  isRecord,
  parseControlSelection,
  SOCKET_TIMEOUT_MS,
  type ControlId,
  type ControlMethod,
  type ControlReply,
  type ControlSelection,
  type SocketDirDeps,
  type Tenancy,
} from "./channel.js";
import { startAnchorDrain } from "./anchor-drain.js";
import { runSnapshotBoundary } from "./boundary.js";
import { createControlServer, type KnownControlRequest } from "./control-server.js";
import { METHOD_RULES, SessionAccessLocks, lockWaitMs } from "./method-locks.js";
import { startDaemonBudgetMonitor, type DaemonBudgetOptions } from "./budget-wiring.js";
import { runSessionBudgets } from "./session-budgets.js";
import { runDataplaneControl } from "./dataplane-control.js";
import { startDaemonDataplane } from "./dataplane-ops.js";
import { desktopAttachReply } from "./desktop-attach-control.js";
import { createEventFabric, emitReapCompleted } from "../events/fabric.js";
import { startBreakGlass, type BreakGlassOptions } from "./break-glass.js";
import { breakGlassSessionOf, runBreakGlass, runBreakGlassApprove } from "./break-glass-control.js";
import { startDirectoryGrants, type DirectoryGrantsOptions } from "./directory-grants.js";
import { directoryGrantsSessionOf, runDirectoryGrants, runDirectoryGrantsAdmin } from "./directory-grants-control.js";
import { runConfinementProof, sandboxEvidenceOver, type ConfinementProofDeps } from "./confinement-proof.js";
import type { CallLease } from "../tools/dispatch.js";
import { wireOutcome } from "./client.js";
import { createControlAdmission } from "./control-fence.js";
import { egressStatusFragment, runEgressPhase } from "./egress-phase.js";
import { switchReceiptCheckFor } from "./switch-receipt.js";
import { createHostBootRecorder } from "./host-boot.js";
import { siwsStepOf } from "./siws-step.js";
import { createLeaseService } from "./lease-service.js";
import { createDaemonCrews, runCrewRequest } from "./crew-host.js";
import { CrewStore } from "../session/crew-store.js";
import { resolveQuotaLimits } from "../quotas/quotas.js";
import { logToolResult } from "./tool-log.js";
import { cleanRoomSeamsOver, runVerifyClean, type CleanRoomHostDeps } from "./clean-room-host.js";
import { createCleanRoomGuard } from "./clean-room-guard.js";
import { runHostGitArchive, runHostGitResolve } from "./git-broker-host.js";
import { rollbackExecuteReply, rollbackPlanReply, type RollbackMethodContext } from "./rollback-methods.js";
import { createDaemonWarmPool, warmPoolPolicyOf } from "./warm-pool-host.js";
import {
  defaultConnectSocket,
  defaultExec,
  egressWidener,
  libpodOf,
  probeSocketAlive,
  refusalReply,
  removeSocketFile,
  requireSelection,
  rootsWidened,
  runtimeInputAt,
  sessionQuotaUsage,
  statusResult,
  supervisorsOver,
  startAnchorCadence,
  workspaceRootOf,
  type BuildDaemonHandleOptions,
  type SocketProbe,
  type StatusResult,
  type AnchorCadenceSources,
} from "./seams.js";
import { closeDataplane, stopSessions } from "./teardown.js";
import {
  catalogueCode,
  catalogueCauseOf,
  codeOf,
  DAEMON_REPLY_ALLOWANCE_MS,
  downLockWaitMs,
  isSessionLockHeld,
  reserveAdmission,
  resolveSelection,
  settleFailedCreate,
  SessionHealth,
  SessionRegistry,
  unboundSnapshot,
  upLockWaitMs,
  withSessionLock,
  type ResolvedSelection,
  type SessionEntry,
} from "./sessions.js";
import { SWARM_ANNOUNCE_MS, swarmReceiverFor } from "./swarm-receiver.js";
import { releaseCrewClaims } from "../knowledge/dataplane.js";
import { createDataplaneClient } from "../knowledge/dataplane-client.js";
import {
  adoptionVerdictOver,
  runStartupMaintenance,
  startupNoticeOf,
  startupReapSeamsOver,
  STARTUP_MAINTENANCE_BUDGET_MS,
  type AdoptionVerdictDeps,
  type StartupReapSeams,
  type StartupReport,
} from "./startup.js";
import { SessionReconciler, runReconcileSeeds } from "./reconcile.js";
import type { ClassifyProbeFailureInput } from "../lifecycle/refresh-classify.js";

export interface StartDaemonOptions extends Omit<BuildDaemonHandleOptions, "sessionId" | "breakGlass" | "onBrokerOutcome" | "onRelayHeld"> {
  // The monotonic source lease expiry and wedge age are measured on (src/session/lease-monotonic.ts). The entry passes the
  // production one; absent, the lease clock is the wall clock (tests that drive an injected clock).
  readonly leaseMonotonic?: MonotonicSource;
  // Test seams of the break-glass service: the uid it records, its expiry timer and its request id source.
  readonly breakGlassSeams?: Partial<Pick<BreakGlassOptions, "uid" | "timer" | "newId">>;
  // Test seams of the directory-grant service: the uid it records, its expiry timer and its grant id source.
  readonly directoryGrantsSeams?: Partial<Pick<DirectoryGrantsOptions, "uid" | "timer" | "newId">>;
  // Probe seam for up (P6-D5). Defaults to the real probePodman over the
  // injected command/socket seams; tests inject a scripted result.
  readonly probe?: () => Promise<PodmanProbeResult>;
  readonly runCommand?: RunCommand;
  readonly connectSocket?: ConnectSocket;
  readonly probeTimeoutMs?: number;
  // Doctor seam. Defaults to runChecks over the daemon state directory; tests
  // inject a scripted report.
  readonly runChecks?: (options: DoctorOptions) => Promise<readonly CheckResult[]>;
  readonly doctorOptions?: Omit<DoctorOptions, "stateDir" | "env">;
  // Observer for a health probe that threw. The controller has already recorded any outcome that changes the session state; this
  // receives the catalogue code of the failure, including a refusal that left the state unchanged. It must not throw.
  readonly onHealthProbeFailure?: (code: ErrorCode) => void;
  // The bounded re-attach each session's health loop runs after a probe moves it to error: attempts and the delay unit in milliseconds.
  // Absent, a probe failure is terminal until an explicit retry. The daemon process enables it (daemon/main.ts), so a driver restart,
  // which restarts the sandbox's container and ends its runner, does not leave the project disconnected.
  readonly healthReattach?: { readonly attempts: number; readonly delayMs: number };
  // The startup reconcile each session carries (SPE-51270): the backoff waits of one flight, in milliseconds.
  // Absent, reconcilers are built inert and no startup seed is driven. The daemon process enables it (daemon/main.ts),
  // so a restart that strands a bound session in error with no container is recovered by the daemon itself.
  readonly reconcile?: { readonly delaysMs: readonly number[] };
  // Observer for the startup maintenance report (CRASH-04). It runs once per start, after the reap, the sweep, the reconciliation and
  // the hydrations, which run while the daemon serves. It must not throw; a throw aborts the start.
  readonly onStartup?: (report: StartupReport) => void;
  // The budget of the startup temp-file sweep and audit reconciliation together, in milliseconds counted from the end of the
  // reap. Defaults to STARTUP_MAINTENANCE_BUDGET_MS; a test passes 0 or a small value.
  readonly startupMaintenanceBudgetMs?: number;
  // Monotonic clock for that budget, in milliseconds. Defaults to performance.now(); a test injects its own.
  readonly monotonicNow?: () => number;
  readonly store?: Pick<SessionStore, "list" | "load" | "delete" | "save" | "loadWithHash"> & Partial<Pick<SessionStore, "quarantine" | "pruneQuarantine">>;
  readonly socketDirDeps?: SocketDirDeps;
  // Bound for one socket operation and for draining in-flight requests on down.
  readonly timeoutMs?: number;
  // Test seam: the probe of the control socket path that runs before a stale socket is removed. Defaults to probeSocketAlive.
  readonly probeSocket?: (socketPath: string, timeoutMs: number) => Promise<SocketProbe>;
  // Test seam: receives the listening server, so a test can fail it the way the runtime would.
  readonly onServer?: (server: Server) => void;
  // Request log (OBS-02). Defaults to a logger that writes nothing. The entry passes one whose sink is the daemon log.
  readonly logger?: Logger;
  // Lines the entry's file sinks wrote to stderr instead (owner ruling 2026-11-07, item 14). Defaults to zero.
  readonly logLinesFallback?: () => number;
  // The most sessions the daemon admits at once (C7). Defaults to MAX_CONCURRENT_SESSIONS.
  readonly maxSessions?: number;
  // Builds the handle of one admitted session. Defaults to buildDaemonHandle; a test wraps it to patch a controller before up.
  readonly buildHandle?: (options: BuildDaemonHandleOptions) => RealmHandle;
  // Called with a session id after its container is created, and after its record and registry entry are removed on its
  // destroy. The daemon reads no audit file; the caller does.
  readonly onAuditHead?: (sessionId: string) => void;
  // The client bound of each method that waits on a lock, in milliseconds. Defaults to CONTROL_TIMEOUT_MS.
  readonly clientBoundMs?: Partial<Record<"up" | "down", number>>;
  // The slack kept on a client bound for the reply. Defaults to DAEMON_REPLY_ALLOWANCE_MS.
  readonly replyAllowanceMs?: number;
  // Phase 93 publish cadence. Absent, no cadence timer runs and no cadence job is
  // enqueued. When set, the daemon enqueues redacted-digest jobs on the Phase 92
  // queue per tick (seams.ts startAnchorCadence); a session with no pseudonym
  // from pseudonymOf (or anchorPseudonymOf) enqueues nothing.
  readonly anchorCadence?: {
    readonly intervalMs: number;
    readonly pseudonymOf?: (sessionId: string) => string | undefined;
    readonly sources?: AnchorCadenceSources;
  };
  // The health monitor (Realm 20 E11, E12): SLO verdicts, bounded self-healing and the drift sentinel. Absent, no timer runs and no
  // session is judged. The daemon process enables it (daemon/main.ts).
  readonly health?: DaemonHealthOptions;
  // The disk-budget monitor (Realm 20, E15): observes each active session's footprint against its diskMb on a timer. Absent, no timer
  // runs. The daemon process enables it (daemon/main.ts).
  readonly budgetMonitor?: DaemonBudgetOptions;
  // Given the daemon's stop as soon as it is listening, before the startup maintenance has finished, so a signal can stop a
  // daemon that is still starting.
  readonly onStoppable?: (stop: () => Promise<void>) => void;
  // The period of the drain of anchor queues with no live session, which runs only with an anchorPublisher.
  readonly anchorDrainIntervalMs?: number;
}

export interface StartedDaemon {
  readonly socketPath: string;
  // Resolves when the daemon has stopped: every session is stopped, the server is released and the socket is removed.
  // Rejects with the stop reason when the listening server failed. The entrypoint exits the process then; this
  // module never exits.
  readonly done: Promise<void>;
  // Stops every admitted session in process and ends the daemon. It sends no control message and writes no reply. Rejects
  // with the teardown's code when a session did not stop; the daemon has stopped either way.
  stop(): Promise<void>;
  // The entry of an admitted session, or undefined. It is the only way to reach a session's handle.
  session(sessionId: string): SessionEntry | undefined;
  committedCount(): number;
  isCommitted(sessionId: string): boolean;
}

// Builds the shared composition root wiring (P6-D12): the exact
// createRealmHandle path the realm mcp surface uses, so no second tool path can
// bypass the dispatcher. Production adapters are built only for the seams the
// caller leaves open; every supplied fake flows through untouched.
export function buildDaemonHandle(options: BuildDaemonHandleOptions): RealmHandle {
  const config = loadRuntimeConfig(options.runtimeInput);
  // A live break-glass path grant lets this session's workspace bind under it (compose binds once, at build).
  const policy = rootsWidened(options.breakGlass, options.sessionId, options.policy ?? loadPolicyFile(options.policyPath));
  const clock = options.clock ?? (() => new Date());
  const runOpenShell =
    options.runOpenShell ?? productionOpenShellRunner(options.env ?? {});
  const egress = phaseEgressFor(policy, options.sessionId, config.stateDir, egressWidener(options.breakGlass, options.sessionId));
  const exec = options.exec ?? defaultExec(config, policy, options, runOpenShell, egress);
  return createRealmHandle({
    runtimeInput: options.runtimeInput,
    policyPath: options.policyPath,
    policy,
    sessionId: options.sessionId,
    exec,
    ...(egress === undefined ? {} : { egress }),
    // The rules a live policy set starts from: the phase in force and any live break-glass grant.
    egressBase: () => egress?.effective() ?? options.breakGlass?.widenEgress(options.sessionId, policy.egressAllow) ?? policy.egressAllow,
    clock,
    runOpenShell,
    env: options.env ?? {},
    ...(options.teardownTimeoutMs !== undefined ? { teardownTimeoutMs: options.teardownTimeoutMs } : {}),
    ...(options.bindingWaitMs !== undefined ? { bindingWaitMs: options.bindingWaitMs } : {}),
    ...(options.anchorPublisher !== undefined ? { anchorPublisher: options.anchorPublisher } : {}),
    ...(options.anchorPseudonymOf !== undefined ? { anchorPseudonymOf: options.anchorPseudonymOf } : {}),
    ...(options.skillDirs !== undefined ? { skillDirs: options.skillDirs } : {}),
    ...(options.substrate !== undefined ? { substrate: options.substrate } : {}),
    ...(options.directoryGrants !== undefined ? { directoryGrants: options.directoryGrants } : {}),
    ...(options.events !== undefined ? { events: options.events } : {}),
    // The daemon's session-budgets control method tightens a running session's budgets through its gate.
    adjustableBudgets: true,
    ...(options.onBrokerOutcome !== undefined ? { onBrokerOutcome: options.onBrokerOutcome } : {}),
    ...(options.onRelayHeld !== undefined ? { onRelayHeld: options.onRelayHeld } : {}),
  });
}

// Starts the daemon: single-owner bind, reap-before-serve, then dispatch until
// stopped (P6-D1, P6-D4). A rival owner of the state directory refuses with
// LOCK_CONFLICT; a failed reap rejects before any record is deleted and before
// anything is served. The owner holds the lock of the run directory for its whole
// life, taken before any state is read or written, so two starts cannot both probe,
// unlink and listen.
export async function startDaemon(options: StartDaemonOptions): Promise<StartedDaemon> {
  const config = loadRuntimeConfig(options.runtimeInput);
  ensureSocketDir(config.stateDir, options.socketDirDeps);
  const lockPath = acquireSessionLock(dirname(controlSocketPath(config.stateDir)));
  let held = true;
  // Once only: after a release the path may hold the next owner's lock.
  const releaseOwnership = (): RealmError | undefined => {
    if (!held) {
      return undefined;
    }
    held = false;
    const released = releaseSessionLock(lockPath);
    return released.ok ? undefined : released.error;
  };
  try {
    return await startOwnedDaemon(options, releaseOwnership);
  } catch (error: unknown) {
    const failed = releaseOwnership();
    if (failed === undefined) {
      throw error;
    }
    throw makeRealmError(codeOf(error), failed.code);
  }
}

async function startOwnedDaemon(options: StartDaemonOptions, releaseOwnership: () => RealmError | undefined): Promise<StartedDaemon> {
  const timeoutMs = options.timeoutMs ?? SOCKET_TIMEOUT_MS;
  const teardownBoundMs = options.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
  const libpod = libpodOf(options);
  // One supervisor per session: the caller's, or one built over the driver. A session's handle and the doctor probe share
  // its supervisor, so each session's supervision state is one object.
  const agentosFor =
    options.agentosFor ?? (options.agentosDriver !== undefined ? supervisorsOver(options.agentosDriver) : undefined);
  const config = loadRuntimeConfig(options.runtimeInput);
  // The policy is loaded once: every session's handle and the startup maintenance read the same document.
  const policy = options.policy ?? loadPolicyFile(options.policyPath);
  // The ceiling every admitted workspace must lie inside (MULTI-02): the configured workspace root, bound once.
  const ceiling = bindRoot(config.workspaceRoot);
  const clock = options.clock ?? (() => new Date());
  const stateDir = config.stateDir;
  // The reap's container seams come from the libpod client. Without one the reap cannot run, so the start is refused.
  if (libpod === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const store = options.store ?? new SessionStore(stateDir);
  // The Nomad/Kata backend (v19.0, FAB-12..14): when the policy selects it, the guest reap runs at start and the status
  // reply names the active guest allocation id. Absent, today's Podman/OpenShell path is unchanged.
  const nomadBackend =
    runtimeBackendOf(policy) === "nomad-kata"
      ? createNomadKataBackend({ config: { image: config.image, stateDir: config.stateDir }, policy })
      : undefined;
  const probeTimeoutMs = options.probeTimeoutMs ?? SOCKET_TIMEOUT_MS;
  const probe =
    options.probe ??
    (() =>
      probePodman({
        runCommand: options.runCommand ?? defaultRunCommand,
        connectSocket: options.connectSocket ?? defaultConnectSocket,
        env: options.env ?? {},
        timeoutMs: probeTimeoutMs,
      }));
  // The client bound and the reply slack set the lock waits and the post-grant budgets of the locked methods.
  const clientBoundMs = (method: "up" | "down"): number => options.clientBoundMs?.[method] ?? CONTROL_TIMEOUT_MS[method];
  const replyAllowanceMs = options.replyAllowanceMs ?? DAEMON_REPLY_ALLOWANCE_MS;
  const upWaitMs = upLockWaitMs(clientBoundMs("up"), probeTimeoutMs, replyAllowanceMs);
  const downWaitMs = downLockWaitMs(clientBoundMs("down"), replyAllowanceMs);
  // The one admission ledger of the daemon: the count of admitted sessions is the daemon's, never the driver's (C7).
  const maxSessions = options.maxSessions ?? config.maxSessions ?? MAX_CONCURRENT_SESSIONS;
  // Warm sandbox slots (Realm 20, E7) count in the same ledger beside the session records, so warm and bound sandboxes share
  // the one bound; a request at the bound evicts a warm slot before it is refused.
  const ledger = new AdmissionLedger({
    maxSessions,
    recordedIds: () => [...store.list(), ...warm.slotIds()],
    evictWarm: (claimantId) => warm.evictFor(claimantId),
  });
  const registry = new SessionRegistry();
  // The receiving side of the swarm's foreign dispatch, when the operator configured a realm and its key.
  const swarm = swarmReceiverFor(options.env ?? {});
  const announceSwarm = (): void => {
    swarm?.announce().catch(() => {
      options.logger?.warn("swarm.announce_failed");
    });
  };
  announceSwarm();
  const swarmTimer = swarm === undefined ? undefined : setInterval(announceSwarm, SWARM_ANNOUNCE_MS);
  swarmTimer?.unref();
  // The correlation id of the up that last reached the create of each session. Its tool calls and its lifecycle transitions
  // name it; the transitions of a create fire before the create settles, so the id is set before create runs.
  const upIds = new Map<string, string>();
  // The reconcile driver of each session (SPE-51270), keyed as upIds is: built with the session's entry in
  // newEntry, disposed with it in releaseSession.
  const reconcilers = new Map<string, SessionReconciler>();
  // The graph binding of each session: the one of the up that last reached its create, else the one its record holds, so an
  // adopted session keeps it across a daemon restart. Its tool calls stamp every audit line with it, and a session with
  // neither stamps nothing.
  const graphIds = new Map<string, string>();
  // The worktree claim each delta-thread session holds (v19.0, FAB-04): acquired when a shared-mode session registers
  // its thread and released when the session's entry is disposed.
  const threadClaims = new Map<string, WorktreeClaimHandle>();
  // The tenancy of each session, kept as graphIds is (R3): the session-create and destroy audit lines stamp it.
  const tenancies = new Map<string, Tenancy>();
  const buildHandle = options.buildHandle ?? buildDaemonHandle;
  const bindStamps = (sessionId: string, graphId: string | undefined, tenancy: Tenancy | undefined): void => {
    if (graphId === undefined) {
      graphIds.delete(sessionId);
    } else {
      graphIds.set(sessionId, graphId);
    }
    if (tenancy === undefined) {
      tenancies.delete(sessionId);
    } else {
      tenancies.set(sessionId, tenancy);
    }
  };
  // The reader/writer lock of each session, held per control method (method-locks.ts).
  const access = new SessionAccessLocks();
  // The break-glass service (Realm 20, E20): the one writer of the break-glass store, whose live grants widen the egress rules
  // and the workspace roots every session reads and expire on their own timers.
  const breakGlass = startBreakGlass({ stateDir, policy, policyPath: options.policyPath, clock, logger: options.logger ?? nullLogger, seams: options.breakGlassSeams });
  // The directory-grant service (Realm for AI Surfaces): the one writer of the grant store, whose live records the tool
  // router of every session reads on every call and the sandbox create reads at build time.
  const directoryGrants = startDirectoryGrants({ stateDir, policy, policyPath: options.policyPath, clock, logger: options.logger ?? nullLogger, env: options.env, secretRoot: options.secretRoot, sandboxStateRoot: options.sandboxStateRoot, seams: options.directoryGrantsSeams });
  // The options every session's handle is built from. The runtime input and the session id are per session.
  const handleBase = {
    ...options,
    policy,
    breakGlass,
    directoryGrants,
    libpod,
    // The cross-process workspace binding reuses the up lock wait as its wait budget (CBIND, D-53-H3).
    bindingWaitMs: upWaitMs,
    ...(agentosFor === undefined ? {} : { agentosFor }),
  };
  // The doctor report. With a session selected, its AgentOS reading is that session's supervisor; with none, unbound (C4)
  // and marked unselected, so the item warns instead of failing with a driver fix for a driver that is bound.
  const runDoctor = (sessionId: string | null, workspaceRoot?: string): Promise<readonly CheckResult[]> =>
    (options.runChecks ?? runChecks)({
      stateDir,
      policyPath: options.policyPath,
      agentos: async (): Promise<AgentOsReading> =>
        sessionId === null || agentosFor === undefined
          ? { bound: false, selected: sessionId !== null }
          : { bound: true, alive: await agentosFor(sessionId).check() },
      env: options.env ?? {},
      ...options.doctorOptions,
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }), runtimeConfig: config, // Phase 98: workspace-traversable evaluates the selected session's pinned root, else the configured root.
    });

  // Lifecycle and control lines go through the caller's logger: requests.log in production (D-1704).
  const logger = options.logger ?? nullLogger;
  logger.info("daemon.starting");
  // An error outside the catalogue is a fault of this daemon: the reply carries only INTERNAL_ERROR, so the log says where.
  const reportInternal = (method: string, error: unknown): void => {
    if (!(error instanceof RealmError)) {
      logger.error("control.internal_error", { method, code: "INTERNAL_ERROR", frames: stackFramesOf(error) });
    }
  };
  const socketPath = controlSocketPath(stateDir);
  // OQ-P6-03: only a refused connection or a missing path proves that no owner holds the socket, so only those remove it.
  // A dial that times out, or fails any other way (EAGAIN from a full accept backlog, for one), may still have a live owner
  // behind it (owner ruling, runtime-decision item 12): the start refuses and the path stays. isListening in
  // src/runtime/driver/server.ts follows the same rule.
  const socketProbe = await (options.probeSocket ?? probeSocketAlive)(socketPath, timeoutMs);
  if (socketProbe === "alive") {
    throw makeRealmError("LOCK_CONFLICT");
  }
  if (socketProbe === "timeout") {
    throw makeRealmError("LOCK_CONFLICT", "DAEMON_START_TIMEOUT");
  }
  if (socketProbe === "unknown") {
    throw makeRealmError("LOCK_CONFLICT");
  }
  const stale = removeSocketFile(socketPath);
  if (stale !== undefined) {
    throw stale;
  }

  // Set once a stop has begun: by a down that leaves no live session, by a signal, or by a failed server. Admission refuses
  // from then on, and the health loops probe nothing.
  let downRequested = false;
  // The flag changes across awaits, which control-flow narrowing does not track.
  const isDownRequested = (): boolean => downRequested;
  // Set by a down that leaves no live session. The stop runs after that down's reply is written (afterOrdered).
  let stopAfterReply = false;
  // The notice every status, up and down reply carries for the daemon's lifetime once the startup maintenance destroyed a
  // container or a record, or adopted a session (D-1404). It is not consumed on read: Omp attaches with up before it asks for
  // status. Unset until the startup maintenance has run, and unset when nothing was destroyed or adopted.
  let startupNotice: string | undefined;
  const metrics = createMetrics({ now: () => new Date(), monotonicMs: () => performance.now() });
  // The events fabric (E19): the spool under the state directory, counted into the metrics. An emit never fails a call.
  const events = createEventFabric({ stateDir, clock, counters: metrics, logger });
  const warm = createDaemonWarmPool({
    stateDir,
    image: config.image,
    policy,
    maxSessions,
    committed: () => ledger.committedCount(),
    probe: async () => {
      const ready = await probe();
      return ready.ok ? undefined : ready.code;
    },
    now: () => clock().getTime(),
    metrics,
    logger,
  });
  const rollbackContext: RollbackMethodContext = {
    stateDir,
    logger,
    policy,
    pseudonymOf: options.anchorCadence?.pseudonymOf ?? options.anchorPseudonymOf,
    // The lease fence (E5): a rollback replay is a mutating call, checked against the session's lease before anything is replayed.
    fenceGuard: (sessionId, fence, correlationId) => leases.guard({ sessionId, tool: { rollback: {} }, fence, correlationId }),
  };
  // The one writer of the host-boot audit chain and the host.boot log lines (BOOT-06, BOOT-07).
  const hostBoot = createHostBootRecorder({
    logger,
    metrics,
    policy,
    stateDir,
    monotonicMs: () => performance.now(),
    version: packageVersion(),
  });
  // Phase 93 cadence timer: enqueues redacted digest jobs only; publishing stays
  // on each ledger's drain, so a tick never blocks a tool call.
  const stopAnchorCadence =
    options.anchorCadence === undefined
      ? undefined
      : startAnchorCadence({
          intervalMs: options.anchorCadence.intervalMs,
          stateDir,
          pseudonymOf: options.anchorCadence.pseudonymOf ?? options.anchorPseudonymOf ?? (() => undefined),
          metricsOf: () => metrics.snapshot(),
          entriesOf: () => registry.values(),
          ...(options.anchorCadence.sources === undefined ? {} : { sources: options.anchorCadence.sources }),
        });
  const budgetMonitor = startDaemonBudgetMonitor({ options, stateDir, registry, logger, isStopping: () => downRequested });
  const stopAnchorDrain =
    options.anchorPublisher === undefined
      ? undefined
      : startAnchorDrain({
          stateDir,
          publisher: options.anchorPublisher,
          clock,
          isLive: (sessionId) => registry.get(sessionId) !== undefined,
          logger,
          ...(options.anchorDrainIntervalMs === undefined ? {} : { intervalMs: options.anchorDrainIntervalMs }),
        });
  const healthMonitor = startDaemonHealth({ options, policy, config, stateDir, metrics, logger, clock, registry, store, libpod, events, runOpenShell: options.runOpenShell ?? productionOpenShellRunner(options.env ?? {}), isStopping: () => downRequested });
  // The registry the call sites of one session record into: with the monitor on, also that session's SLI events.
  const metricsOf = (sessionId: string): Metrics => healthMonitor?.metricsOf(sessionId) ?? metrics;
  // The capability gate (CAPT-06): built only when the policy mode is enforce. enforce is the default (D34-1), so a policy
  // without capabilityTokens still mints and checks tokens; only mode off leaves no gate, and an incoming token member is ignored then.
  const capabilityGate = createCapabilityGate({ stateDir, policy, now: () => clock().getTime(), logger, phaseTools: (sessionId) => registry.get(sessionId)?.handle.egress?.scope().tools });
  // The loop-crew records (E13): the lease service keeps the lease of a member of an active crew across the member's stop and start.
  const crewStore = new CrewStore(stateDir);
  // The session lease service (E5): the fence on mutating calls, the lease control method and the wedge detector. Its reap is
  // the daemon's own destroy of the session under the session lock, never a second teardown path.
  const leases = createLeaseService({
    stateDir,
    policy: leasePolicyOf(policy),
    retainsLease: (sessionId) => crewStore.activeMembers().has(sessionId),
    clock,
    ...(options.leaseMonotonic === undefined ? {} : { monotonic: options.leaseMonotonic }),
    logger,
    metrics, events,
    sessions: () => registry.values(),
    reap: (sessionId) => withSessionLock(sessionId, async () => { const entry = registry.get(sessionId); if (entry !== undefined) { await destroyEntry(entry, sessionId); } }, downWaitMs),
    isStopping: isDownRequested,
    onWedge: (sessionId) => { healthMonitor?.recordWedge(sessionId); },
  });

  // The lease fence and the capability token on the control methods that mutate a session besides tool calls (FF-L-4, FF-C-3).
  const controlAdmission = createControlAdmission({ stateDir, leases, gate: capabilityGate, bindingReceipt: switchReceiptCheckFor(policy, stateDir, registry) });

  // The reply of status, up and down for a selection: the snapshot, the bound root and the session id the selection names.
  const selectedResult = (snapshot: StateSnapshot, pinned: PinnedRoot, sessionId: string): StatusResult => ({
    ...statusResult(snapshot, policy.mode, startupNotice),
    boundRoot: pinned.realPath,
    sessionId,
    isolation: isolationStatusOf(policy, pinned.realPath),
    ...leases.statusFragment(sessionId),
    ...heldRelayFragment(registry.get(sessionId)?.handle),
    ...egressStatusFragment(registry.get(sessionId)?.handle.egress),
  });
  // The runtime fragment of a status reply (v19.0, FAB-12..14): podman names itself; nomad-kata asks the backend for the
  // active guest allocation id of the session's job, and a backend that cannot answer reports no active allocation.
  const runtimeFragmentFor = async (sessionId: string): Promise<RuntimeStatus> => {
    if (nomadBackend === undefined) {
      return runtimeStatusOf("podman");
    }
    const containerId = store.load(sessionId)?.containerId ?? null;
    if (containerId === null) {
      return runtimeStatusOf("nomad-kata", null);
    }
    try {
      return await nomadBackend.status(containerId);
    } catch {
      return runtimeStatusOf("nomad-kata", null);
    }
  };
  // The per-project quota line of a status, up or down reply (Phase 62). Every method
  // reports it the same way for the same session state: best-effort, an unreadable
  // inventory omits the line and never fails the reply, on every surface alike.
  const withUsage = async (base: StatusResult, sessionId: string): Promise<StatusResult> => {
    const usage = await sessionQuotaUsage(stateDir, config, sessionId, Date.now());
    const withQuota = usage === undefined ? base : { ...base, usage };
    const withRuntime: StatusResult = { ...withQuota, runtime: await runtimeFragmentFor(sessionId) };
    return healthMonitor === undefined ? withRuntime : { ...withRuntime, ...healthMonitor.summaryOf(sessionId) };
  };
  // Adopted sessions not yet hydrated: a request for one is refused at once with REALM_NOT_ACTIVE (retryable).
  const pendingHydration = new Set<string>();
  const resolveTarget = (selection: ControlSelection): ResolvedSelection => {
    if (pendingHydration.has(selection.sessionId)) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    return resolveSelection({ selection, policy: breakGlass.widenPolicy(selection.sessionId, policy), ceiling, registry });
  };

  // The adoption verdict's inputs: the startup reap judges each record by it, and the confinement proof judges the live container.
  const adoptionDeps: AdoptionVerdictDeps = {
    libpod,
    stateDir,
    workspaceRoot: ceiling.realPath,
    logger,
    image: config.image,
    secretRoot: options.secretRoot,
    sandboxStateRoot: options.sandboxStateRoot,
    ...(options.allowRootfulPodman !== undefined ? { allowRootfulPodman: options.allowRootfulPodman } : {}),
    readOciConfig: options.readOciConfig ?? readHostOciConfig,
    readProcStatus: options.readProcStatus ?? readHostProcStatus,
    resolve: resolveTarget,
    env: options.env,
  };
  const proofDeps: ConfinementProofDeps = {
    policy,
    policyPath: options.policyPath,
    image: config.image,
    clock,
    breakGlass,
    sandbox: sandboxEvidenceOver({ store, libpod, verdict: adoptionVerdictOver(adoptionDeps) }),
  };

  const crews = createDaemonCrews({ stateDir, policy, clock, ...(options.leaseMonotonic === undefined ? {} : { leaseMonotonic: options.leaseMonotonic }), logger, events, quota: resolveQuotaLimits(config), registry, access, ledger, store: crewStore, resolveTarget });
  // Tells the data plane who formed a crew: the recorder is the only one that may revoke a member's path claim
  // (CF-REALM-07). A substrate that cannot be told leaves revocation to an operator.
  const crewLedger = options.substrate?.dataplane === true ? createDataplaneClient(options.substrate) : undefined;
  const announceCrew = async (crewId: string, sessionId: string): Promise<void> => {
    try {
      await crewLedger?.emit(sessionId, "note", "crew formed", { action: "realm.crew.formed", crewId });
    } catch {
      logger.warn("crew.formed_unreported", { crewId });
    }
  };
  // The reconcile backoffs in progress. A stop ends them all, so no flight outlives the daemon asleep.
  const backoffs = new Set<() => void>();
  const backoff = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        backoffs.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref();
      backoffs.add(wake);
    });

  // Builds the entry of a new session: its pin, its handle, its workspace entry and its health loop. The pin is written
  // first: up binds the current directory identity at the path into the pin before the handle exists. Nothing is created
  // yet, so a failure here leaves no container.
  // A clean room is ephemeral: nothing restarts, replaces or re-creates it.
  const newEntry = (sessionId: string, pinned: PinnedRoot, handlePolicy: Policy = policy, ephemeral = false): SessionEntry => {
    const recorded = store.load(sessionId);
    bindStamps(sessionId, recorded?.graphId, recorded?.tenancy);
    writeWorkspacePin(stateDir, pinned, sessionId);
    const handle = buildHandle({
      ...handleBase,
      events,
      policy: handlePolicy,
      sessionId,
      runtimeInput: runtimeInputAt(options.runtimeInput, pinned.realPath),
      onBrokerOutcome: (ok) => { healthMonitor?.recordBroker(sessionId, ok); },
      onRelayHeld: (restarts) => { logger.warn("git_relay.held", { sessionId, restarts }); },
    });
    writeWorkspaceEntry(stateDir, pinned, sessionId);
    const health = new SessionHealth({
      sessionId,
      handle,
      metrics: metricsOf(sessionId),
      logger,
      isStopping: () => downRequested,
      onProbeFailure: options.onHealthProbeFailure,
      onProbe: (ok) => {
        healthMonitor?.recordProbe(sessionId, ok);
      },
      // The revive audit seam (liveness contract, n2-1): revive.begin / revive.end land in the
      // session's audit file, as the refresh pair does through the controller.
      appendAudit: (entry) => {
        appendAudit(stateDir, entry);
      },
      reattach:
        options.healthReattach === undefined || ephemeral
          ? undefined
          : {
              ...options.healthReattach,
              sleep: (ms: number) =>
                new Promise<void>((resolve) => {
                  setTimeout(resolve, ms);
                }),
              // The recorded container is hydrated. A failed hydration removes it, so the next attempt creates one.
              restart: () => {
                const containerId = store.load(sessionId)?.containerId;
                return containerId === undefined || containerId === null ? handle.controller.start() : handle.controller.hydrate(containerId);
              },
            },
      // The session-refresh dispatch (session-refresh contract): the knob travels from the loaded policy, and the
      // dispatch swaps the container through the session's own controller. SessionHealth gates the entire dispatch on
      // sessionRefresh === "on"; off or absent keeps the existing reattach path only.
      refresh: ephemeral
        ? undefined
        : {
            sessionRefresh: policy.sessionRefresh,
            refresh: (input: ClassifyProbeFailureInput) => handle.controller.refresh(input),
          },
      upIdOf: (sessionId) => upIds.get(sessionId),
    });
    // The session's reconcile driver (SPE-51270): subscribed to the controller's event bus for the session's
    // life, it drives controller.create when the session lands in error with a containerless record, and it
    // serves the startup seed below. The audit seam is the same one health writes its revive pair through.
    if (!ephemeral) {
      reconcilers.set(
        sessionId,
        new SessionReconciler({
          sessionId,
          handle,
          metrics: metricsOf(sessionId),
          logger,
          events,
          isStopping: () => downRequested,
          operationInFlight: isSessionLockHeld,
          loadRecord: () => store.load(sessionId),
          appendAudit: (entry) => {
            appendAudit(stateDir, entry);
          },
          policy: options.reconcile === undefined ? undefined : { delaysMs: options.reconcile.delaysMs, sleep: backoff },
        }),
      );
    }
    return { sessionId, pinned, handle, health };
  };

  const finishUp = (
    correlationId: string,
    startedAt: number,
    state: string | undefined,
    code: ErrorCode | undefined,
    binder?: { readonly sessionId: string; readonly pid: number; readonly bootId: string },
    causeCode?: ErrorCode,
  ): void => {
    const durationMs = Math.round(performance.now() - startedAt);
    metrics.recordAttach(durationMs);
    logger.info("up.end", {
      correlationId,
      upId: correlationId,
      durationMs,
      ...(state === undefined ? {} : { state }),
      ...(code === undefined ? {} : { code }),
      ...(causeCode === undefined ? {} : { causeCode }),
      // Binding identity (CBIND, S6): additive and optional. A line written before this change still parses.
      ...(binder === undefined ? {} : { binderSessionId: binder.sessionId, binderPid: binder.pid, binderBootId: binder.bootId }),
    });
  };

  // The admission of one up, run under the lock of its session id. Its steps are numbered as the plan states them: the
  // stop check (1), the selection (2), the collision check (3), the post-grant check of a waiter, the reservation (4), the probe
  // (5), the stop check after the probe (5a), and the create on the entry (6). A refusal before (4) takes no slot.
  const admitUp = async (
    realPath: string,
    sessionId: string,
    correlationId: string,
    waiter: boolean,
    dispatchedAt: number,
    graphId?: string,
    tenancy?: Tenancy,
  ): Promise<StatusResult> => {
    if (downRequested) {
      throw makeRealmError("REALM_STOPPING");
    }
    const resolved = resolveTarget({ workspaceRoot: realPath, sessionId });
    const { pinned, entry } = resolved;
    if (entry === null) {
      const recorded = store.load(sessionId);
      const registered = readWorkspaceEntry(stateDir, sessionId);
      if (
        (recorded !== null && recorded.workspaceRoot !== pinned.realPath) ||
        (registered !== null && registered.workspaceRoot !== pinned.realPath)
      ) {
        throw makeRealmError("SANDBOX_NAME_IN_USE");
      }
    }
    // A waiter that finds its budget spent by the wait is refused before any reservation. A live session is not refused here:
    // it is admitted through the path below, where its id is already committed and create returns its snapshot.
    if (waiter) {
      const live = entry !== null && isLiveState(entry.handle.controller.snapshot().state);
      const remaining = clientBoundMs("up") - (performance.now() - dispatchedAt) - replyAllowanceMs;
      if (!live && remaining < 2 * probeTimeoutMs + policy.startupBudgetMs) {
        throw makeRealmError("STARTUP_BUDGET_EXCEEDED");
      }
    }
    // A bind claims no warm slot (E7): the reservation below takes its own capacity unit (at the bound, the ledger's
    // warm.evict frees one first), and the probe runs on every bind (FF-K-5), so consuming a slot would only shrink the pool.
    const fresh = reserveAdmission(ledger, sessionId);
    // A reservation this request created is released when no container can exist for the id.
    const releaseFresh = (): void => {
      if (fresh) {
        ledger.release(sessionId);
      }
    };
    try {
      const probeResult = await probe();
      if (!probeResult.ok) {
        throw makeRealmError(probeResult.code);
      }
      if (isDownRequested()) {
        throw makeRealmError("REALM_STOPPING");
      }
    } catch (error: unknown) {
      releaseFresh();
      throw error;
    }
    // A shared-mode session bound to a graph is a delta thread (v19.0, FAB-04): register its worktree thread and take
    // the worktree claim lock, so a taken-over claim is detected on every write and attributed to the thread.
    if ((policy.threads?.mode ?? "exclusive") === "shared") {
      const threadGraph = graphId ?? store.load(sessionId)?.graphId;
      if (threadGraph !== undefined) {
        const thread = registerThread(stateDir, pinned.realPath, threadGraph, "realm");
        if (!threadClaims.has(thread.threadId)) {
          threadClaims.set(thread.threadId, await acquireWorktreeClaim(stateDir, thread.threadId));
        }
      }
    }
    let current = entry;
    if (current === null) {
      try {
        current = newEntry(sessionId, pinned);
      } catch (error: unknown) {
        releaseFresh();
        throw error;
      }
      registry.set(sessionId, current);
      leases.sessionEnded(sessionId);
    }
    const wasLive = isLiveState(current.handle.controller.snapshot().state);
    let snapshot: StateSnapshot;
    upIds.set(sessionId, correlationId);
    try {
      const recorded = store.load(sessionId);
      bindStamps(sessionId, graphId ?? recorded?.graphId, tenancy ?? recorded?.tenancy);
      const createOpts = {
        ...(graphId === undefined ? {} : { graphId }),
        ...(tenancy === undefined ? {} : { tenancy }),
      };
      snapshot = await current.handle.controller.create(pinned.realPath, graphId === undefined && tenancy === undefined ? undefined : createOpts);
    } catch (error: unknown) {
      settleFailed(sessionId, current, fresh);
      throw error;
    }
    // An error snapshot other than a teardown's keeps its slot as the create settles it (the enterError rule of the controller).
    // The cross-process binding is released before the entry is removed (CBIND, S4 ordering).
    if (snapshot.state === "error" && snapshot.reason !== "REALM_STOPPING") {
      current.handle.controller.releaseBinding();
      settleFailed(sessionId, current, fresh);
    }
    if (!wasLive && snapshot.state !== "error") {
      options.onAuditHead?.(sessionId);
    }
    return withUsage(selectedResult(snapshot, pinned, sessionId), sessionId);
  };

  // Ends what the daemon runs for a session whose entry is gone: its health loop, its reconciler, its stamps and its handle.
  const disposeEntry = (sessionId: string, entry: SessionEntry): void => {
    entry.health.dispose();
    reconcilers.get(sessionId)?.dispose();
    reconcilers.delete(sessionId);
    upIds.delete(sessionId);
    graphIds.delete(sessionId);
    tenancies.delete(sessionId);
    // A delta thread's claim and state end with its session (v19.0, FAB-04/FAB-05): the claim is released and the
    // thread moves to released, which appends its state notice to the continuum ledger.
    const thread = threadForSession(stateDir, sessionId);
    if (thread !== null) {
      threadClaims.get(thread.threadId)?.release();
      threadClaims.delete(thread.threadId);
      try {
        setThreadState(stateDir, thread.threadId, "released");
      } catch (error: unknown) {
        logger.warn("thread.release_failed", { code: codeOf(error) });
      }
    }
    entry.handle.release();
  };

  const settleFailed = (sessionId: string, entry: SessionEntry, fresh: boolean): void => {
    if (settleFailedCreate(ledger, registry, stateDir, sessionId, entry.handle, fresh)) {
      disposeEntry(sessionId, entry);
    }
  };

  // Ends the session-lifetime directory grants of a session taken down. A failure is logged and does not undo the down: the
  // grant stays bounded by its expiresAt.
  const retireGrants = (sessionId: string): void => {
    try {
      directoryGrants.retireSessionGrants(sessionId);
    } catch (error: unknown) {
      logger.warn("directory-grants.retire_failed", { sessionId, code: codeOf(error) });
    }
  };

  // The bookkeeping that follows a proven destroy: the session's workspace entry, admission slot, registry entry, verified
  // session and audit head, and the disposal of its entry. A down and a clean room's teardown (E14) both end a session this way.
  const discardSession = (sessionId: string, entry: SessionEntry): void => {
    // The pin is not removed here: it survives down by design, and the next up verifies it again.
    removeWorkspaceEntry(stateDir, sessionId);
    ledger.release(sessionId);
    registry.delete(sessionId);
    const sessionTenancy = tenancies.get(sessionId);
    leases.sessionEnded(sessionId);
    // The verified session ends with the session (n2-2): its records are dropped and its session_end line lands
    // in the same audit file, before the destroy line below.
    capabilityGate?.close(sessionId);
    retireGrants(sessionId);
    // The destroy of the session is one line in its own audit file, written before the head of that file is read.
    appendAudit(stateDir, { sessionId, tool: "session.destroy", outcome: "ok", ...(sessionTenancy === undefined ? {} : { tenancy: sessionTenancy }) });
    // After the audit lines, so the handle's ledger has derived from all of them before it ends.
    disposeEntry(sessionId, entry);
    options.onAuditHead?.(sessionId);
  };

  // Clean-room verification sandboxes (E14): a room is admitted, run and torn down as a session, under its own narrowed policy.
  const cleanRoomDeps: Omit<CleanRoomHostDeps, "workspace" | "workspaceSessionId"> = {
    stateDir,
    policy,
    ceiling,
    archive: (ref, workspaceDir) => runHostGitArchive(ref, workspaceDir, options.env ?? {}, stateDir),
    resolve: (ref, workspaceDir) => runHostGitResolve(ref, workspaceDir, options.env ?? {}, stateDir),
    clock,
    monotonicMs: () => performance.now(),
    logger, events,
    seams: cleanRoomSeamsOver({
      stateDir,
      ledger,
      registry,
      probe,
      newEntry: (sessionId, pinned, roomPolicy) => newEntry(sessionId, pinned, roomPolicy, true),
      discardSession,
    }),
  };
  // The call is exec-equivalent: token-gated as exec, and limited per caller (FF-K-3).
  const cleanRoomGuard = createCleanRoomGuard(capabilityGate);

  // The end of one session's entry: its container is destroyed, then its record, registry entry, admission slot and lease are
  // removed. A failed destroy keeps all of them and holds the slot as unproven. A down and a wedge reap both end a session here.
  const destroyEntry = async (entry: SessionEntry, sessionId: string): Promise<void> => {
    try {
      await entry.handle.controller.destroy();
    } catch (error: unknown) {
      ledger.markUnproven(sessionId);
      throw error;
    }
    await closeDataplane(entry.handle);
    discardSession(sessionId, entry);
  };

  // A reset stops its session with its own `down` and then needs this daemon for the next step or for its rollback, so an
  // unfinished journal keeps the daemon up. Journals that cannot be read do not: the daemon stops as with none.
  const resetUnfinished = (): boolean => {
    try {
      return listResetJournals(stateDir).some(({ state }) => state === "running" || state === "rollback-failed");
    } catch (error: unknown) {
      logger.warn("reset.journal_unreadable", { code: codeOf(error) });
      return false;
    }
  };

  // The release of a session, run under the lock of its id. A down of an id with no entry replies the unbound snapshot and
  // destroys nothing. A down of an entry ends it (destroyEntry). After a successful destroy, or for a down that names no live
  // session, the daemon stops once its reply is written when no session is live, no admission is in flight and no reset is
  // unfinished.
  const releaseSession = async (selection: ControlSelection, waiter: boolean, dispatchedAt: number): Promise<StatusResult> => {
    const resolved = resolveTarget(selection);
    const { entry, pinned, sessionId } = resolved;
    if (entry !== null) {
      if (waiter) {
        const remaining = clientBoundMs("down") - (performance.now() - dispatchedAt) - replyAllowanceMs;
        if (remaining < teardownBoundMs + replyAllowanceMs) {
          throw makeRealmError("TOOL_TIMEOUT");
        }
      }
      await destroyEntry(entry, sessionId);
    } else {
      retireGrants(sessionId);
    }
    if (!downRequested && registry.size === 0 && ledger.reservedCount() === 0 && !resetUnfinished()) {
      // Set under the lock, so an up queued behind this down is refused with REALM_STOPPING when it is granted.
      downRequested = true;
      stopAfterReply = true;
    }
    return withUsage(selectedResult(unboundSnapshot(clock), pinned, sessionId), sessionId);
  };

  // The substrate data plane's own work (opt-in): its periodic pass, and the fork and export ops. A fork's sandbox is
  // admitted and destroyed exactly as an up and a down of its workspace are.
  const dataplaneOps = startDaemonDataplane({
    substrate: options.substrate,
    stateDir,
    credentialAllow: policy.credentialAllow,
    logger,
    now: clock,
    sessions: () => registry.values(),
    host: {
      entry: (sessionId) => registry.get(sessionId),
      up: async (workspaceRoot) => {
        const realPath = bindRoot(workspaceRoot).realPath;
        const sessionId = sessionIdOfWorkspace(realPath);
        const result = await withSessionLock(sessionId, () => admitUp(realPath, sessionId, newCorrelationId(), false, performance.now()), upWaitMs);
        if (result.snapshot.state !== "active") {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
      },
      down: (sessionId) =>
        withSessionLock(
          sessionId,
          async () => {
            const entry = registry.get(sessionId);
            if (entry !== undefined) {
              await destroyEntry(entry, sessionId);
            }
          },
          downWaitMs,
        ),
    },
  });

  // The one stop path: a signal, a failed listening server, or the stop a down arms once no session remains. Every admitted
  // session is stopped (controller.stop keeps its record, so the next start's reap clears it), its health loop is disposed,
  // the server closes and the socket file is removed. Nothing is written to a socket. Resolves with the teardown's failure
  // code when a session did not stop, and never rejects. A failed server passes its code as the reason, so done rejects with
  // that code instead of resolving.
  const closeEverything = async (reason: ErrorCode | undefined): Promise<ErrorCode | undefined> => {
    logger.info("daemon.stopping");
    stopAnchorCadence?.();
    leases.stop();
    healthMonitor?.stop();
    budgetMonitor?.stop();
    stopAnchorDrain?.();
    warm.pool.stop();
    breakGlass.dispose();
    directoryGrants.dispose();
    if (swarmTimer !== undefined) {
      clearInterval(swarmTimer);
    }
    downRequested = true;
    for (const wake of backoffs) {
      wake();
    }
    await Promise.all([control.drain(), dataplaneOps?.stop()]);
    const { failure, causeCode, failedTeardowns } = await stopSessions(registry.values(), teardownBoundMs);
    // The startup report of a start still settling its reconcile seeds is written before the logs close.
    const reportDeadline = Date.now() + timeoutMs;
    while (maintaining && Date.now() < reportDeadline) {
      await sleep(5);
    }
    for (const entry of registry.values()) {
      entry.handle.release();
    }
    // Written after the teardown attempt, whether it finished or was refused, and before the socket is removed.
    logger.info("daemon.stopped", { ...(failure === undefined ? {} : { code: failure }), ...(causeCode === undefined ? {} : { causeCode }), failedTeardowns });
    server.close();
    events.close();
    // A socket file that cannot be removed is the stop's refusal, never a silent loss. The daemon stops either way.
    // The ownership lock is released whether or not the socket file could be removed.
    const unremoved = removeSocketFile(socketPath);
    const unreleased = releaseOwnership();
    const removal = unremoved ?? unreleased;
    if (reason !== undefined) {
      rejectDone(makeRealmError(reason, removal?.code));
    } else if (removal !== undefined) {
      // The socket file that cannot be removed is the daemon's failure: done rejects with its code.
      rejectDone(removal);
    } else {
      resolveDone();
    }
    return failure;
  };

  // Whether the startup maintenance is still running.
  let maintaining = false;
  let stopping: Promise<ErrorCode | undefined> | undefined;
  const stopDaemon = (reason?: ErrorCode): Promise<ErrorCode | undefined> => {
    if (stopping === undefined) {
      stopping = closeEverything(reason);
    }
    return stopping;
  };

  const dispatch = async (
    method: ControlMethod,
    id: ControlId,
    selection: ControlSelection | null,
    params: unknown,
    callerCorrelationId?: string,
    graphId?: string,
    tenancy?: Tenancy,
    rollback?: { readonly toSeq: number; readonly planDigest?: string; readonly fence?: number },
  ): Promise<ControlReply> => {
    switch (method) {
      case "status": {
        const startedAt = performance.now();
        const resolved = resolveTarget(requireSelection(selection));
        const snapshot = resolved.entry === null ? unboundSnapshot(clock) : resolved.entry.handle.controller.snapshot();
        const base = selectedResult(snapshot, resolved.pinned, resolved.sessionId);
        const result = await withUsage(base, resolved.sessionId);
        // Per-session status latency (SPE-51270): a session whose status reply reaches the
        // client's bound is a named row in the metrics snapshot, not a silent wedge.
        metricsOf(resolved.sessionId).recordStatusLatency(resolved.sessionId, performance.now() - startedAt);
        return { id, result };
      }
      case "up": {
        const realPath = bindRoot(workspaceRootOf(params)).realPath;
        const sessionId = sessionIdOfWorkspace(realPath);
        const correlationId = newCorrelationId();
        const startedAt = performance.now();
        const wasActive = registry.get(sessionId)?.handle.controller.snapshot().state === "active";
        // A request that finds the lock held is a waiter: only a waiter applies the post-grant checks.
        const waiter = isSessionLockHeld(sessionId);
        logger.info("up.begin", { correlationId, upId: correlationId, sessionId });
        let result: StatusResult;
        try {
          result = await withSessionLock(
            sessionId,
            () => admitUp(realPath, sessionId, correlationId, waiter, startedAt, graphId, tenancy),
            upWaitMs,
          );
        } catch (error: unknown) {
          finishUp(correlationId, startedAt, undefined, codeOf(error), undefined, catalogueCauseOf(error));
          throw error;
        }
        const code = result.snapshot.state === "error" ? catalogueCode(result.snapshot.reason) : undefined;
        finishUp(correlationId, startedAt, result.snapshot.state, code, registry.get(sessionId)?.handle.controller.bindingIdentity() ?? undefined);
        if (!wasActive && result.snapshot.state === "active") { healthMonitor?.recordStart(sessionId, performance.now() - startedAt); void healthMonitor?.observeNow(sessionId); }
        return { id, result };
      }
      case "tool": {
        const frame = isRecord(params) ? params : {};
        const tool: unknown = frame["tool"];
        // Without a gate a malformed call is refused before the target is resolved, as it always was. With a gate the
        // check runs first, so a caller that holds no valid token learns nothing about the schema (CAPT-06).
        if (capabilityGate === undefined && !isRecord(tool)) {
          return { id, error: { code: "SCHEMA_INVALID" } };
        }
        const resolved = resolveTarget(requireSelection(selection));
        if (resolved.entry === null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        const { sessionId } = resolved;
        // Token AND policy: the token is verified before the correlation id is minted and before any dispatcher stage.
        const verdict = capabilityGate?.check({ tool, token: frame["token"], sessionId });
        const sessionTenancy = tenancies.get(sessionId);
        const scope = { sessionId, upId: upIds.get(sessionId), graphId: graphIds.get(sessionId), tenancyKind: sessionTenancy?.kind };
        if (verdict?.ok === false) {
          // The denial still joins on one id: the caller's valid id verbatim, else one mint for this request.
          const denialId = callerCorrelationId ?? newCorrelationId();
          metrics.recordTool(verdict.tool, "refused", 0, "POLICY_DENIED");
          logToolResult(logger, scope, { correlationId: denialId, tool: verdict.tool, outcome: "refused", code: "POLICY_DENIED", durationMs: 0 });
          return { id, error: { code: "POLICY_DENIED", ...(verdict.causeCode === undefined ? {} : { causeCode: verdict.causeCode }) } };
        }
        if (!isRecord(tool)) {
          return { id, error: { code: "SCHEMA_INVALID" } };
        }
        // The caller's valid id flows verbatim; absent or malformed mints once here, then joins the
        // dispatcher audit lines with the tool.result line below. An absent upId stays absent.
        const correlationId = callerCorrelationId ?? newCorrelationId();
        const startedAt = performance.now();
        let lease: CallLease | undefined;
        try {
          // The fence (E5): a mutating call runs only under the session's current lease token, or on a session with no lease.
          lease = leases.guard({ sessionId, tool, fence: typeof frame["fence"] === "number" ? frame["fence"] : undefined, correlationId, ...(verdict?.ok === true ? { principal: verdict.principal } : {}) });
        } catch (error: unknown) {
          const attempted = Object.keys(tool)[0] ?? "unknown";
          metrics.recordTool(attempted, "refused", 0, codeOf(error));
          logToolResult(logger, scope, { correlationId, tool: attempted, outcome: "refused", code: codeOf(error), durationMs: 0 });
          return refusalReply(id, error);
        }
        try {
          const outcome = await resolved.entry.handle.dispatcher.call(tool, {
            correlationId,
            ...(scope.upId === undefined ? {} : { upId: scope.upId }),
            ...(scope.graphId === undefined ? {} : { graphId: scope.graphId }),
            ...(sessionTenancy === undefined ? {} : { tenancy: sessionTenancy }),
            ...(verdict?.ok === true ? { principal: verdict.principal } : {}),
            ...(lease === undefined ? {} : { lease }),
          });
          const elapsed = Math.round(performance.now() - startedAt);
          const toolName = outcome.tool ?? "unknown";
          if (outcome.outcome === "refused") {
            const refusedCause = outcome.causeCode === undefined ? undefined : catalogueCode(outcome.causeCode);
            metricsOf(sessionId).recordTool(toolName, "refused", elapsed, outcome.code);
            logToolResult(logger, scope, { correlationId, tool: toolName, outcome: "refused", code: outcome.code, ...(refusedCause === undefined ? {} : { causeCode: refusedCause }), durationMs: elapsed });
            return {
              id,
              error:
                outcome.causeCode === undefined
                  ? { code: outcome.code }
                  : { code: outcome.code, causeCode: outcome.causeCode },
            };
          }
          metricsOf(sessionId).recordTool(toolName, "done", elapsed);
          logToolResult(logger, scope, { correlationId, tool: toolName, outcome: "done", durationMs: elapsed });
          return { id, result: wireOutcome(outcome) };
        } catch (error: unknown) {
          reportInternal("tool", error);
          const elapsed = Math.round(performance.now() - startedAt);
          const errorCause = catalogueCauseOf(error);
          metricsOf(sessionId).recordTool("unknown", "failed", elapsed, codeOf(error));
          logToolResult(logger, scope, { correlationId, tool: "unknown", outcome: "error", code: codeOf(error), ...(errorCause === undefined ? {} : { causeCode: errorCause }), durationMs: elapsed });
          return refusalReply(id, error);
        }
      }
      case "lease": {
        const resolved = resolveTarget(requireSelection(selection));
        return { id, result: leases.control({ sessionId: resolved.sessionId, live: resolved.entry !== null, params }) };
      }
      case "rollback-plan":
        return rollbackPlanReply(rollbackContext, id, resolveTarget(requireSelection(selection)), rollback);
      case "rollback-execute":
        return rollbackExecuteReply(rollbackContext, id, resolveTarget(requireSelection(selection)), rollback);
      case "verify-clean": {
        const bound = resolveTarget(requireSelection(selection));
        // The fence first (a stale driver is refused before anything else), then the clean room's own capability gate and
        // per-caller concurrency limit.
        controlAdmission.admit({ method: "verify-clean", sessionId: bound.sessionId, params });
        return {
          id,
          result: await cleanRoomGuard.run(bound.sessionId, params, () => runVerifyClean({ ...cleanRoomDeps, workspace: bound.pinned, workspaceSessionId: bound.sessionId }, params)),
        };
      }
      case "crew": {
        const result = await runCrewRequest(crews, params);
        if (result.op === "create") {
          await announceCrew(result.crew.crewId, result.crew.holder.sessionId);
        } else if (result.op === "handoff" && crewLedger !== undefined) {
          try {
            await releaseCrewClaims(crewLedger, result.receipt.crewId, result.receipt.fromSessionId);
          } catch {
            // The claims still lapse on their own deadlines.
            logger.warn("crew.claims_unreleased", { crewId: result.receipt.crewId });
          }
        }
        return { id, result };
      }
      case "snapshot-boundary": {
        const target = resolveTarget(requireSelection(selection));
        controlAdmission.admit({ method: "snapshot-boundary", sessionId: target.sessionId, params });
        return {
          id,
          result: await runSnapshotBoundary(
            { stateDir, quota: config, logger, policyBudgets: policy.budgets, events },
            target,
            parseControlSelection(method, params).boundary,
          ),
        };
      }
      case "capability-attach": {
        const resolved = resolveTarget(requireSelection(selection));
        if (resolved.entry === null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        if (capabilityGate === undefined) {
          return { id, result: { mode: "off" } };
        }
        const { host, client } = isRecord(params) ? params : {};
        const siws = siwsStepOf(params);
        try {
          const attached = capabilityGate.attach({
            sessionId: resolved.sessionId,
            host: typeof host === "string" ? host : "", ...(typeof client === "string" ? { client } : {}),
            ...(siws === undefined ? {} : { siws }),
          });
          return { id, result: { mode: "enforce", ...attached } };
        } catch (error: unknown) {
          return refusalReply(id, error);
        }
      }
      case "desktop-attach": {
        const entry = resolveTarget(requireSelection(selection)).entry;
        if (entry === null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        return desktopAttachReply({ id, entry, gate: capabilityGate, params, callerCorrelationId, logger });
      }
      case "broker": {
        const entry = resolveTarget(requireSelection(selection)).entry;
        if (entry === null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        return { id, result: entry.handle.broker?.describe() ?? EMPTY_BROKER_STATUS };
      }
      case "down": {
        const target = requireSelection(selection);
        // A request that finds the lock held is a waiter: only a waiter applies the post-grant checks.
        const waiter = isSessionLockHeld(target.sessionId) || access.isHeld(target.sessionId);
        const dispatchedAt = performance.now();
        // The session's calls in flight finish first, and those that arrive meanwhile wait for the down.
        const result = await access.run(target.sessionId, "exclusive", downWaitMs, () =>
          withSessionLock(target.sessionId, () => releaseSession(target, waiter, dispatchedAt), downWaitMs),
        );
        return { id, result };
      }
      case "metrics": {
        resolveTarget(requireSelection(selection));
        metrics.setLogLinesDropped(logger.droppedLines());
        metrics.setLogLinesFallback(options.logLinesFallback?.() ?? 0);
        return { id, result: metrics.snapshot() };
      }
      case "host-boot":
        return { id, result: hostBoot.record(params) };
      case "break-glass":
        return runBreakGlass(id, breakGlass, breakGlassSessionOf(requireSelection(selection)), params);
      case "break-glass-approve":
        return runBreakGlassApprove(id, breakGlass, breakGlassSessionOf(requireSelection(selection)), params);
      case "directory-grants":
        return runDirectoryGrants(id, directoryGrants, directoryGrantsSessionOf(requireSelection(selection)).sessionId, params);
      case "directory-grants-admin":
        return runDirectoryGrantsAdmin(id, directoryGrants, directoryGrantsSessionOf(requireSelection(selection)), params);
      case "confinement-proof":
        return runConfinementProof(id, proofDeps, resolveTarget(requireSelection(selection)));
      case "session-budgets": {
        const resolved = resolveTarget(requireSelection(selection));
        return runSessionBudgets(id, { stateDir }, resolved.sessionId, resolved.entry?.handle, params);
      }
      case "dataplane": {
        const resolved = resolveTarget(requireSelection(selection));
        const entry = resolved.entry;
        if (entry === null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        // Listing changes nothing, so it needs no fence; every other op does.
        const op = isRecord(params) ? params["op"] : undefined;
        if (op !== "exec-list" && op !== "service-list") {
          controlAdmission.admit({ method: "dataplane", sessionId: resolved.sessionId, params });
        }
        return runDataplaneControl(
          id,
          {
            sessionId: resolved.sessionId,
            workspaceRoot: entry.pinned.realPath,
            handle: entry.handle,
            swarm,
            ...(dataplaneOps === undefined ? {} : { daemonOps: (frame: unknown) => dataplaneOps.control(entry, frame) }),
          },
          params,
        );
      }
      case "egress-phase": {
        const resolved = resolveTarget(requireSelection(selection));
        if (resolved.entry === null) { throw makeRealmError("REALM_NOT_ACTIVE"); }
        controlAdmission.admit({ method: "egress-phase", sessionId: resolved.sessionId, params });
        return runEgressPhase(id, resolved.entry.handle, params);
      }
      case "doctor": {
        try {
          const resolved = selection === null ? null : resolveTarget(selection);
          const results = await runDoctor(resolved?.entry?.sessionId ?? null, resolved?.pinned.realPath);
          return { id, result: results };
        } catch (error: unknown) {
          return refusalReply(id, error);
        }
      }
    }
  };

  // Runs one decoded request. The selection is validated first (parseControlSelection), and any refusal, from the validator or
  // from the dispatch, becomes the reply under the request's id.
  const dispatchRequest = async (method: ControlMethod, id: ControlId, params: unknown): Promise<ControlReply> => {
    try {
      const parsed = parseControlSelection(method, params);
      const run = (): Promise<ControlReply> =>
        dispatch(method, id, parsed.selection, params, parsed.correlationId, parsed.graphId, parsed.tenancy, parsed.rollback);
      const lock = METHOD_RULES[method].session;
      // down takes its own lock, so that the wait counts against its client bound.
      if (lock === "none" || method === "down" || parsed.selection === null) {
        return await run();
      }
      const waitMs = lockWaitMs(method, CONTROL_TIMEOUT_MS[method], replyAllowanceMs);
      return await access.run(parsed.selection.sessionId, lock, waitMs, run);
    } catch (error: unknown) {
      reportInternal(method, error);
      return refusalReply(id, error);
    }
  };

  const handleRequest = async (request: KnownControlRequest): Promise<ControlReply> => {
    // A control line names only the method. Params, ids and payloads are never logged (requests.log, D-1704).
    logger.debug("control.request", { method: request.method });
    const reply = await dispatchRequest(request.method, request.id, request.params);
    const refused = reply.error;
    metrics.recordControl(request.method, refused !== undefined);
    if (refused !== undefined) {
      // The cause is a catalogue code the reply already carries to the client (refusalReply), never caller text,
      // so a POLICY_DENIED names its class (PATH_ESCAPE, SANDBOX_NAME_IN_USE) in the log as it does on the wire.
      logger.warn("control.refused", {
        method: request.method,
        code: refused.code,
        ...(refused.causeCode === undefined ? {} : { cause: refused.causeCode }),
      });
    }
    return reply;
  };

  let resolveDone!: () => void;
  let rejectDone!: (cause: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // A stop that rejects here is reported to whoever awaits done. A stop that nobody awaits yet is not an unhandled rejection.
  done.catch(() => undefined);
  const control = createControlServer({
    timeoutMs,
    logger,
    handle: handleRequest,
    afterOrdered: () => {
      if (!stopAfterReply) {
        return false;
      }
      stopAfterReply = false;
      void stopDaemon();
      return true;
    },
  });
  const { server } = control;

  const abortStart = (cause: unknown): never => {
    control.fail(cause);
    stopAnchorCadence?.();
    stopAnchorDrain?.();
    healthMonitor?.stop();
    budgetMonitor?.stop();
    warm.pool.stop();
    breakGlass.dispose();
    directoryGrants.dispose();
    // No reconcile flight, health loop or handle of this daemon acts after its start has failed. The containers are kept:
    // the next start's reap judges them.
    downRequested = true;
    for (const wake of backoffs) {
      wake();
    }
    for (const entry of registry.values()) {
      entry.health.dispose();
      reconcilers.get(entry.sessionId)?.dispose();
      entry.handle.release();
    }
    server.close();
    const removal = removeSocketFile(socketPath);
    if (removal === undefined) {
      throw cause;
    }
    // The start failure stays the reason; the removal failure is kept as its cause code.
    throw makeRealmError(codeOf(cause), removal.code);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        logger.info("daemon.listening");
        resolve();
      });
    });
  } catch (cause: unknown) {
    // A rival won the bind race between the stale probe and this listen; any
    // other listen failure is a bare refusal with no secret attached.
    control.fail(cause);
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE") {
      throw makeRealmError("LOCK_CONFLICT");
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  // A failure of the listening server stops the daemon: it must not keep serving on a dead socket. Its code is
  // the stop reason. A failure during a stop belongs to that stop. Per-connection failures never reach here.
  server.on("error", (error: unknown) => {
    if (downRequested) {
      return;
    }
    void stopDaemon(codeOf(error));
  });
  options.onServer?.(server);
  const stop = async (): Promise<void> => {
    const failure = await stopDaemon();
    if (failure !== undefined) {
      throw makeRealmError(failure);
    }
  };

  // The reap's container seams over the libpod client, and the adoption verdict each session record is judged by (startup.ts,
  // D-1409). The verdict resolves a record's workspace by the rules of a selection, so it is given resolveTarget.
  // The gateway sandbox of a container the startup reap removes is deleted with the production OpenShell runner, under the
  // stop path's deadline (SANDBOX_DELETE_DEADLINE_MS in runtime/teardown-stages.ts).
  const gatewayRunner = productionOpenShellRunner(options.env ?? {});
  const reapSeams: StartupReapSeams = startupReapSeamsOver(
    libpod,
    adoptionVerdictOver(adoptionDeps),
    (sandboxName: string) => deleteSandbox(gatewayRunner, sandboxName, SANDBOX_DELETE_DEADLINE_MS),
  );

  // Hydrates one adopted session on the pin its workspace entry recorded at create, so a replaced directory is refused.
  const hydrateSurvivor = async (sessionId: string, containerId: string): Promise<StateSnapshot> => {
    if (downRequested) {
      throw makeRealmError("REALM_STOPPING");
    }
    const record = store.load(sessionId);
    if (record === null) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const pinnedRecord = storedPinOf(stateDir, sessionId, record.workspaceRoot);
    if ((policy.threads?.mode ?? "exclusive") === "shared" && record.graphId !== undefined) {
      const thread = registerThread(stateDir, pinnedRecord.realPath, record.graphId, "realm");
      if (!threadClaims.has(thread.threadId)) {
        threadClaims.set(thread.threadId, await acquireWorktreeClaim(stateDir, thread.threadId));
      }
    }
    const entry = registry.get(sessionId) ?? newEntry(sessionId, pinnedRecord);
    registry.set(sessionId, entry);
    return entry.handle.controller.hydrate(containerId);
  };

  try {
    chmodSocket(socketPath);
  } catch (error: unknown) {
    abortStart(error);
  }
  // From here a signal can stop the daemon. Nothing below awaits before the maintenance is running.
  options.onStoppable?.(stop);

  // A reconcile flight with backoffs can take minutes, so the start does not wait for seeds that have one.
  const seedsBackOff = (options.reconcile?.delaysMs.length ?? 0) > 0;
  let detach!: () => void;
  const detached = new Promise<"detached">((resolve) => {
    detach = () => {
      resolve("detached");
    };
  });
  try {
    if (nomadBackend !== undefined) {
      // The guest reap (v19.0, FAB-14): every realm guest job and its allocation left by a previous generation is removed
      // before the daemon serves; a reap that cannot complete fails the start closed.
      await nomadBackend.reapGuests();
    }
    warm.pool.adopt();
    const maintenance = runStartupMaintenance({
      store,
      reap: reapSeams,
      hydrate: hydrateSurvivor,
      serve: (notice) => {
        startupNotice = notice;
        control.open();
      },
      pending: pendingHydration,
      policy,
      stateDir,
      workspaceRoot: config.workspaceRoot,
      now: () => Date.now(),
      monotonicNow: options.monotonicNow ?? (() => performance.now()),
      budgetMs: options.startupMaintenanceBudgetMs ?? STARTUP_MAINTENANCE_BUDGET_MS,
      onReport: (report) => {
        startupNotice = startupNoticeOf(report);
        emitReapCompleted(events, report);
        options.onStartup?.(report);
      },
      // The startup reconcile seed (SPE-51270): kept records and failed hydrations, driven through each
      // session's reconciler. An entry is built on demand for a seeded session that has none, exactly as
      // hydrateSurvivor builds one; with no reconcile policy the reconcilers are inert and every seed
      // resolves unrecovered, which the report names.
      reconcileSeed: (sessionIds) =>
        runReconcileSeeds(sessionIds, (sessionId) => {
          if (seedsBackOff) {
            detach();
          }
          if (downRequested) {
            return undefined;
          }
          if (registry.get(sessionId) === undefined) {
            const record = store.load(sessionId);
            if (record === null) {
              return undefined;
            }
            registry.set(sessionId, newEntry(sessionId, storedPinOf(stateDir, sessionId, record.workspaceRoot)));
          }
          return reconcilers.get(sessionId);
        }),
    });
    maintaining = true;
    const settled = maintenance.finally(() => {
      maintaining = false;
    });
    if ((await Promise.race([settled, detached])) === "detached") {
      // The report is still to come; a failure to take it stops the daemon, as it would have failed the start.
      void settled.catch((error: unknown) => {
        logger.error("startup.report_failed", { code: codeOf(error) });
        void stopDaemon(codeOf(error));
      });
    }
  } catch (error: unknown) {
    abortStart(error);
  }
  if (!isDownRequested()) {
    leases.start();
    if (warmPoolPolicyOf(policy).size > 0) {
      warm.pool.start();
    }
  }
  return {
    socketPath,
    done,
    stop,
    session: (sessionId: string): SessionEntry | undefined => registry.get(sessionId),
    committedCount: (): number => ledger.committedCount(),
    isCommitted: (sessionId: string): boolean => ledger.isCommitted(sessionId),
  };
}

// The status fragment of a held credential relay; nothing while the relay runs or nothing is brokered.
function heldRelayFragment(handle: RealmHandle | undefined): Pick<StatusResult, "gitRelay"> {
  const relay = handle?.relayStatus?.();
  return relay?.held === true ? { gitRelay: { state: "held", restarts: relay.restarts } } : {};
}
