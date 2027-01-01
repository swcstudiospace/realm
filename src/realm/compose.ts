// Composition root (P5-D7, P5-D15). One module wires the runtime input plus the
// real adapters into a LifecycleController and a ToolDispatcher, exposing a
// RealmHandle with the controller, the dispatcher, and close(). It holds no
// tool logic: every tool call flows through the dispatcher (P5-D11). The
// controller and the dispatcher share one LockTable instance (P5-D15, D-96),
// so no second table can split lock ownership.

import { appendAudit } from "../audit/log.js";
import { CheckpointLedger, type AnchorPublisher } from "../audit/checkpoint-chain.js";
import { sessionFootprintBytes } from "../budgets/footprint.js";
import { createBudgetGate, type BudgetGate } from "../budgets/gate.js";
import { createBudgetReporter } from "../budgets/report.js";
import { DEFAULT_SOFT_RATIO, resolveSessionBudgets, type SessionBudgets } from "../core/budgets.js";
import type { EventEmitter } from "../events/emitter.js";
import type { EgressRule, Policy, PolicyMode } from "../contract/validate.js";
import { compileBrokerRegistry } from "../core/broker-registry.js";
import { leasePolicyOf } from "../core/lease-contract.js";
import { loadPolicyFile } from "../core/policy.js";
import { defaultPolicyPath } from "../runtime/host-paths.js";
import type { ExecutionService } from "../core/ports.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { LockTable } from "../fs/locks.js";
import { createDataplaneClient } from "../knowledge/dataplane-client.js";
import { createDataplaneRuntime, type DataplaneRuntime } from "../knowledge/dataplane-runtime.js";
import { createReceiptSink } from "../knowledge/receipts.js";
import { bindWorkspaceUnderPolicy, type PinnedRoot } from "../fs/root.js";
import { LifecycleController } from "../lifecycle/controller.js";
import { loadRuntimeConfig } from "../runtime/config.js";
import { makeRealmError } from "../core/errors.js";
import { buildPolicySetArgv, writePolicyDocument, type OpenShellRunner } from "../runtime/openshell.js";
import { AGENTOS_WORKLOAD_BINARY, runSandboxExec } from "../runtime/session-execution.js";
import { runHeal } from "../doctor/heal.js";
import { sessionHealSeams } from "./heal-seams.js";
import { createBroker, type Broker, type BrokerResolver } from "../daemon/broker-core.js";
import { createTicketBroker } from "../daemon/broker-tickets.js";
import { createFileTokenResolver } from "../daemon/file-token-source.js";
import type { GitCredentialResolver } from "../daemon/git-broker.js";
import type { DirectoryGrants } from "../daemon/directory-grants.js";
import type { PhaseEgressContracts } from "../runtime/egress-contract.js";
import { isolationEgressOf, isolationPolicyOf } from "../core/isolation.js";
import { runHostGit, spawnGitBrokerRelay } from "../daemon/git-broker-host.js";
import { createGitBrokerRelay, type GitBrokerRelayStatus, type RelaySpawner } from "../daemon/git-broker-relay.js";
import { createHostCredentialResolver } from "../daemon/git-credential-source.js";
import type { EnvironmentLike } from "../session/paths.js";
import { LeaseStore } from "../session/lease.js";
import { SessionStore } from "../session/store.js";
import { ToolDispatcher } from "../tools/dispatch.js";
import type { SubstrateConfig } from "../knowledge/substrate.js";
import { createCompensatorRegistry } from "../effects/compensators.js";
import { createDataplaneGate, type DataplaneGate } from "../knowledge/dataplane.js";
import { CrewStore } from "../session/crew-store.js";

export interface RealmHandle {
  readonly controller: LifecycleController;
  readonly dispatcher: ToolDispatcher;
  // The tool-call checkpoint ledger (n2-3): the chain and anchor queue it derives
  // from the session's audit log. Read-only for callers.
  readonly ledger: CheckpointLedger;
  // The lock table the controller and the dispatcher share. Read-only: a test observes one handle's locks through it.
  readonly locks: LockTable;
  // The session's runtime budget gate (policy key budgets, E15), or absent when the policy names no budgets (and the handle was not
  // built adjustable). The daemon's disk monitor feeds it the footprint on a timer, and its session-budgets method tightens it.
  readonly budgets?: BudgetGate;
  // The substrate data plane gates, when the operator opted in.
  readonly dataplane?: DataplaneGate;
  // The live data plane of the session; the daemon's `dataplane` control method reaches it.
  readonly runtime?: DataplaneRuntime;
  // The policy's mode, read by surfaces that must not load the policy themselves.
  readonly policyMode: PolicyMode;
  // The brokered capabilities and the decision counts of this session (E9), present only when the policy declares at least
  // one capability (gitCredentials enabled, or brokers). Absent, nothing is brokered. The control method `broker` reads it.
  readonly broker?: Pick<Broker, "describe">;
  // The session's per-phase egress contracts (Realm 20, E10), present only when the policy merged a confinement
  // overlay. The daemon's egress-phase control method switches phases through it.
  readonly egress?: PhaseEgressContracts;
  // The state of the session's credential relay, present only when something is brokered.
  readonly relayStatus?: () => GitBrokerRelayStatus;
  // Ends what the handle itself runs (the relay, resolver commands, event subscriptions, the ledger's timer) without stopping
  // the controller: for a session that is discarded after its destroy. The ledger derives what the audit log still holds, so
  // the pending anchor jobs are on disk; publishing them is left to whoever drains the queue.
  release(): void;
  close(): Promise<StateSnapshot>;
}

export interface CreateRealmHandleOptions {
  // Untrusted runtime input, validated by loadRuntimeConfig (closed keys,
  // absolute paths). No process environment is read here; the caller supplies
  // every adapter.
  readonly runtimeInput: unknown;
  // The policy file path. When a pre-loaded policy is supplied the path may be
  // omitted, in which case heal diagnoses the conventional path beside the state dir.
  readonly policyPath?: string;
  // Optional pre-loaded policy. The plugin loads it once for the startup budget and
  // passes the same value here; when present, policyPath is not read.
  readonly policy?: Policy;
  readonly sessionId: string;
  // The async anchor publisher for the checkpoint ledger (n2-3), built by an entry
  // edge that holds the operator's anchor key. Absent, anchor jobs are recorded
  // and stay pending; the ledger never blocks a tool call either way.
  readonly anchorPublisher?: AnchorPublisher;
  // The session's anchor pseudonym resolver (Phase 92). When supplied, the ledger builds
  // v3 jobs only and skips job creation while the resolver returns undefined.
  readonly anchorPseudonymOf?: (sessionId: string) => string | undefined;
  readonly exec: ExecutionService;
  // The per-phase egress contracts the execution service renders from (src/runtime/egress-contract.ts). Absent, no
  // confinement overlay applies and egress is the policy's fixed list.
  readonly egress?: PhaseEgressContracts;
  // The egress rules in force without any data plane epoch or ticket, for a live policy set. Defaults to the phase's
  // rules, else the policy's list; the daemon adds its break-glass grants.
  readonly egressBase?: () => readonly EgressRule[];
  readonly clock: () => Date;
  readonly runOpenShell: OpenShellRunner;
  // The bound of the controller's teardown in milliseconds. Defaults to TEARDOWN_TIMEOUT_MS.
  readonly teardownTimeoutMs?: number;
  // The cross-process workspace binding wait budget (upLockWaitMs for up). Absent, a held binding
  // refuses with LOCK_CONFLICT, never waits.
  readonly bindingWaitMs?: number;
  // The host environment the heal tool's doctor diagnosis reads (Phase 94). Absent, heal
  // diagnoses with no environment and its pinned repairs fail closed on the home guard.
  readonly env?: EnvironmentLike;
  // The host-local skill directories of the knowledge tools (Phase 96), resolved by an entry edge.
  // Absent, the skills tools read no directory.
  readonly skillDirs?: readonly string[];
  // The substrate endpoint of lessons_search source "substrate" (Phase 97), resolved by an
  // entry edge. Absent, that source refuses POLICY_DENIED (substrate not configured).
  readonly substrate?: SubstrateConfig;
  // The daemon's directory-grant service (Realm for AI Surfaces), built by startDaemon and
  // passed through buildDaemonHandle. The dispatcher reads its live grants for this session
  // on every call, so a revoked grant's routing prefix stops resolving at once. Absent: no
  // directory is granted.
  readonly directoryGrants?: Pick<DirectoryGrants, "activeFor">;
  // The host-side broker's adapters. Used only when the policy declares a capability (gitCredentials.enabled is true, or a
  // brokers entry); absent, the production git resolver (the host's own git or gh, over options.env) and the production
  // relay spawner (an `openshell sandbox exec` child) are used. File-token capabilities always read their host file.
  readonly gitBroker?: {
    readonly resolve?: GitCredentialResolver;
    readonly startRelay?: RelaySpawner;
  };
  // The events fabric's emitter (E19). The session's lifecycle bus is attached to it for the handle's life, and the budget
  // reporter emits through it. Absent, the handle emits nothing.
  readonly events?: EventEmitter;
  // The budgets this session asks for beside the policy's (E15): each value can only tighten the policy's, and a raise is
  // refused with BUDGET_EXCEEDED before the handle exists.
  readonly sessionBudgets?: SessionBudgets;
  // Builds the budget gate even when the policy and sessionBudgets name no budgets, so the daemon's session-budgets control method
  // can tighten a running session's budgets (FF-H-4). Without it, a handle with no budgets has no gate.
  readonly adjustableBudgets?: boolean;
  // Told, for every brokered request that policy admitted, whether the credential source answered (the health monitor's broker
  // SLI). It must not throw.
  readonly onBrokerOutcome?: (ok: boolean) => void;
  // Told when the credential relay becomes held. It must not throw.
  readonly onRelayHeld?: (restarts: number) => void;
}

// Builds the controller and the dispatcher from the runtime input with one
// shared lock table.
//
// Single-owner precondition: no LifecycleController or ToolDispatcher exists
// yet in this process for the configured state directory; one host daemon owns
// the state directory. Cross-process enforcement belongs to Phase 6 (OQ-P4-06,
// RT-06): this factory performs no locking across processes.
//
// close() delegates to the controller stop path and is safe to call twice:
// stopping an unbound session is a no-op that starts no process.
//
// The workspace must lie inside a policy root. The check runs here, at construction, so
// the dispatcher never receives a root the policy excludes (D-22); otherwise POLICY_DENIED.
export function createRealmHandle(options: CreateRealmHandleOptions): RealmHandle {
  const config = loadRuntimeConfig(options.runtimeInput);
  const effectivePolicyPath = options.policyPath ?? defaultPolicyPath(config.stateDir);
  const policy = options.policy ?? loadPolicyFile(effectivePolicyPath);
  const boundRoot = bindWorkspaceUnderPolicy(policy.workspaceRoots, config.workspaceRoot);
  // A session budget above the policy's is refused here, before the controller, the ledger timer or any other resource exists.
  const budgets =
    resolveSessionBudgets(policy.budgets, options.sessionBudgets) ?? (options.adjustableBudgets === true ? { softRatio: DEFAULT_SOFT_RATIO } : undefined);
  const locks = new LockTable();
  const store = new SessionStore(config.stateDir);
  const controller = new LifecycleController({
    sessionId: options.sessionId,
    policy,
    store,
    exec: options.exec,
    clock: options.clock,
    locks,
    // Pinned at bind time. create refuses any requested workspace whose identity differs from
    // the pinned root, with POLICY_DENIED, before any state change.
    pinnedRoot: boundRoot,
    ...(options.teardownTimeoutMs !== undefined ? { teardownTimeoutMs: options.teardownTimeoutMs } : {}),
    ...(options.bindingWaitMs !== undefined ? { bindingWaitMs: options.bindingWaitMs } : {}),
  });
  // The checkpoint ledger is always built: its chain and queue are local files,
  // derived from the audit log the dispatcher is about to write. The first poke
  // backfills any log the session already has; the worker timer runs only when a
  // publisher was supplied.
  const ledger = new CheckpointLedger({
    stateDir: config.stateDir,
    sessionId: options.sessionId,
    now: options.clock,
    graphIdOf: () => store.load(options.sessionId)?.graphId,
    ...(options.anchorPublisher !== undefined ? { publisher: options.anchorPublisher } : {}),
    ...(options.anchorPseudonymOf === undefined
      ? {}
      : { pseudonymOf: () => options.anchorPseudonymOf?.(options.sessionId) }),
  });
  ledger.observe();
  ledger.start();
  const budgetGate =
    budgets === undefined
      ? undefined
      : createBudgetGate({
          budgets,
          reporter: createBudgetReporter({
            sessionId: options.sessionId,
            audit: (entry) => {
              appendAudit(config.stateDir, entry);
              ledger.observe();
            },
            ...(options.events === undefined ? {} : { events: options.events }),
          }),
          // The footprint diskMb bounds: the workspace and the session's checkpoints (src/budgets/footprint.ts).
          measureDiskBytes: () => sessionFootprintBytes({ stateDir: config.stateDir, sessionId: options.sessionId, workspaceRoot: boundRoot.realPath }),
        });
  const detachEvents = options.events?.attachBus(controller.events);
  // The session's directory grants (Realm for AI Surfaces), read live by the dispatcher
  // on every routed call; captured once here so the closure narrows with the value.
  const directoryGrantsService = options.directoryGrants;
  // The substrate data plane gates (opt-in). The crew of the session is read from the daemon's crew records at each write.
  const crews = new CrewStore(config.stateDir);
  const dataplane =
    options.substrate?.dataplane !== true
      ? undefined
      : createDataplaneGate({
          config: options.substrate,
          sessionId: options.sessionId,
          compensators: createCompensatorRegistry(config.stateDir),
          // A dissolved crew's record is kept; claiming in its namespace would conflict with nobody.
          crewId: () =>
            crews.list().records.find((crew) => crew.status === "active" && crew.members.some((member) => member.sessionId === options.sessionId))?.crewId,
        });
  const runtime =
    options.substrate?.dataplane !== true
      ? undefined
      : createDataplaneRuntime({
          sessionId: options.sessionId,
          stateDir: config.stateDir,
          client: createDataplaneClient(options.substrate),
          state: () => controller.snapshot().state,
          sandbox: (workload, timeoutMs) => runSandboxExec(options.runOpenShell, options.sessionId, workload, timeoutMs),
          baseEgress:
            options.egressBase ??
            (() =>
              isolationEgressOf(
                { isolation: isolationPolicyOf(policy), egressAllow: options.egress?.effective() ?? policy.egressAllow },
                options.substrate,
              ).egressAllow),
          applyEgress: async (rules) => {
            const path = writePolicyDocument(config.stateDir, options.sessionId, rules, AGENTOS_WORKLOAD_BINARY);
            // A run that fails or times out is the same refusal as a non-zero exit: the policy is not known to be loaded.
            const outcome = await options.runOpenShell(buildPolicySetArgv(options.sessionId, path), { timeoutMs: 35_000 }).catch(() => undefined);
            if (outcome?.exitCode !== 0) {
              throw makeRealmError("OPENSHELL_START_FAILED");
            }
          },
          now: () => options.clock().getTime(),
        });
  const detachRuntime = runtime === undefined
    ? undefined
    : controller.events.subscribe((event) => {
        if (event.type === "state.transition") {
          runtime.stateChanged(event.from, event.to);
        }
      });
  runtime?.start();
  // Tool receipts (opt-in): every validated call is reported in the background.
  const receipts = options.substrate?.receipts === true ? createReceiptSink(options.substrate) : undefined;
  const dispatcher = new ToolDispatcher({
    sessionId: options.sessionId,
    boundRoot,
    policy,
    controller,
    locks,
    stateDir: config.stateDir,
    runOpenShell: options.runOpenShell,
    ...(budgetGate === undefined ? {} : { budgets: budgetGate }),
    heal: (dryRun) =>
      runHeal({
        stateDir: config.stateDir,
        policyPath: effectivePolicyPath,
        env: options.env ?? {},
        runtimeConfig: config,
        workspace: config.workspaceRoot,
        dryRun,
        ...sessionHealSeams({ controller, stateDir: config.stateDir, workspace: config.workspaceRoot }),
      }),
    ...(options.skillDirs !== undefined ? { skillDirs: options.skillDirs } : {}),
    // The paths the confinement phase in force admits (FF-C-5); the file handlers ask it before any audit line. A call routed
    // to a directory grant passes the grant's root, so its grant-relative path is judged there and not in the workspace.
    ...(options.egress === undefined ? {} : { admitPath: (relPath: string, root?: PinnedRoot) => options.egress?.admitPath(root ?? boundRoot, relPath) }),
    // The daemon-side git tool's production runner (P-SPE-26, ruling B): host git in the bound
    // workspace with the credential broker's stripped child environment, from the one
    // spawn-allowlisted host module. The environment is the entry edge's, never process.env read here.
    runGit: (argv, cwd) => runHostGit(argv, cwd, options.env ?? {}, config.stateDir),
    ...(options.substrate !== undefined ? { substrate: options.substrate } : {}),
    ...(directoryGrantsService === undefined
      ? {}
      : { grantsForSession: (sessionId: string) => directoryGrantsService.activeFor(sessionId, boundRoot.realPath) }),
    ...(dataplane === undefined ? {} : { dataplane }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(receipts === undefined ? {} : { receipts }),
    onAuditLine: () => {
      ledger.observe();
    },
  });
  // The brokered capabilities (opt-in; E9): the relay runs while the session is active, so a credential is only ever
  // answered for an active session, and it is ended with every other state. The legacy gitCredentials key is one capability
  // of the same registry.
  const registry = compileBrokerRegistry(policy);
  const leaseStore = new LeaseStore(config.stateDir, options.clock);
  let stopRelay: (() => void) | undefined;
  let relayStatus: (() => GitBrokerRelayStatus) | undefined;
  let cancelResolvers: (() => void) | undefined;
  let broker: Broker | undefined;
  if (registry.length > 0) {
    const gitResolvers = new Map<string, GitCredentialResolver>();
    // Aborted when the handle closes: a host credential command still running is killed with its process group.
    const resolverCancel = new AbortController();
    cancelResolvers = (): void => {
      resolverCancel.abort();
    };
    const fileToken = createFileTokenResolver();
    const resolveSource: BrokerResolver = (capability, host, path) => {
      const source = capability.source;
      if (source.type === "file-token") {
        // Under the data plane a host secret leaves its file only for a lease substrate issued and redeemed.
        return dataplane === undefined ? fileToken(source) : dataplane.leaseSecret(capability.id, host).then(() => fileToken(source));
      }
      const git =
        gitResolvers.get(source.type) ??
        options.gitBroker?.resolve ??
        createHostCredentialResolver(source.type, options.env ?? {}, undefined, resolverCancel.signal);
      gitResolvers.set(source.type, git);
      return git(host, path);
    };
    // Every request that policy admitted reaches the source; whether the source answered is the broker success SLI (E12).
    const resolve: BrokerResolver = async (capability, host, path) => {
      try {
        const credential = await resolveSource(capability, host, path);
        options.onBrokerOutcome?.(true);
        return credential;
      } catch (error: unknown) {
        options.onBrokerOutcome?.(false);
        throw error;
      }
    };
    broker = createBroker({
      sessionId: options.sessionId,
      stateDir: config.stateDir,
      capabilities: registry,
      readState: () => controller.snapshot().state,
      resolve,
      ...(leasePolicyOf(policy).mode === "enforce" ? { fenceGate: () => { leaseStore.checkNotFenced(options.sessionId); } } : {}),
      nowMs: () => options.clock().getTime(),
      ...(options.egress === undefined
        ? {}
        : { admitEgress: (host: string, port: number) => options.egress?.decide(host, port), admitCapability: (id: string) => options.egress?.admitBroker(id) }),
    });
    // The relay never receives a credential from a request: the ticket layer answers a request with a single-use ticket and
    // releases the credential once, to the redeem of that ticket, while the session is active.
    const tickets = createTicketBroker({
      sessionId: options.sessionId,
      stateDir: config.stateDir,
      broker,
      readState: () => controller.snapshot().state,
      nowMs: () => options.clock().getTime(),
      ...(leasePolicyOf(policy).mode === "enforce" ? { fenceGate: () => { leaseStore.checkNotFenced(options.sessionId); } } : {}),
    });
    const relay = createGitBrokerRelay({
      sessionId: options.sessionId,
      broker: tickets,
      startRelay: options.gitBroker?.startRelay ?? spawnGitBrokerRelay(options.env ?? {}),
      ...(options.onRelayHeld === undefined ? {} : { onHeld: options.onRelayHeld }),
    });
    relayStatus = () => relay.status();
    const unsubscribe = controller.events.subscribe((event) => {
      if (event.type !== "state.transition") {
        return;
      }
      if (event.to === "active") {
        relay.start();
      } else {
        relay.stop();
        tickets.revokeAll();
      }
    });
    stopRelay = (): void => {
      unsubscribe();
      relay.stop();
      tickets.revokeAll();
    };
  }
  const release = (): void => {
    stopRelay?.();
    cancelResolvers?.();
    detachEvents?.();
    ledger.stop();
  };
  return {
    controller,
    dispatcher,
    ledger,
    locks,
    ...(budgetGate === undefined ? {} : { budgets: budgetGate }),
    policyMode: policy.mode,
    ...(broker === undefined ? {} : { broker }),
    ...(dataplane === undefined ? {} : { dataplane }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(options.egress === undefined ? {} : { egress: options.egress }),
    // Stopping the ledger halts the anchor retry timer, and stopping the
    // controller settles every in-flight call. Close never publishes: the
    // anchor publish pass stays on the ledger's worker/flush path so shutdown
    // cannot block on network RPC/backoff.
    ...(relayStatus === undefined ? {} : { relayStatus }),
    release: () => {
      release();
      ledger.syncNow();
    },
    close: async () => {
      release();
      const snapshot = await controller.stop();
      detachRuntime?.();
      // Before the gate closes: its session.end releases what the session held.
      await runtime?.close();
      await dataplane?.close();
      await receipts?.close();
      return snapshot;
    },
  };
}
