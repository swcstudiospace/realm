// Lifecycle controller for one session (D-38, D-28, D-43, RT-07, CORE-06). The controller
// composes the state machine, the session record, the advisory lock table, and the
// execution port. Every ExecutionService call is raced against a budget (D-28). Startup
// calls (create, start, probe, and hydrate) share policy.startupBudgetMs and map expiry to
// STARTUP_BUDGET_EXCEEDED. Teardown calls (stop and destroy) use the single
// TEARDOWN_TIMEOUT_MS bound. Expiry and any other port failure map to REALM_STOPPING. A call
// that times out is never awaited again, so no operation hangs.
//
// The controller calls the state machine only with checked transitions, which the machine
// enforces. Every operation returns the same snapshot shape: state, reason, and the time of
// the last transition. Repeating an operation changes no state and creates no second
// resource, because the port keys containers by session id.
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { appendAudit, type AuditOutcome } from "../audit/log.js";
import type { Policy, Tenancy } from "../contract/validate.js";
import { type ErrorCode, makeRealmError, RealmError } from "../core/errors.js";
import { createEventBus } from "../core/events.js";
import { isolationPolicyOf } from "../core/isolation.js";
import type { ExecutionService, ProbeResult } from "../core/ports.js";
import { INITIAL_REASON, RealmStateMachine, type StateSnapshot } from "../core/state-machine.js";
import { withTimeout } from "../core/timeout.js";
import { classifyProbeFailure, IDENTITY_DENIED, type ClassifyProbeFailureInput, type RefreshDecision } from "./refresh-classify.js";
import { LockTable } from "../fs/locks.js";
import { PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { realmSandboxName } from "../runtime/openshell.js";
import { withStartLock } from "../session/checkpoint-lock.js";
import { controlSocketPath } from "../session/paths.js";
import { acquireBinding, tryAcquireBinding, type BindingHandle } from "../session/workspace-binding.js";
import { sharedThreadOf } from "../session/thread-registry.js";
import type { SessionStore } from "../session/store.js";
import { currentBootId } from "../session/proc-identity.js";
import { groupHasMembers, readRunnerRecord, RUNNER_STOP_GRACE_MS, stopRecordedRunner } from "../session/runner-record.js";
import { TEARDOWN_TIMEOUT_MS } from "./bounds.js";
import { type GateOutcome, gateMutation } from "./mutation-gate.js";
import { isLiveState } from "./session-state.js";

// Code for a port failure that is not a RealmError on the create, start, and probe paths.
// The raw error is dropped: it is never attached as a cause, and its message and stack are
// never copied into a RealmError, because either may hold a secret.
const PORT_FAILURE_CODE: ErrorCode = "OPENSHELL_START_FAILED";

// The typed code of a port failure. A RealmError keeps its code. Any other failure is
// PORT_FAILURE_CODE, the same rule create and enterError follow. The raw error is never kept,
// because its message may hold a secret.
function portFailureCode(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : PORT_FAILURE_CODE;
}

// The shared identity-denial literal (session-refresh contract) as a catalogue
// cause. It is not yet in the error catalogue, so it is carried as the literal
// until the catalogue adopts it — the same cast the exec boundary uses
// (src/runtime/session-execution.ts).
const IDENTITY_DENIED_CAUSE: ErrorCode = IDENTITY_DENIED as unknown as ErrorCode;

// Reason recorded while teardown is in progress.
const STOPPING_REASON = "stopping";

// A port create that is issued and has not settled. Its owner is the create that issued it,
// until a stop or destroy takes it (C1). `attempt` numbers the creates, so an abandoned one can
// tell that a newer create started after it (C2).
interface PendingCreate {
  readonly attempt: number;
  readonly created: Promise<{ readonly containerId: string }>;
}

// A port start that is issued and has not settled. A teardown that begins while it is in flight
// waits for it and stops the container it starts, because a stop that ran before the start took
// effect leaves the container running (F1). `settled` resolves to the typed code of a failed
// start, or null, and never rejects, so waiting on it never throws.
interface PendingStart {
  readonly containerId: string;
  readonly started: Promise<void>;
  readonly settled: Promise<ErrorCode | null>;
}

export interface LifecycleDeps {
  readonly sessionId: string;
  readonly policy: Policy;
  readonly store: SessionStore;
  readonly exec: ExecutionService;
  readonly clock: () => Date;
  // Advisory locks (D-33), owned by this session's id. Session destroy releases the locks
  // the session owns. The daemon passes its shared table in Phase 6; without one the
  // controller owns a table of its own.
  readonly locks?: LockTable;
  // The root bound under policy when the workspace was chosen (D-22). Every create verifies the
  // requested workspace against it, by device, inode, and real path, before any state change. The
  // controller never binds a workspace from a string of its own (FS-02).
  readonly pinnedRoot: PinnedRoot;
  // The teardown bound in milliseconds. The default is TEARDOWN_TIMEOUT_MS.
  readonly teardownTimeoutMs?: number;
  // The workspace binding wait budget in milliseconds: the caller's existing bound (upLockWaitMs for up).
  // Absent or zero, a binding held by another process refuses with LOCK_CONFLICT, never waits.
  readonly bindingWaitMs?: number;
  // The runner stop of a hydration (runner-record.ts). The grace is the time the recorded group gets after SIGTERM, and
  // groupLive reports whether any live process still holds a process group. Both default to the production values. Tests
  // inject a short grace, and a group probe to model a group that survives SIGKILL.
  readonly runnerStop?: {
    readonly graceMs?: number;
    readonly groupLive?: (pgid: number) => boolean;
  };
}

export class LifecycleController {
  readonly events = createEventBus();
  private readonly deps: LifecycleDeps;
  private readonly machine: RealmStateMachine;
  private readonly locks: LockTable;
  private readonly hostAttachments = new Set<string>();
  // The port create in flight, or null. Only a create that holds no containerId yet has one (C1).
  private pendingCreate: PendingCreate | null = null;
  // Creates issued so far. An abandoned create compares its attempt with this count (C2).
  private createAttempts = 0;
  // Port starts that have not settled (F1). Every teardown waits for them. A start that outlives
  // the teardown bound is handed to the background through adopt.
  private readonly pendingStarts = new Set<PendingStart>();
  // Background teardown work that outlived its caller: an orphaned create's destroy and the late
  // stop of a start (F1, F2). destroy waits for these before it reads the record. No entry
  // rejects; a failed step is kept in orphanFailure instead.
  private readonly orphans = new Set<Promise<void>>();
  // The destroys of a stale container or failed survivor still running, or null. It never rejects.
  // The next startup waits for them before issuing anything (see awaitRecoveryDestroy).
  private recoveryDestroy: Promise<void> | null = null;
  // A container an abandoned create produced after a newer create began. destroy removes it when the record names none.
  private supersededContainerId: string | null = null;
  // The code of the last background teardown step that failed. Its container stays recorded, so
  // the next destroy retries it. If that retry fails too, this code is the causeCode of the error
  // that destroy throws, and a retry that succeeds clears it (G-04).
  // The cross-process workspace binding (CBIND-03). Acquired before the port create, held for the session
  // life, released on destroy and on the settled-failed-create path. Null while unbound.
  private binding: BindingHandle | null = null;
  private orphanFailure: ErrorCode | null = null;
  // The refresh in flight, or null. Concurrent refreshes share one flight: a
  // second caller gets the first call's outcome and no second container is
  // created. Cleared once the flight settles.
  private refreshInFlight: Promise<StateSnapshot> | null = null;
  // Counts the starts and ends of a session's life: it advances when a create begins and when a
  // stop or destroy takes the session. A probe compares it before and after its port call, so the
  // result of a probe that began in an earlier life is never applied to a later one.
  private lifeEpoch = 0;
  // The life epoch of the last probe failure that carried the identity-denial
  // cause, or null. The snapshot reason stays the error code — the reason
  // vocabulary is catalogue codes and the probe-failed literal — so a denial a
  // failed probe carried travels here instead. Keyed by life epoch: a newer
  // startup, stop or destroy advances the epoch and invalidates the record.
  // denialCause peaks it for the health-loop dispatch; refresh takes it.
  private lastDenialEpoch: number | null = null;

  constructor(deps: LifecycleDeps) {
    this.deps = deps;
    this.machine = new RealmStateMachine(deps.sessionId, this.events, deps.clock);
    this.locks = deps.locks ?? new LockTable();
  }

  snapshot(): StateSnapshot {
    return this.machine.snapshot();
  }

  // The CORE-05 gate for a file-mutating call, decided from the current state (D-63). It
  // never waits and writes no audit entry.
  mutationGate(): GateOutcome {
    return gateMutation(this.deps.policy, this.machine.snapshot().state);
  }

  // Creates or refreshes the session's container under the session's start lock (checkpoint-lock.ts). The lock is taken
  // before any state is read, so a checkpoint that holds the session refuses the start with REALM_NOT_ACTIVE. Starts in this
  // process share the lock. Both the daemon's up and the tool retry reach create, so this is the one place a start is taken.
  create(workspaceRoot: string, opts?: { readonly graphId?: string; readonly tenancy?: Tenancy }): Promise<StateSnapshot> {
    return withStartLock(this.deps.store.stateDir, this.deps.sessionId, () => this.createBound(workspaceRoot, opts), () => this.unsettledStarts(), this.deps.pinnedRoot);
  }

  // Acquires the cross-process workspace binding before anything is created, then runs the create. The binding
  // is held for the session life. A create that throws releases the granted binding before the caller sees the
  // error; the granted lock confers no right to skip the pre-create verification inside createHeld.
  private async createBound(workspaceRoot: string, opts?: { readonly graphId?: string; readonly tenancy?: Tenancy }): Promise<StateSnapshot> {
    // The pre-create pinned-root verification runs before any lock is taken, so a workspace outside the
    // pin is refused POLICY_DENIED without touching the binding.
    verifyPinnedAt(this.deps.pinnedRoot, workspaceRoot);
    // FAB-04: a shared-mode session bound to a registered active worktree thread shares its
    // project Realm instead of taking the one-live-sandbox-per-pinned-root binding.
    const sharesRealm = sharedThreadOf(this.deps.store.stateDir, this.deps.policy.threads?.mode ?? "exclusive", this.deps.sessionId, this.deps.pinnedRoot.realPath) !== undefined;
    if (this.binding === null && !sharesRealm) {
      let stat;
      try {
        stat = statSync(workspaceRoot);
      } catch {
        throw makeRealmError("POLICY_DENIED");
      }
      const options = { waitMs: this.deps.bindingWaitMs ?? 0, dev: stat.dev, ino: stat.ino };
      // Sync fast path first: an uncontended binding grants without any async hop, so the port create is
      // issued in the same tick as before the binding existed (teardown races keep their ordering).
      this.binding = tryAcquireBinding(this.deps.store.stateDir, this.deps.sessionId, options) ?? (await acquireBinding(this.deps.store.stateDir, this.deps.sessionId, options));
    }
    try {
      return await this.createHeld(workspaceRoot, opts);
    } catch (error) {
      this.releaseBinding();
      throw error;
    }
  }

  // Releases the cross-process workspace binding, if held. Returns the release outcome.
  releaseBinding(): { readonly ok: true } | { readonly ok: false; readonly error: RealmError } {
    const handle = this.binding;
    this.binding = null;
    return handle === null ? { ok: true } : handle.release();
  }

  // The identity of the held cross-process binding, for audit/log attribution (CBIND, S6). Null while unbound.
  bindingIdentity(): { readonly sessionId: string; readonly pid: number; readonly bootId: string } | null {
    return this.binding === null ? null : { sessionId: this.deps.sessionId, pid: process.pid, bootId: currentBootId() ?? "" };
  }

  // Verifies the requested workspace against the pinned root, writes the record with containerId
  // null before the port create (RT-07), stores the returned containerId, then starts the
  // container. A
  // RealmError from create or start moves the session to error and returns the snapshot
  // whose reason is the error code. Any other failure moves the session to error and throws
  // OPENSHELL_START_FAILED. A retry from error runs through connecting again.
  // A stored containerId means no second create, except when its start fails with
  // OPENSHELL_START_FAILED: that container is destroyed once and a new one is created (once per
  // call). Every create verifies the requested workspace
  // against the pinned root first: the same directory changes nothing, and any other is refused
  // with POLICY_DENIED. While connecting or active, a record that names another workspace
  // is refused the same way.
  // The startup budget (policy.startupBudgetMs) starts before the pinned-root check and covers the
  // check, the record loads and writes, and the port create and start.
  // Each synchronous step is followed by a deadline check, and each port call is raced against
  // the time left.
  // Expiry moves the session to error with STARTUP_BUDGET_EXCEEDED, keeps any containerId
  // already recorded, and creates no second container. A repeat call while connecting
  // or active does no startup work, so the budget does not apply to it.
  // A stop or destroy that begins during create takes the create over: create then returns the
  // snapshot the teardown left, and it persists and transitions nothing more. A container the port
  // produces for a pending create is destroyed by that teardown (C1). A create given up at the
  // budget keeps its port call, and a container the call later produces is destroyed (C2).
  // A port start still in flight when a teardown begins is waited for, and its container is stopped
  // once the start settles (F1).
  private async createHeld(workspaceRoot: string, opts?: { readonly graphId?: string; readonly tenancy?: Tenancy }): Promise<StateSnapshot> {
    const { state } = this.machine.snapshot();
    if (state === "stopping") {
      throw makeRealmError("REALM_STOPPING");
    }

    // One deadline covers the whole startup path after the stopping check (D-28): the
    // pinned-root check, the record load and writes, and the port create and start.
    const deadline = performance.now() + this.deps.policy.startupBudgetMs;
    // The requested path is checked against the pinned directory before any state change (FS-02).
    // The root used from here on is the pinned one, so the record and the port call never see a
    // path string that was resolved again after the check.
    const root = verifyPinnedAt(this.deps.pinnedRoot, workspaceRoot);
    const existing = this.deps.store.load(this.deps.sessionId);
    const priorContainerId = existing?.containerId ?? null;
    const graphId = opts?.graphId ?? existing?.graphId;
    const tenancy = opts?.tenancy ?? existing?.tenancy;
    const live = isLiveState(state);
    // A record that names a container, or a live session, binds the workspace (S-02, F5).
    const mustMatch = priorContainerId !== null || live;
    if (existing !== null && mustMatch && existing.workspaceRoot !== root.realPath) {
      // One container per session (S-02): a container bound to another workspace is never reused
      // for this one. This check runs before the early return below, so an active session refuses
      // another workspace too, and so does a create still in flight (F5).
      throw makeRealmError("POLICY_DENIED");
    }
    if (live) {
      return this.machine.snapshot();
    }
    const realmId = existing?.realmId ?? randomUUID();

    this.lifeEpoch += 1;
    const epoch = this.lifeEpoch;
    this.machine.transition("connecting", "creating container");
    // The container this create currently owns. The holder is updated the moment a port call settles,
    // before any write or deadline check that can throw, so failCreate records the live container.
    const current: { id: string | null } = { id: priorContainerId };
    const issued: { start: PendingStart | null } = { start: null };

    // Every store write sits inside the guarded block, so a failed write moves the
    // session to error rather than leaving it stuck in connecting. Each await is followed by an
    // ownership check (ownsStartup): a stop, destroy or newer create that began during the await owns
    // the session, so this create records and transitions nothing more (see failCreate).
    try {
      // A recovery destroy that outlived an earlier create must finish before anything new is issued.
      if (this.recoveryDestroy !== null) {
        await this.awaitRecoveryDestroy(deadline);
        // A stop or destroy that ran during the wait owns the session and may have deleted the
        // record: this create records and issues nothing more.
        if (!this.ownsStartup(epoch)) {
          return this.machine.snapshot();
        }
      }
      this.checkDeadline(deadline);
      this.persist(realmId, root, current.id, this.machine.snapshot().state, graphId, tenancy);
      this.checkDeadline(deadline);
      let startedId: string;
      if (current.id === null) {
        const created = await this.createContainer(realmId, root, deadline, current, epoch, graphId, tenancy);
        if (created === null) {
          return this.machine.snapshot();
        }
        startedId = created;
      } else {
        startedId = current.id;
      }
      const startOnce = async (id: string): Promise<void> => {
        const start = this.issueStart(id);
        issued.start = start;
        await withTimeout(
          start.started,
          Math.max(0, deadline - performance.now()),
          "STARTUP_BUDGET_EXCEEDED",
        );
      };
      try {
        await startOnce(startedId);
      } catch (error: unknown) {
        // Only the recorded container, with no create in this call, is recovered, and only for
        // OPENSHELL_START_FAILED. Any other failure goes to failCreate unchanged.
        if (
          priorContainerId === null ||
          startedId !== priorContainerId ||
          portFailureCode(error) !== PORT_FAILURE_CODE
        ) {
          throw error;
        }
        const replacement = await this.recoverStaleContainer(startedId, realmId, root, deadline, current, epoch, graphId, tenancy);
        if (replacement === null) {
          return this.machine.snapshot();
        }
        this.machine.holdRecoveredCode(PORT_FAILURE_CODE);
        await startOnce(replacement);
      }
      if (!this.ownsStartup(epoch)) {
        // A stop began while start was in flight. Its teardown waits for the start and stops the
        // container once the start settles (F1), so nothing more is started here.
        return this.machine.snapshot();
      }
      // The record is written as active before the in-memory transition commits. A failed write
      // is routed to failCreate while the session is still connecting, so memory and record agree.
      this.persist(realmId, root, current.id, "active", graphId, tenancy);
      this.machine.transition("active", "container running");
    } catch (error: unknown) {
      // A start the budget gave up on is still in flight. adoptStart keeps its outcome, unless a
      // stop is in progress, which reclaims that start itself.
      if (
        issued.start !== null && this.pendingStarts.has(issued.start) &&
        error instanceof RealmError &&
        error.code === "STARTUP_BUDGET_EXCEEDED" &&
        this.machine.snapshot().state !== "stopping"
      ) {
        this.adoptStart(issued.start);
      }
      return this.failCreate(error, realmId, root, current.id, epoch, graphId, tenancy);
    }
    return this.machine.snapshot();
  }

  // Starts the session's container (D-38). Start is valid in connecting and error. While
  // connecting, the create in flight owns the start, so the snapshot is returned. In active
  // it is a no-op. In error it runs create again against the recorded
  // workspace: the session moves through connecting and reuses the stored container. Unbound
  // has no recorded workspace (REALM_UNBOUND), and stopping refuses (REALM_STOPPING).
  async start(): Promise<StateSnapshot> {
    const { state } = this.machine.snapshot();
    if (state === "unbound") {
      throw makeRealmError("REALM_UNBOUND");
    }
    if (state === "stopping") {
      throw makeRealmError("REALM_STOPPING");
    }
    if (state !== "error") {
      return this.machine.snapshot();
    }
    const record = this.deps.store.load(this.deps.sessionId);
    if (record === null) {
      throw makeRealmError("REALM_UNBOUND");
    }
    return this.create(record.workspaceRoot);
  }

  // Probes the container in active (D-38). A healthy result changes nothing.
  // An unhealthy result moves the session to error with reason "probe failed". A probe that cannot
  // answer moves it to error with the code the port threw, such as AGENTOS_CRASH_LOOP for a dead
  // runner. The probe is bounded by the
  // startup budget, and its expiry maps to STARTUP_BUDGET_EXCEEDED. A result is applied only to the
  // life that began it: a stop, destroy, or new create that started while the probe was in flight
  // makes the result stale, and the snapshot is returned unchanged (F4). Any other state returns
  // the snapshot.
  async probe(): Promise<StateSnapshot> {
    const epoch = this.lifeEpoch;
    const { state } = this.machine.snapshot();
    if (state !== "active") {
      return this.machine.snapshot();
    }
    const containerId = this.deps.store.load(this.deps.sessionId)?.containerId ?? null;
    if (containerId === null) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    let health: ProbeResult;
    try {
      health = await withTimeout(
        this.deps.exec.probe(containerId, this.sandboxName()),
        this.deps.policy.startupBudgetMs,
        "STARTUP_BUDGET_EXCEEDED",
      );
    } catch (error: unknown) {
      if (epoch !== this.lifeEpoch) {
        return this.machine.snapshot();
      }
      return this.enterError(error);
    }
    // A stop may have taken the session while the probe was in flight. Only the active state
    // takes the outcome of a probe (F4).
    if (health === "unhealthy" && epoch === this.lifeEpoch && this.isInService()) {
      // The realm leaves service first, so a failed record write cannot leave it active; the write error then surfaces.
      this.machine.transition("error", "probe failed");
      this.writeState("error");
    }
    return this.machine.snapshot();
  }

  // Refreshes the session's container for an identity-denial class of probe
  // failure (session-refresh contract). The failed probe already moved the
  // session to error; refresh swaps the container under the same session id —
  // destroy-gone-is-success, the record cleared to null, then create and start —
  // reusing the pinned workspace and the held binding, which are never
  // re-resolved, re-canonicalized, or re-bound. The generation counter advances
  // by one on success and is persisted in the record; absent reads as 0. Audit
  // refresh.begin opens the swap and refresh.end closes it.
  //
  // Refresh is a startup: it takes the session start lock and honors the
  // ownsStartup epoch, so a stop, destroy, or newer create that lands mid-swap
  // wins. Concurrent refreshes share one flight: a second caller gets the first
  // call's outcome and no second container is created.
  //
  // Refresh is a no-op returning the current snapshot when the sessionRefresh
  // policy knob is off (absent reads off: behaves exactly as today), when the
  // classifier verdict is not "refresh" (hydrate and transient keep their
  // existing paths), or when a startup already owns the session. Stopping
  // refuses with REALM_STOPPING and unbound with REALM_UNBOUND.
  async refresh(reason: ClassifyProbeFailureInput): Promise<StateSnapshot> {
    // The knob is read structurally: the validated policy carries it once the
    // policy schema adopts it, so only the explicit opt-in enables the path.
    if (!("sessionRefresh" in this.deps.policy && this.deps.policy.sessionRefresh === "on")) {
      return this.machine.snapshot();
    }
    const input = this.withDenial(reason);
    const verdict: RefreshDecision = classifyProbeFailure(input);
    if (verdict !== "refresh") {
      return this.machine.snapshot();
    }
    if (this.refreshInFlight !== null) {
      return this.refreshInFlight;
    }
    const correlationId = randomUUID();
    const run = withStartLock(
      this.deps.store.stateDir,
      this.deps.sessionId,
      () => this.refreshHeld(correlationId),
      () => this.unsettledStarts(), this.deps.pinnedRoot,
    );
    this.refreshInFlight = run;
    const settled = (): void => {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = null;
      }
    };
    void run.then(settled, settled);
    return run;
  }

  // Hydrates an adopted survivor under the session's start lock (checkpoint-lock.ts), as create is.
  hydrate(containerId: string): Promise<StateSnapshot> {
    const expiry: { removal: Promise<StateSnapshot> | null } = { removal: null };
    return withStartLock(
      this.deps.store.stateDir,
      this.deps.sessionId,
      async () => {
        const snapshot = await this.hydrateHeld(containerId, expiry);
        return expiry.removal === null ? snapshot : await expiry.removal;
      },
      () => this.unsettledStarts(), this.deps.pinnedRoot,
    );
  }

  // The port starts this controller has in flight. A start that outlived its caller still runs on the port, so the start lock
  // is released only after these settle.
  private unsettledStarts(): readonly Promise<unknown>[] {
    return [...this.pendingStarts].map((start) => start.settled);
  }

  // Brings an adopted survivor back to active. The startup reaper verifies the survivor and keeps
  // its record, so the record must name exactly that containerId: any other value is refused with
  // SCHEMA_INVALID before any port call. Hydration never creates or recreates a container. It runs
  // the successful tail of create: the port start of the survivor and the transition to active, which it persists with
  // the containerId kept. The whole hydration is bounded by policy.startupBudgetMs, and expiry is STARTUP_BUDGET_EXCEEDED.
  // The workspace must also still be the pinned directory (verifyPinnedAt, as create checks it), or the call is refused with
  // POLICY_DENIED before any state change or port call.
  // A stop, destroy, or newer create that begins during hydration owns the session, so the result
  // is stale and changes nothing. A failed start moves the session to error with the
  // port's code and removes the survivor through the teardown path (see failHydrate).
  private async hydrateHeld(containerId: string, expiry: { removal: Promise<StateSnapshot> | null }): Promise<StateSnapshot> {
    const { state } = this.machine.snapshot();
    if (state === "stopping") {
      throw makeRealmError("REALM_STOPPING");
    }
    const record = this.deps.store.load(this.deps.sessionId);
    if (record === null || record.containerId !== containerId) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (isLiveState(state)) {
      return this.machine.snapshot();
    }

    const deadline = performance.now() + this.deps.policy.startupBudgetMs;
    // The workspace must still be the pinned directory, as create requires, before any state change or port call.
    verifyPinnedAt(this.deps.pinnedRoot, record.workspaceRoot);
    this.lifeEpoch += 1;
    const epoch = this.lifeEpoch;
    this.machine.transition("connecting", "hydrating container");
    const issued: { start: PendingStart | null } = { start: null };
    // The budget backstop. It is armed before any await, so it is the first timer of its length: hydrateAdopted arms its own
    // budget timer of the same length after this call returns, and timers of equal length fire in the order they were armed.
    // Expiry records the failure through failHydrate and keeps its removal in expiry. hydrate resolves only after that removal.
    const backstop = setTimeout(() => {
      if (this.ownsStartup(epoch)) {
        expiry.removal = this.failHydrate(makeRealmError("STARTUP_BUDGET_EXCEEDED"), containerId, issued.start, epoch);
        // Handled here because nothing may await it until the hydration settles; the later await still sees the failure.
        void expiry.removal.catch(() => undefined);
      }
    }, this.deps.policy.startupBudgetMs);
    try {
      // A recovery destroy from an earlier create removes a container by this session's sandbox name,
      // so the survivor starts only after that destroy has finished (see awaitRecoveryDestroy).
      if (this.recoveryDestroy !== null) {
        await this.awaitRecoveryDestroy(deadline);
        if (!this.ownsStartup(epoch)) {
          return this.machine.snapshot();
        }
      }
      // Before the survivor starts, the runner of the previous life must be proven gone (runner-record.ts). A refusal throws
      // here, and failHydrate removes the survivor through the teardown path, so no runner shares its sandbox.
      await withTimeout(
        this.proveRunnerStopped(),
        Math.max(0, deadline - performance.now()),
        "STARTUP_BUDGET_EXCEEDED",
      );
      if (!this.ownsStartup(epoch)) {
        return this.machine.snapshot();
      }
      this.checkDeadline(deadline);
      const start = this.issueStart(containerId);
      issued.start = start;
      await withTimeout(
        start.started,
        Math.max(0, deadline - performance.now()),
        "STARTUP_BUDGET_EXCEEDED",
      );
      if (!this.ownsStartup(epoch)) {
        return this.machine.snapshot();
      }
      // The record is written as active before the in-memory transition commits. A failed write
      // is routed to failHydrate while the session is still connecting, so memory and record agree.
      this.writeState("active");
      this.machine.transition("active", "container running");
    } catch (error: unknown) {
      return await this.failHydrate(error, containerId, issued.start, epoch);
    } finally {
      clearTimeout(backstop);
    }
    return this.machine.snapshot();
  }

  // Proves the runner of the session's previous life gone (runner-record.ts). The record must be from this boot, and the
  // recorded group must be empty once the stop settles. A missing, unreadable or other-boot record refuses without any signal,
  // as does a stop that cannot prove the group empty. The refusal is OPENSHELL_START_FAILED, the code a failed start records.
  private async proveRunnerStopped(): Promise<void> {
    const record = readRunnerRecord(this.deps.store.stateDir, this.deps.sessionId);
    if (record === null || record.bootId !== currentBootId()) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    const graceMs = this.deps.runnerStop?.graceMs ?? RUNNER_STOP_GRACE_MS;
    const groupLive = this.deps.runnerStop?.groupLive ?? groupHasMembers;
    if (!(await stopRecordedRunner(record, graceMs, groupLive))) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
  }

  // Host attachments change no state and no record. Attaching the same id twice is
  // the same as attaching it once.
  attach(hostAttachmentId: string): StateSnapshot {
    this.hostAttachments.add(hostAttachmentId);
    return this.machine.snapshot();
  }

  detach(hostAttachmentId: string): StateSnapshot {
    this.hostAttachments.delete(hostAttachmentId);
    return this.machine.snapshot();
  }

  attachments(): readonly string[] {
    return [...this.hostAttachments].sort();
  }

  // Stops the container (D-38). Valid in connecting, active, and error, moving to
  // stopping and then to unbound. Stopping a stopping session is a no-op that returns the
  // snapshot. Stopping an unbound session makes no port call and changes no state; it clears
  // the host attachments, because the session is unbound. Expiry of the teardown bound, or
  // any other port failure, throws REALM_STOPPING and the session stays in stopping; a
  // repeated destroy resumes teardown.
  async stop(): Promise<StateSnapshot> {
    const { state } = this.machine.snapshot();
    if (state === "unbound") {
      this.hostAttachments.clear();
      return this.machine.snapshot();
    }
    if (state === "stopping") {
      return this.machine.snapshot();
    }
    try {
      this.enterStopping();
    } finally {
      // A failed record write never holds the container back: the teardown runs, then the write error surfaces.
      const containerId = this.deps.store.load(this.deps.sessionId)?.containerId ?? null;
      await this.teardownContainer(containerId, this.takePendingCreate());
      // A destroy that finished while this teardown was in flight already reached unbound (F3).
      if (this.machine.snapshot().state === "stopping") {
        this.machine.transition("unbound", INITIAL_REASON);
      }
      this.writeState();
      this.hostAttachments.clear();
    }
    return this.machine.snapshot();
  }

  // Tears the session down (D-38). When the session is not unbound it stops first (a
  // stopping session resumes its stop), then destroys the container, releases the session's
  // advisory locks (D-33), moves to unbound, and deletes the record last. Expiry of the
  // teardown bound, or any other port failure, throws REALM_STOPPING with the session left
  // in stopping and the record kept, since it holds the only copy of the containerId; a
  // repeated destroy resumes teardown. A session with no record has no container: destroy
  // moves it to unbound with no port call, and a repeat changes nothing. Reaching unbound
  // clears the host attachments. Adopted creates and starts are waited for first, within the same
  // bound (F2).
  async destroy(): Promise<StateSnapshot> {
    if (this.machine.snapshot().state !== "unbound") {
      this.enterStopping();
      const recorded = this.deps.store.load(this.deps.sessionId)?.containerId ?? null;
      await this.teardownContainer(recorded, this.takePendingCreate());
    }
    // The record is read only after every adopted orphan has settled, because an orphan whose
    // destroy failed records its container there (F2).
    await this.settleOrphans();
    const containerId = this.deps.store.load(this.deps.sessionId)?.containerId ?? this.supersededContainerId;
    try {
      await this.destroyRecorded(containerId);
      this.supersededContainerId = null;
    } finally {
      this.locks.releaseOwner(this.deps.sessionId);
      this.releaseBinding();
    }
    if (this.machine.snapshot().state !== "unbound") {
      this.machine.transition("unbound", INITIAL_REASON);
    }
    this.deps.store.delete(this.deps.sessionId);
    this.hostAttachments.clear();
    return this.machine.snapshot();
  }

  // Destroys the container the record names. A failed background step left that container
  // recorded, so this call is its retry. A retry that succeeds clears the kept failure. A retry that
  // fails throws its own code with the kept failure as causeCode. A kept failure with no recorded
  // container has nothing left to retry, so it is reported as the cause of REALM_STOPPING.
  private async destroyRecorded(containerId: string | null): Promise<void> {
    const failure = this.orphanFailure;
    if (containerId === null) {
      if (failure !== null) {
        this.orphanFailure = null;
        throw makeRealmError("REALM_STOPPING", failure);
      }
      return;
    }
    try {
      await this.teardownCall(this.deps.exec.destroy(containerId, this.sandboxName()));
    } catch (error: unknown) {
      if (failure !== null && error instanceof RealmError) {
        throw makeRealmError(error.code, failure);
      }
      throw error;
    }
    this.orphanFailure = null;
  }

  // Throws STARTUP_BUDGET_EXCEEDED once the startup deadline has passed. Synchronous work
  // cannot be interrupted by withTimeout, so each synchronous step is followed by this check.
  private checkDeadline(deadline: number): void {
    if (performance.now() >= deadline) {
      throw makeRealmError("STARTUP_BUDGET_EXCEEDED");
    }
  }

  // True while this startup still owns the session: no stop, destroy or newer create has begun since it
  // took the epoch. The state alone is not enough, because a newer create is connecting too.
  private ownsStartup(epoch: number): boolean {
    return this.lifeEpoch === epoch && this.machine.snapshot().state === "connecting";
  }

  private failCreate(
    error: unknown,
    realmId: string,
    root: PinnedRoot,
    containerId: string | null,
    epoch: number,
    graphId?: string,
    tenancy?: Tenancy,
  ): StateSnapshot {
    // The transition is valid only for the startup that owns the session. A stop or newer create that owns it instead
    // changes no state here. Its port failure is kept for the next destroy, except a startup budget expiry.
    if (!this.ownsStartup(epoch)) {
      if (error instanceof RealmError && error.code === "REALM_STOPPING") {
        throw error;
      }
      if (portFailureCode(error) !== "STARTUP_BUDGET_EXCEEDED") this.orphanFailure = portFailureCode(error);
      return this.machine.snapshot();
    }
    this.machine.transition("error", portFailureCode(error));
    this.persist(realmId, root, containerId, this.machine.snapshot().state, graphId, tenancy);
    if (!(error instanceof RealmError)) {
      throw makeRealmError(PORT_FAILURE_CODE);
    }
    return this.machine.snapshot();
  }

  // Disposes of a failed hydration, as failCreate does for a create. A stop, destroy or newer create that began during
  // the hydration owns the session and the survivor, so this hydration changes no state and keeps its port failure for
  // the next destroy. A REALM_STOPPING from the stop reaches the caller. Otherwise the session moves to error with the
  // port's code and the survivor is removed (removeSurvivor). The record keeps the containerId only while
  // that removal is unproven, so the next start retries the same container.
  private async failHydrate(
    error: unknown,
    containerId: string,
    start: PendingStart | null,
    epoch: number,
  ): Promise<StateSnapshot> {
    if (!this.ownsStartup(epoch)) {
      if (error instanceof RealmError && error.code === "REALM_STOPPING") {
        throw error;
      }
      if (portFailureCode(error) !== "STARTUP_BUDGET_EXCEEDED") this.orphanFailure = portFailureCode(error);
      return this.machine.snapshot();
    }
    this.machine.transition("error", portFailureCode(error));
    this.writeState();
    const removal = this.removeSurvivor(containerId, start);
    // Registered before any await: a startup that begins during the removal waits for it, as for a recovery destroy.
    this.trackRecoveryDestroy(removal);
    const unproven = await removal;
    if (unproven === null) {
      if (this.lifeEpoch === epoch && this.machine.snapshot().state === "error") {
        this.forgetContainer(containerId);
      }
    } else {
      this.orphanFailure = unproven;
    }
    if (!(error instanceof RealmError)) {
      throw makeRealmError(PORT_FAILURE_CODE);
    }
    return this.machine.snapshot();
  }

  // Removes a survivor that hydration could not bring up. A start still in flight is waited for first, so
  // the removal never races it (F1). The removal runs under the teardown bound. Returns null when the
  // removal is proven, and the typed code of its failure when it is not. Never throws.
  private async removeSurvivor(containerId: string, start: PendingStart | null): Promise<ErrorCode | null> {
    try {
      if (start !== null) {
        await withTimeout(start.settled, this.teardownBound(), "REALM_STOPPING");
      }
      await this.teardownCall(this.deps.exec.destroy(containerId, this.sandboxName()));
      return null;
    } catch (error: unknown) {
      return portFailureCode(error);
    }
  }

  // Moves a session to error for a failed port call. A RealmError keeps its code as the
  // reason and returns the snapshot; any other failure is refused as OPENSHELL_START_FAILED,
  // the same rule create follows.
  private enterError(error: unknown): StateSnapshot {
    // A stop or destroy took the session while the probe was in flight. It owns the outcome, so
    // this failure is not recorded, and the snapshot the teardown left is returned (F4).
    if (!this.isInService()) {
      return this.machine.snapshot();
    }
    if (!(error instanceof RealmError)) {
      this.machine.transition("error", PORT_FAILURE_CODE);
      this.writeState("error");
      throw makeRealmError(PORT_FAILURE_CODE);
    }
    this.machine.transition("error", error.code);
    // The snapshot reason stays the error code, so a denial the failure
    // carried travels in the epoch-keyed record instead: a received denial
    // proves the gateway answered. The literal is not in the error catalogue,
    // so the comparison runs on the untyped cause — the same cast the exec
    // boundary uses (src/runtime/session-execution.ts).
    if ((error.causeCode as string | undefined) === IDENTITY_DENIED) {
      this.lastDenialEpoch = this.lifeEpoch;
    }
    this.writeState("error");
    return this.machine.snapshot();
  }

  // The identity-denial cause of the probe failure that moved the session to
  // error, when that failure carried it and no newer startup, stop or destroy
  // has run since. The health loop feeds it to the refresh dispatch input.
  // Otherwise null: a causeless failure routes exactly as today.
  denialCause(): typeof IDENTITY_DENIED | null {
    return this.lastDenialEpoch === this.lifeEpoch ? IDENTITY_DENIED : null;
  }

  // Admits the recorded identity denial into the dispatch input: a denial the
  // failed probe carried proves the gateway answered, so the classifier sees a
  // refresh. Takes and clears the record — one denial admits one dispatch —
  // leaving a caller-supplied denial and the other signals untouched.
  private withDenial(input: ClassifyProbeFailureInput): ClassifyProbeFailureInput {
    if (this.lastDenialEpoch !== this.lifeEpoch) {
      return input;
    }
    this.lastDenialEpoch = null;
    if (input.denialCode === IDENTITY_DENIED) {
      return input;
    }
    return { ...input, gatewayAnswers: true, denialCode: IDENTITY_DENIED };
  }

  // Swaps the session's container after the refresh() gate admitted it: the
  // classifier said "refresh" and the knob is on. Runs under the session start
  // lock. From error the session moves through connecting to active, reusing
  // the stale-container recovery and the create/start internals. From active it
  // first leaves service with the denial as the reason, so tools fail closed
  // for the whole swap. A connecting session already has a startup that owns
  // it, so the snapshot is returned and nothing is issued.
  //
  // The workspace is never re-resolved, re-canonicalized, or re-bound: the
  // swap reuses the pinned root the session was bound under and the held
  // cross-process binding. The generation counter advances by exactly one on
  // success; intermediate persists keep the stored generation.
  private async refreshHeld(correlationId: string): Promise<StateSnapshot> {
    const { state } = this.machine.snapshot();
    if (state === "stopping") {
      throw makeRealmError("REALM_STOPPING");
    }
    if (state === "connecting") {
      return this.machine.snapshot();
    }
    const record = this.deps.store.load(this.deps.sessionId);
    if (record === null || state === "unbound") {
      throw makeRealmError("REALM_UNBOUND");
    }
    if (state === "active") {
      this.machine.transition("error", IDENTITY_DENIED);
      this.writeState("error");
    }
    this.auditRefreshBegin(correlationId);
    let outcome: AuditOutcome = "REALM_STOPPING"; // Kept when a stop or destroy overtakes the refresh.
    const realmId = record.realmId;
    // The pinned root the session was bound under: reused as is, never
    // re-resolved from the workspace string (FS-02, refresh contract).
    const root = this.deps.pinnedRoot;
    const priorGeneration = record.generation ?? 0;
    const deadline = performance.now() + this.deps.policy.startupBudgetMs;
    this.lifeEpoch += 1;
    const epoch = this.lifeEpoch;
    this.machine.transition("connecting", "refreshing container");
    // The container this refresh currently owns, mirroring createHeld: updated
    // the moment a port call settles, before any write or deadline check that
    // can throw, so failRefresh records the live container.
    const current: { id: string | null } = { id: record.containerId ?? null };
    const issued: { start: PendingStart | null } = { start: null };
    try {
      if (this.recoveryDestroy !== null) {
        await this.awaitRecoveryDestroy(deadline);
        if (!this.ownsStartup(epoch)) {
          return this.machine.snapshot();
        }
      }
      this.checkDeadline(deadline);
      this.persist(realmId, root, current.id, this.machine.snapshot().state);
      this.checkDeadline(deadline);
      let startedId: string;
      if (current.id === null) {
        const created = await this.createContainer(realmId, root, deadline, current, epoch, undefined, undefined);
        if (created === null) {
          return this.machine.snapshot();
        }
        startedId = created;
      } else {
        const replacement = await this.recoverStaleContainer(current.id, realmId, root, deadline, current, epoch, undefined, undefined);
        if (replacement === null) {
          return this.machine.snapshot();
        }
        startedId = replacement;
      }
      // The failed swap is attributable: the connecting-to-active transition
      // carries the identity-denial cause (design recoveredCode rule).
      this.machine.holdRecoveredCode(IDENTITY_DENIED_CAUSE);
      const start = this.issueStart(startedId);
      issued.start = start;
      await withTimeout(
        start.started,
        Math.max(0, deadline - performance.now()),
        "STARTUP_BUDGET_EXCEEDED",
      );
      if (!this.ownsStartup(epoch)) {
        // A stop began while start was in flight. Its teardown waits for the
        // start and stops the container once the start settles (F1).
        return this.machine.snapshot();
      }
      // The record is written as active with the advanced generation before the
      // in-memory transition commits, so memory and record agree.
      this.persist(realmId, root, current.id, "active", undefined, undefined, priorGeneration + 1);
      this.machine.transition("active", "container running");
      outcome = "ok";
    } catch (error: unknown) {
      // A start the budget gave up on is still in flight. adoptStart keeps its
      // outcome, unless a stop is in progress, which reclaims that start itself.
      if (
        issued.start !== null &&
        error instanceof RealmError &&
        error.code === "STARTUP_BUDGET_EXCEEDED" &&
        this.machine.snapshot().state !== "stopping"
      ) {
        this.adoptStart(issued.start);
      }
      outcome = error instanceof RealmError ? error.code : PORT_FAILURE_CODE;
      return this.failRefresh(error, realmId, root, current.id, epoch);
    } finally {
      this.auditRefreshEnd(correlationId, outcome);
    }
    return this.machine.snapshot();
  }

  // Disposes of a failed refresh, as failCreate does for a create. A stop,
  // destroy, or newer create that began during the swap owns the session, so
  // this refresh changes no state and keeps its port failure for the next
  // destroy. Otherwise the session moves to error with the port's code and the
  // failed swap stays attributable: the error entry carries the
  // identity-denial cause, and a raw failure throws with it.
  private failRefresh(
    error: unknown,
    realmId: string,
    root: PinnedRoot,
    containerId: string | null,
    epoch: number,
  ): StateSnapshot {
    if (!this.ownsStartup(epoch)) {
      if (error instanceof RealmError && error.code === "REALM_STOPPING") {
        throw error;
      }
      if (portFailureCode(error) !== "STARTUP_BUDGET_EXCEEDED") this.orphanFailure = portFailureCode(error);
      return this.machine.snapshot();
    }
    this.machine.holdRecoveredCode(IDENTITY_DENIED_CAUSE);
    this.machine.transition("error", portFailureCode(error));
    this.persist(realmId, root, containerId, this.machine.snapshot().state);
    if (!(error instanceof RealmError)) {
      throw makeRealmError(PORT_FAILURE_CODE, IDENTITY_DENIED_CAUSE);
    }
    return this.machine.snapshot();
  }

  // Moves to stopping and records it. A session already stopping stays there, so a repeated
  // stop or destroy resumes it instead of failing.
  private enterStopping(): void {
    if (this.machine.snapshot().state === "stopping") {
      return;
    }
    this.lifeEpoch += 1;
    this.machine.transition("stopping", STOPPING_REASON);
    this.writeState();
  }

  // Stops the container and reclaims what a teardown owns. The parts run under the teardown bound and are awaited
  // together, and a failure of any throws REALM_STOPPING. exec.stop is not held back: stop() must reach it in the
  // same tick, as the Phase 2 idempotency contract requires. A create still pending when teardown starts is
  // reclaimed in the same way (C1, C2), and so is a start still in flight, whose container is stopped once the
  // start settles (F1).
  private async teardownContainer(
    containerId: string | null,
    pending: PendingCreate | null,
  ): Promise<void> {
    const stopped = this.stopContainer(containerId);
    const reclaimed = pending === null ? Promise.resolve() : this.reclaimPendingCreate(pending);
    const started = [...this.pendingStarts].map((start) => this.reclaimPendingStart(start));
    await Promise.all([stopped, reclaimed, ...started]);
  }

  // The sandbox name the realm gives this session. Every stop and destroy passes it, so the session-execution port can
  // delete the session's sandbox without an in-memory name.
  private sandboxName(): string {
    return realmSandboxName(this.deps.sessionId);
  }

  // Stops the container within the teardown bound. A session with no container has nothing
  // running to stop. A failure throws REALM_STOPPING, and the caller leaves the session in
  // stopping.
  private async stopContainer(containerId: string | null): Promise<void> {
    if (containerId === null) {
      return;
    }
    await this.teardownCall(this.deps.exec.stop(containerId, this.sandboxName()));
  }

  // Issues the port create and waits for it within the startup budget. Sets current.id to the new
  // container the moment the port create settles, before the record write or the deadline check can
  // throw, so failCreate never overwrites a live container with a stale id. Returns null when a
  // stop took the create over (nothing is persisted then). The id is recorded before the caller
  // starts it.
  private async createContainer(
    realmId: string,
    root: PinnedRoot,
    deadline: number,
    current: { id: string | null },
    epoch: number,
    graphId?: string,
    tenancy?: Tenancy,
  ): Promise<string | null> {
    const pending = this.issueCreate(root);
    let created: { readonly containerId: string };
    try {
      created = await withTimeout(
        pending.created,
        Math.max(0, deadline - performance.now()),
        "STARTUP_BUDGET_EXCEEDED",
      );
    } catch (error: unknown) {
      // This create gives up at its budget, so a container the port produces later is destroyed.
      // A stop that already took the pending create owns that container instead. A port failure is
      // not adopted: its call has settled, and the error goes to the caller's catch, the one place
      // that calls failCreate.
      const owned = this.takePendingCreate();
      if (
        owned !== null &&
        error instanceof RealmError &&
        error.code === "STARTUP_BUDGET_EXCEEDED"
      ) {
        this.adoptOrphan(owned);
      }
      throw error;
    }
    this.takePendingCreate();
    if (!this.ownsStartup(epoch)) {
      // A stop took the create over while it was pending, and it destroys the container this
      // create produced.
      return null;
    }
    current.id = created.containerId;
    this.persist(realmId, root, created.containerId, this.machine.snapshot().state, graphId, tenancy);
    this.checkDeadline(deadline);
    return created.containerId;
  }

  // Waits for a recovery destroy that an earlier create gave up on, within the remaining startup
  // budget, so a new startup never overtakes a destroy that is still running: that destroy removes
  // the gateway sandbox by name and would remove a replacement. No pending destroy: returns at once.
  private async awaitRecoveryDestroy(deadline: number): Promise<void> {
    const pending = this.recoveryDestroy;
    if (pending === null) {
      return;
    }
    await withTimeout(
      pending,
      Math.max(0, deadline - performance.now()),
      "STARTUP_BUDGET_EXCEEDED",
    );
  }

  // TD-04: the recorded container failed to start with OPENSHELL_START_FAILED (it is gone or not
  // running), so it is destroyed within the remaining budget (destroying a gone container is
  // success), the cleared record is written before the new create (RT-07), and one new container
  // is created. Returns null when a stop took over. A destroy failure throws its own code and the
  // old id stays recorded. current.id becomes null the moment the destroy succeeds, and the new id
  // as soon as the create settles. The destroy is tracked until it settles, even when the budget
  // gives up on it, and the next startup waits for it (awaitRecoveryDestroy).
  private async recoverStaleContainer(
    staleId: string,
    realmId: string,
    root: PinnedRoot,
    deadline: number,
    current: { id: string | null },
    epoch: number,
    graphId?: string,
    tenancy?: Tenancy,
  ): Promise<string | null> {
    if (this.recoveryDestroy !== null) {
      await this.awaitRecoveryDestroy(deadline);
      if (!this.ownsStartup(epoch)) {
        return null;
      }
    }
    const call = this.deps.exec.destroy(staleId, this.sandboxName());
    this.trackRecoveryDestroy(call);
    await withTimeout(call, Math.max(0, deadline - performance.now()), "STARTUP_BUDGET_EXCEEDED");
    current.id = null;
    if (!this.ownsStartup(epoch)) {
      return null;
    }
    this.checkDeadline(deadline);
    this.persist(realmId, root, null, this.machine.snapshot().state, graphId, tenancy);
    this.checkDeadline(deadline);
    return this.createContainer(realmId, root, deadline, current, epoch, graphId, tenancy);
  }

  // Holds later startups back until this destroy, and any already pending, has settled.
  private trackRecoveryDestroy(destroy: Promise<unknown>): void {
    const tracked: Promise<void> = Promise.allSettled([this.recoveryDestroy, destroy]).then(() => {
      if (this.recoveryDestroy === tracked) this.recoveryDestroy = null;
    });
    this.recoveryDestroy = tracked;
  }

  // Issues the port create for a startup that has no container yet. The attempt number lets an
  // abandoned create tell that a newer create started after it (C2).
  private issueCreate(root: PinnedRoot): PendingCreate {
    this.createAttempts += 1;
    const pending: PendingCreate = {
      attempt: this.createAttempts,
      created: this.deps.exec.create({
        idempotencyKey: this.deps.sessionId,
        workspaceRoot: root.realPath,
      }),
    };
    this.pendingCreate = pending;
    return pending;
  }

  // Issues the port start for a container and tracks it until it settles (F1). The settled promise
  // never rejects, so the tracking adds no unhandled rejection.
  private issueStart(containerId: string): PendingStart {
    const started = this.deps.exec.start(containerId, this.sandboxName());
    const settled = started.then(
      () => null,
      (error: unknown) => portFailureCode(error),
    );
    const pending: PendingStart = { containerId, started, settled };
    this.pendingStarts.add(pending);
    // Leaves the in-flight set as soon as the port call settles. This reaction is registered before any caller waits on
    // started, so a caller that resumes sees the start already gone.
    const forget = (): void => {
      this.pendingStarts.delete(pending);
    };
    void started.then(forget, forget);
    return pending;
  }

  // Takes the pending create, or returns null when another owner already took it. The create
  // that issued it takes it when the port call settles or gives up. A stop or destroy takes it
  // when it arrives while the call is pending. Exactly one owner ever holds it (C1).
  private takePendingCreate(): PendingCreate | null {
    const pending = this.pendingCreate;
    this.pendingCreate = null;
    return pending;
  }

  // Reclaims a pending create for a stop or destroy. It waits for the port call under the
  // teardown bound, then destroys the container the call produced. A call that fails produced
  // nothing. If the bound expires first, the container is left to adoptOrphan and the expiry is
  // REALM_STOPPING.
  private async reclaimPendingCreate(pending: PendingCreate): Promise<void> {
    let containerId: string | null;
    try {
      containerId = await withTimeout(
        pending.created.then(
          (created) => created.containerId,
          (error: unknown) => {
            // The stop took this create over, so it reports nothing. Its failure is kept here.
            this.orphanFailure = portFailureCode(error);
            return null;
          },
        ),
        this.teardownBound(),
        "REALM_STOPPING",
      );
    } catch (error: unknown) {
      this.adoptOrphan(pending);
      throw error;
    }
    if (containerId !== null) {
      await this.destroyUnrecorded(containerId);
    }
  }

  // Waits, within the teardown bound, for a port start that is still in flight, then stops the
  // container the start left running (F1). A start that outlives the bound is handed to the
  // background, and the expiry is REALM_STOPPING.
  private async reclaimPendingStart(start: PendingStart): Promise<void> {
    let failure: ErrorCode | null;
    try {
      failure = await withTimeout(start.settled, this.teardownBound(), "REALM_STOPPING");
    } catch (error: unknown) {
      this.adoptStart(start);
      throw error;
    }
    if (failure !== null) {
      // The stop took this start over, so it reports nothing. Its failure is kept here.
      this.orphanFailure = failure;
    }
    await this.stopStarted(start.containerId);
  }

  // Stops a container that a start left running. When the stop fails, the container is destroyed
  // instead, and the record forgets it, so no later start targets a container that is gone (F1).
  // The stop failure is recovered by that destroy. A destroy failure propagates to the caller with
  // the stop failure as its cause.
  private async stopStarted(containerId: string): Promise<void> {
    try {
      await this.teardownCall(this.deps.exec.stop(containerId, this.sandboxName()));
    } catch (stopError: unknown) {
      try {
        await this.teardownCall(this.deps.exec.destroy(containerId, this.sandboxName()));
      } catch (destroyError: unknown) {
        // The fallback destroy failed too, so both errors are kept: the destroy error is thrown, and
        // the stop error is its cause.
        throw makeRealmError(portFailureCode(destroyError), portFailureCode(stopError));
      }
      this.forgetContainer(containerId);
    }
  }

  // Clears the record's containerId when it names the given container.
  private forgetContainer(containerId: string): void {
    const loaded = this.deps.store.loadWithHash(this.deps.sessionId);
    if (loaded.record !== null && loaded.record.containerId === containerId) {
      this.deps.store.save({ ...loaded.record, containerId: null }, loaded.sha256);
    }
  }

  // Hands a start that outlived the teardown bound to the background. Once it settles, its
  // container is stopped, but only while the session is still stopping. A failure is not lost:
  // the record keeps the containerId, and the next destroy retries that container (see adopt).
  private adoptStart(start: PendingStart): void {
    this.pendingStarts.delete(start);
    this.adopt(
      start.settled.then(async (failure) => {
        if (failure !== null) {
          this.orphanFailure = failure;
        }
        if (this.machine.snapshot().state === "stopping") {
          await this.stopStarted(start.containerId);
        }
      }),
    );
  }

  // Tracks background teardown work that outlived its caller. The work leaves the set when it
  // settles. A failure does not reject: it is kept in orphanFailure, so no rejection goes unhandled,
  // and destroy reports it as the cause of its own error (see destroyRecorded).
  private adopt(background: Promise<void>): void {
    const tracked: Promise<void> = background.then(
      () => {
        this.orphans.delete(tracked);
      },
      (error: unknown) => {
        this.orphans.delete(tracked);
        this.orphanFailure = error instanceof RealmError ? error.code : "REALM_STOPPING";
      },
    );
    this.orphans.add(tracked);
  }

  // Waits, within the teardown bound, for every adopted create and start that is still unresolved
  // (F2). Expiry throws REALM_STOPPING and the record is kept, so a repeated destroy waits again.
  private async settleOrphans(): Promise<void> {
    if (this.orphans.size === 0) {
      return;
    }
    await withTimeout(
      Promise.all([...this.orphans]).then(() => undefined),
      this.teardownBound(),
      "REALM_STOPPING",
    );
  }

  // Only the active state takes a probe outcome (F4).
  private isInService(): boolean {
    const { state } = this.machine.snapshot();
    return state === "active";
  }

  // Destroys a container that no record names yet. A failed destroy keeps the id in the record
  // when the record names no container, so the next stop or destroy reaches it. The failure is
  // rethrown.
  private async destroyUnrecorded(containerId: string): Promise<void> {
    try {
      await this.teardownCall(this.deps.exec.destroy(containerId, this.sandboxName()));
    } catch (error: unknown) {
      this.recordContainerIfEmpty(containerId);
      throw error;
    }
  }

  // Hands a container that an abandoned create produces to a background destroy (C2). It is
  // destroyed once, when the port call resolves. A call that rejects produced no container, so it
  // leaves nothing to destroy, and its failure is kept as a typed code. The raw error is never kept,
  // because it may hold a secret. After a newer create, the id is only remembered for destroy: a destroy now could
  // remove that create's sandbox by name. A failed background destroy is recorded by destroyUnrecorded and kept by adopt.
  private adoptOrphan(pending: PendingCreate): void {
    this.adopt(
      pending.created.then(
        async (created) => {
          if (pending.attempt === this.createAttempts) {
            await this.destroyUnrecorded(created.containerId);
          } else {
            this.supersededContainerId = created.containerId;
          }
        },
        (error: unknown) => {
          throw makeRealmError(portFailureCode(error));
        },
      ),
    );
  }

  // Writes containerId into the record when the record names no container. A record that already
  // names one is kept as it is.
  private recordContainerIfEmpty(containerId: string): void {
    const loaded = this.deps.store.loadWithHash(this.deps.sessionId);
    if (loaded.record !== null && loaded.record.containerId === null) {
      this.deps.store.save({ ...loaded.record, containerId }, loaded.sha256);
    }
  }

  // The teardown bound for this controller: the injected value, or TEARDOWN_TIMEOUT_MS.
  private teardownBound(): number {
    return this.deps.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
  }

  // Runs one teardown port call within the teardown bound (D-28). Expiry throws
  // REALM_STOPPING. A RealmError from the port keeps its code; any other failure is also
  // reported as REALM_STOPPING, so a raw port error never escapes teardown.
  private async teardownCall(call: Promise<void>): Promise<void> {
    try {
      await withTimeout(call, this.teardownBound(), "REALM_STOPPING");
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        throw error;
      }
      throw makeRealmError("REALM_STOPPING");
    }
  }

  // Writes the record with the current state, keeping its identity and containerId. A
  // session with no record has nothing that survives a restart, so nothing is written.
  private writeState(state: StateSnapshot["state"] = this.machine.snapshot().state): void {
    const loaded = this.deps.store.loadWithHash(this.deps.sessionId);
    if (loaded.record === null) {
      return;
    }
    this.deps.store.save({ ...loaded.record, state }, loaded.sha256);
  }

  // Writes the record with the current state. The record is the only place the
  // containerId survives a restart, so every change of it goes through here.
  private persist(realmId: string, root: PinnedRoot, containerId: string | null, state: StateSnapshot["state"] = this.machine.snapshot().state, graphId?: string, tenancy?: Tenancy, generation?: number): void {
    // A create that carries no graphId keeps the stored binding, so hydrate and start
    // paths preserve an already-stored graphId rather than dropping it. The same rule
    // holds for tenancy (R3) and for generation: only a successful refresh passes
    // a generation, so intermediate persists keep the stored count.
    const loaded = this.deps.store.loadWithHash(this.deps.sessionId);
    const stored = loaded.record;
    const effective = graphId ?? stored?.graphId;
    const effectiveTenancy = tenancy ?? stored?.tenancy;
    const effectiveGeneration = generation ?? stored?.generation;
    // Every session record carries its isolation tier (v19.0, FAB-01..03); a hand-built policy
    // without the key resolves to the workspace tier, as a validated policy does.
    const record = {
      realmId,
      sessionId: this.deps.sessionId,
      ...(effective === undefined ? {} : { graphId: effective }),
      ...(effectiveTenancy === undefined ? {} : { tenancy: effectiveTenancy }),
      workspaceRoot: root.realPath,
      state,
      controlSocketPath: controlSocketPath(this.deps.store.stateDir),
      containerId,
      ...(effectiveGeneration === undefined ? {} : { generation: effectiveGeneration }),
      isolationTier: isolationPolicyOf(this.deps.policy).tier,
    };
    this.deps.store.save(record, loaded.sha256);
  }

  // The audit lines of the session-refresh lifecycle (session-refresh contract):
  // refresh.begin opens the swap with the refresh correlation id, refresh.end
  // closes it with the catalogue outcome. Both carry the correlation id, so the
  // pair joins.
  private auditRefreshBegin(correlationId: string): void {
    appendAudit(this.deps.store.stateDir, {
      sessionId: this.deps.sessionId,
      tool: "refresh.begin",
      outcome: "ok",
      phase: "admission",
      correlationId,
    });
  }

  private auditRefreshEnd(correlationId: string, outcome: AuditOutcome): void {
    appendAudit(this.deps.store.stateDir, {
      sessionId: this.deps.sessionId,
      tool: "refresh.end",
      outcome,
      phase: "result",
      correlationId,
    });
  }
}
