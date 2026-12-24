// Per-project sessions of the daemon (Phase 18, MULTI-02, MULTI-03, MULTI-06). The daemon holds one SessionEntry per admitted
// project, keyed by session id. resolveSelection is the one place that binds, verifies and derives a project's identity for
// the daemon. withSessionLock serializes the admission and the teardown of one id, in process, FIFO. reserveAdmission and
// settleFailedCreate keep the admission ledger in step with the registry and with the containers. SessionHealth is the health
// loop of one session (RT-04, N1).

import { randomUUID } from "node:crypto";
import type { AuditEntryInput, AuditOutcome } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { ERROR_CODES, type ErrorCode, makeRealmError, RealmError } from "../core/errors.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../core/lifecycle-contract.js";
import { INITIAL_REASON, type StateSnapshot } from "../core/state-machine.js";
import { bindWorkspaceUnderPolicy, isInsideRoot, type PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { classifyProbeFailure, IDENTITY_DENIED, type ClassifyProbeFailureInput, type DenialCode } from "../lifecycle/refresh-classify.js";
import { PROBE_FAILED_REASON, type Metrics } from "../observe/metrics.js";
import type { Logger } from "../observe/logger.js";
import type { RealmHandle } from "../realm/compose.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { SessionStore } from "../session/store.js";
import { removeWorkspaceEntry } from "../session/workspace-registry.js";
import type { AdmissionLedger } from "./admission.js";
import type { ControlSelection } from "./channel.js";

// The period of the health probe of an active session (RT-04, owner ruling N1). A runner that exited while the session is
// active is reported by the probe as AGENTOS_CRASH_LOOP, and the session moves to error.
export const HEALTH_PROBE_INTERVAL_MS = 10_000;

// The heartbeat cadence of the health loop (liveness contract, n2-1): one heartbeat is emitted per
// HEARTBEAT_PROBE_CADENCE consecutive healthy probes. At the 10 s probe period this is one heartbeat a
// minute: frequent enough that liveness is provable from the daemon log alone, rare enough to stay a
// heartbeat and not become a second probe log.
export const HEARTBEAT_PROBE_CADENCE = 6;

// Slack on a request's own bound, for the daemon's reply and the socket round trip (CONTROL_TIMEOUT_MS is the client bound).
export const DAEMON_REPLY_ALLOWANCE_MS = 5_000;

// The lock wait an up may spend queued behind another request for the same id: its client bound, less two probes (the probe
// and the create's own probe budget) and the reply allowance. With the defaults this is 215 s.
export function upLockWaitMs(upClientMs: number, probeTimeoutMs: number, replyAllowanceMs: number): number {
  return upClientMs - 2 * probeTimeoutMs - replyAllowanceMs;
}

// The lock wait a down may spend queued: its client bound less the reply allowance. With the defaults this is 70 s.
export function downLockWaitMs(downClientMs: number, replyAllowanceMs: number): number {
  return downClientMs - replyAllowanceMs;
}

// One admitted project. The handle is that project's own controller, dispatcher and lock table; the pinned root is the
// directory the session was admitted for.
export interface SessionEntry {
  readonly sessionId: string;
  readonly pinned: PinnedRoot;
  readonly handle: RealmHandle;
  readonly health: SessionHealth;
}

// The admitted projects of one daemon, keyed by session id.
export class SessionRegistry {
  readonly #entries = new Map<string, SessionEntry>();

  get(sessionId: string): SessionEntry | undefined {
    return this.#entries.get(sessionId);
  }

  set(sessionId: string, entry: SessionEntry): void {
    this.#entries.set(sessionId, entry);
  }

  delete(sessionId: string): void {
    this.#entries.delete(sessionId);
  }

  values(): IterableIterator<SessionEntry> {
    return this.#entries.values();
  }

  get size(): number {
    return this.#entries.size;
  }
}

export interface ResolveSelectionInput {
  readonly selection: ControlSelection;
  readonly policy: Policy;
  // The configured workspace root, bound once. Every admitted workspace must lie inside it (equality is accepted).
  readonly ceiling: PinnedRoot;
  readonly registry: SessionRegistry;
}

export interface ResolvedSelection {
  readonly sessionId: string;
  readonly pinned: PinnedRoot;
  readonly entry: SessionEntry | null;
}

// Binds, verifies and derives the identity of the project a selection names. An admitted session is checked against its
// pinned directory: a renamed or swapped pin is POLICY_DENIED caused by SANDBOX_NAME_IN_USE (the session id is the
// sandbox-name derivation of its workspace). An unknown session is bound under the policy roots and the
// configured workspace root, and its id must be the one the selection names (SCHEMA_INVALID otherwise). No runtime I/O.
export function resolveSelection(input: ResolveSelectionInput): ResolvedSelection {
  const { selection, policy, ceiling, registry } = input;
  const entry = registry.get(selection.sessionId);
  if (entry !== undefined) {
    const pinned = verifyPinnedAt(entry.pinned, selection.workspaceRoot);
    if (sessionIdOfWorkspace(entry.pinned.realPath) !== selection.sessionId) {
      throw makeRealmError("POLICY_DENIED", "SANDBOX_NAME_IN_USE");
    }
    return { sessionId: selection.sessionId, pinned, entry };
  }
  const pinned = bindWorkspaceUnderPolicy(policy.workspaceRoots, selection.workspaceRoot);
  if (!isInsideRoot(ceiling, pinned.realPath)) {
    throw makeRealmError("POLICY_DENIED", "PATH_ESCAPE");
  }
  const sessionId = sessionIdOfWorkspace(pinned.realPath);
  if (sessionId !== selection.sessionId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { sessionId, pinned, entry: null };
}

// The waiters of each held session id, in arrival order. A key is present while the id's lock is held.
const queues = new Map<string, Array<() => void>>();

// True while another request holds the lock of the id. A request that finds it held is a waiter.
export function isSessionLockHeld(sessionId: string): boolean {
  return queues.has(sessionId);
}

// Runs fn under the in-process lock of the session id. A request that finds the lock free runs at once. Otherwise it queues:
// when its own timer fires before the grant, it leaves the queue and rejects with TOOL_TIMEOUT, and fn never runs. The timer is
// cleared at the grant. The lock is released when fn settles, and the next waiter is granted synchronously.
export function withSessionLock<T>(sessionId: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  const waiting = queues.get(sessionId);
  if (waiting === undefined) {
    queues.set(sessionId, []);
    return runHeld(sessionId, fn);
  }
  return new Promise<T>((resolve, reject) => {
    const grant = (): void => {
      clearTimeout(timer);
      resolve(runHeld(sessionId, fn));
    };
    const timer = setTimeout(() => {
      const queue = queues.get(sessionId);
      const index = queue?.indexOf(grant) ?? -1;
      if (queue !== undefined && index >= 0) {
        queue.splice(index, 1);
        reject(makeRealmError("TOOL_TIMEOUT"));
      }
    }, waitMs);
    waiting.push(grant);
  });
}

async function runHeld<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    releaseHeld(sessionId);
  }
}

function releaseHeld(sessionId: string): void {
  const next = queues.get(sessionId)?.shift();
  if (next === undefined) {
    queues.delete(sessionId);
    return;
  }
  next();
}

// Reserves the session's slot and reports whether this call created the reservation: true only when the id was not committed
// before the call. The reservation is synchronous and is the only path to AdmissionLedger.reserve.
export function reserveAdmission(ledger: AdmissionLedger, sessionId: string): boolean {
  const committed = ledger.isCommitted(sessionId);
  ledger.reserve(sessionId);
  return !committed;
}

// Settles a create that failed after the handle existed. A reservation this request holds stays as unproven when a container may
// exist (the handle is not unbound) or a record names the id; the entry stays registered. Otherwise no container exists, so the
// reservation is released and the entry and its workspace entry are removed, and the result is true: the caller releases what
// else it holds for the session. A reservation this request did not create is left as it is.
export function settleFailedCreate(
  ledger: AdmissionLedger,
  registry: SessionRegistry,
  stateDir: string,
  sessionId: string,
  handle: RealmHandle,
  fresh: boolean,
): boolean {
  if (!fresh) {
    return false;
  }
  const containerMayExist = handle.controller.snapshot().state !== "unbound";
  if (containerMayExist || new SessionStore(stateDir).load(sessionId) !== null) {
    ledger.markUnproven(sessionId);
    return false;
  }
  ledger.release(sessionId);
  registry.get(sessionId)?.health.dispose();
  registry.delete(sessionId);
  removeWorkspaceEntry(stateDir, sessionId);
  return true;
}

// The snapshot of a session with no entry: unbound, with the daemon's initial reason and the clock's time.
export function unboundSnapshot(clock: () => Date): StateSnapshot {
  return { state: "unbound", reason: INITIAL_REASON, lastTransitionAt: clock().toISOString(), contractVersion: LIFECYCLE_CONTRACT_VERSION };
}

// The catalogue code of an error, or INTERNAL_ERROR for an error that is not a RealmError.
export function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "INTERNAL_ERROR";
}
// The catalogue cause code of an error, when it carried one. A non-catalogue cause (the identity-denial
// literal) is omitted, so no free string can reach a log line: only catalogue codes are logged.
export function catalogueCauseOf(error: unknown): ErrorCode | undefined {
  if (!(error instanceof RealmError)) {
    return undefined;
  }
  const cause: unknown = error.causeCode;
  return typeof cause === "string" ? catalogueCode(cause) : undefined;
}

// The reason as a catalogue code, when it is one.
export function catalogueCode(reason: string): ErrorCode | undefined {
  for (const code of ERROR_CODES) {
    if (code === reason) {
      return code;
    }
  }
  return undefined;
}

export interface SessionHealthOptions {
  readonly sessionId: string;
  readonly handle: RealmHandle;
  readonly metrics: Metrics;
  readonly logger: Logger;
  // True once the daemon is stopping: a tick then probes nothing.
  readonly isStopping: () => boolean;
  // Observer for a probe that threw. It must not throw.
  readonly onProbeFailure: ((code: ErrorCode) => void) | undefined;
  // The correlation id of the up that last reached this session's create, or undefined before any up. Read at each transition.
  readonly upIdOf: (sessionId: string) => string | undefined;
  // When set, a probe that moves the session to error is followed by a bounded number of restart attempts, which start the AgentOS
  // runner again against the session's recorded container (the hydration path); once a failed attempt has removed that container,
  // the next one starts the session again, which creates it. A driver
  // restart restarts each adopted sandbox's container and ends its runner, so a healthy daemon re-launches the runner instead of leaving
  // the project disconnected until a retry. Absent, a probe failure is terminal until an explicit retry (owner ruling N1).
  readonly reattach: SessionReattachPolicy | undefined;
  // The session-refresh dispatch (session-refresh contract). The daemon builds it from the loaded policy: sessionRefresh
  // carries the typed knob, refresh swaps the container through controller.refresh. Only sessionRefresh === "on" enables
  // the path; absent, or any other value, keeps a probe failure on the existing reattach path only, with no refresh call,
  // no refresh audit and no refresh metrics.
  readonly refresh?: SessionRefreshPolicy | undefined;
  // The audit seam of the revive lifecycle (liveness contract, n2-1): the daemon binds the state directory,
  // so a revive writes its revive.begin and revive.end lines into the session's audit file, joining on the
  // revive correlation id as the refresh pair does. Absent, a revive writes no audit lines (the pre-contract
  // reattach behavior); its metrics and log lines still record it.
  readonly appendAudit?: ((entry: AuditEntryInput) => void) | undefined;
  // Observer of each liveness probe result of this session (Realm 20 E12): true for a healthy probe, false for one that failed or
  // threw. It feeds the probe-success health SLI. It must not throw.
  readonly onProbe?: ((ok: boolean) => void) | undefined;
}

// The session-refresh dispatch of one session's health loop (session-refresh contract). The typed knob gates the entire
// dispatch: only the explicit "on" enables it, so off or absent behaves exactly as today.
export interface SessionRefreshPolicy {
  readonly sessionRefresh: Policy["sessionRefresh"];
  readonly refresh: (input: ClassifyProbeFailureInput) => Promise<StateSnapshot>;
}

// Builds the classifier input from a probe that moved the session to error. The probe outcome is unhealthy only for the
// controller's own unhealthy reason; any other reason leaves it unknown. The gateway is known to answer when it issued
// the refusal itself (the denial literal as the reason, or the denial the failed probe carried: a received denial proves
// the gateway answered). Every other failure leaves it unknown, and the daemon holds no sandbox-listing signal, so
// listing is always unknown. Unknown signals resolve to "transient", never to a destructive action, so only a denial
// reaches the "refresh" verdict.
export function refreshInputOfSnapshot(snapshot: StateSnapshot, denialCode?: DenialCode | null): ClassifyProbeFailureInput {
  const denied = snapshot.reason === IDENTITY_DENIED || denialCode === IDENTITY_DENIED;
  return {
    probeOutcome: snapshot.reason === PROBE_FAILED_REASON ? "unhealthy" : null,
    gatewayAnswers: denied ? true : null,
    denialCode: denied ? IDENTITY_DENIED : (catalogueCode(snapshot.reason) ?? null),
  };
}

// Builds the classifier input from a probe that threw out of the controller. Only a denial cause (the exec boundary's
// refusal with IDENTITY_DENIED as its cause) marks the gateway as answering with a refusal; every other throw leaves
// the signals unknown and resolves to "transient".
export function refreshInputOfThrown(error: unknown): ClassifyProbeFailureInput {
  const denied = error instanceof RealmError && (error.causeCode as string | undefined) === IDENTITY_DENIED;
  return {
    probeOutcome: null,
    gatewayAnswers: denied ? true : null,
    denialCode: denied ? IDENTITY_DENIED : codeOf(error),
  };
}

// The bounded re-attach a health loop runs after a probe failure: how many attempts, the delay unit between them, the wait, and the
// restart itself, which resolves with the session's snapshot afterwards and rejects with the code that refused it.
export interface SessionReattachPolicy {
  readonly attempts: number;
  readonly delayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly restart: () => Promise<StateSnapshot>;
}

// The health loop of one session. It runs while the session is active, so a dead runner never keeps a truthful-looking label.
// An event that puts the session in service arms the timer unless one is already armed, and any event that leaves service
// clears it. A tick probes through the controller, which
// owns the transition to error. Ticks never overlap. The timer is unref'd, so it never keeps the process alive. dispose() stops
// the timer and removes the lifecycle subscription, and is called when the session is torn down.
export class SessionHealth {
  readonly #options: SessionHealthOptions;
  readonly #unsubscribe: () => void;
  #timer: NodeJS.Timeout | undefined;
  #probing = false;
  // Consecutive healthy probes since the last failed probe or heartbeat (liveness contract, n2-1).
  #healthyProbes = 0;
  // The revive in flight, or null. Concurrent revives share one flight: a second caller gets the
  // first call's run, as concurrent refreshes do in the controller.
  #reviveInFlight: Promise<void> | null = null;

  constructor(options: SessionHealthOptions) {
    this.#options = options;
    this.#unsubscribe = options.handle.controller.events.subscribe((event) => {
      if (event.type !== "state.transition") {
        return;
      }
      this.#options.metrics.recordTransition(event.from, event.to);
      // The reason is free text, so only a catalogue code is taken from it.
      const code = catalogueCode(event.reason);
      const upId = this.#options.upIdOf(this.#options.sessionId);
      this.#options.logger.info("lifecycle.transition", {
        from: event.from,
        to: event.to,
        ...(code === undefined ? {} : { code }),
        ...(event.recoveredCode === undefined ? {} : { recoveredCode: event.recoveredCode }),
        ...(upId === undefined ? {} : { upId }),
        sessionId: this.#options.sessionId,
      });
      if (event.to === "active") {
        if (this.#timer === undefined) {
          this.#start();
        }
      } else {
        this.#stop();
      }
    });
  }

  dispose(): void {
    this.#unsubscribe();
    this.#stop();
  }

  #start(): void {
    this.#stop();
    this.#timer = setInterval(() => {
      void this.#tick();
    }, HEALTH_PROBE_INTERVAL_MS);
    this.#timer.unref();
  }

  #stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  // True only when the typed policy knob explicitly opts into session refresh. Off or absent keeps today's behavior
  // exactly: the dispatch below never runs, so no refresh is classified, called, audited or counted.
  get #refreshEnabled(): boolean {
    return this.#options.refresh?.sessionRefresh === "on";
  }

  async #tick(): Promise<void> {
    const { handle, metrics, logger, sessionId } = this.#options;
    const { state } = handle.controller.snapshot();
    if (this.#probing || this.#options.isStopping() || state !== "active") {
      return;
    }
    this.#probing = true;
    try {
      const snapshot = await handle.controller.probe();
      if (snapshot.state === "error") {
        this.#healthyProbes = 0;
        this.#options.onProbe?.(false);
        const code = catalogueCode(snapshot.reason);
        if (code !== undefined) {
          metrics.recordHealthProbeFailure(code);
        } else if (snapshot.reason === PROBE_FAILED_REASON) {
          metrics.recordHealthProbeFailure(snapshot.reason);
        }
        logger.warn("health.probe_failed", {
          ...(code === undefined ? { reason: snapshot.reason } : { code }),
          sessionId,
        });
        if (this.#refreshEnabled) {
          await this.#dispatchAfterFailure(refreshInputOfSnapshot(snapshot, handle.controller.denialCause()));
        } else {
          await this.#revive(code);
        }
      } else {
        this.#options.onProbe?.(true);
        this.#heartbeat(snapshot);
      }
    } catch (error: unknown) {
      this.#healthyProbes = 0;
      this.#options.onProbe?.(false);
      const code = codeOf(error);
      const causeCode = catalogueCauseOf(error);
      metrics.recordHealthProbeFailure(code);
      logger.warn("health.probe_failed", { code, ...(causeCode === undefined ? {} : { causeCode }), sessionId });
      this.#options.onProbeFailure?.(code);
      if (this.#refreshEnabled) {
        await this.#dispatchThrown(error);
      }
    } finally {
      this.#probing = false;
    }
  }

  // Routes a probe failure that moved the session to error. A "refresh" verdict swaps the container through
  // controller.refresh (which re-checks the knob and the verdict, so a hydrate or transient input stays a no-op there);
  // any other verdict keeps the bounded revive, with its policy, attempts and delays untouched.
  async #dispatchAfterFailure(input: ClassifyProbeFailureInput): Promise<void> {
    if (classifyProbeFailure(input) === "refresh") {
      await this.#refresh(input);
      return;
    }
    const initial = input.denialCode;
    await this.#revive(initial !== null && initial !== undefined && initial !== IDENTITY_DENIED ? initial : undefined);
  }

  // Routes a probe that threw out of the controller. Only a "refresh" verdict acts, swapping the container. Any other
  // verdict keeps today's behavior: the failure is already logged and reported above, and no reattach runs here.
  async #dispatchThrown(error: unknown): Promise<void> {
    const input = refreshInputOfThrown(error);
    if (classifyProbeFailure(input) === "refresh") {
      await this.#refresh(input);
    }
  }

  // Swaps the session's container after a refresh verdict, recording the attempt around the call and its outcome after:
  // success when the session left error, failure when it is still in error or the call threw. A session that already
  // left error, or a stopping daemon, runs nothing and records nothing. A failed refresh does not fall back to reattach:
  // the swap owns the outcome.
  async #refresh(input: ClassifyProbeFailureInput): Promise<void> {
    const { handle, metrics, logger, sessionId } = this.#options;
    const dispatch = this.#options.refresh?.refresh;
    if (dispatch === undefined || this.#options.isStopping() || handle.controller.snapshot().state !== "error") {
      return;
    }
    metrics.recordRefreshAttempt();
    try {
      const snapshot = await dispatch(input);
      metrics.recordRefreshResult(snapshot.state === "error" ? "failure" : "success");
      logger.info("health.refresh", { state: snapshot.state, sessionId });
    } catch (error: unknown) {
      metrics.recordRefreshResult("failure");
      logger.warn("health.refresh_failed", { code: codeOf(error), sessionId });
    }
  }

  // The heartbeat of one session (liveness contract, n2-1). A healthy probe proves the two layers it
  // crosses: the driver transport answered and the runner answered healthy against the session's
  // recorded container. One heartbeat per HEARTBEAT_PROBE_CADENCE consecutive healthy probes records
  // that proof in the daemon log and the metrics, so a session's liveness — and the moment it stops —
  // is readable from the log alone, with timestamps, without a probe line every ten seconds.
  #heartbeat(snapshot: StateSnapshot): void {
    this.#healthyProbes += 1;
    if (this.#healthyProbes % HEARTBEAT_PROBE_CADENCE !== 0) {
      return;
    }
    const { metrics, logger, sessionId } = this.#options;
    metrics.recordHeartbeat();
    logger.info("health.heartbeat", {
      sessionId,
      state: snapshot.state,
      probes: this.#healthyProbes,
      transport: "answers",
      runner: "answers",
    });
    this.#healthyProbes = 0;
  }

  // Revives the session after a probe moved it to error (liveness contract, n2-1): the bounded
  // reattach, promoted to a named lifecycle. restart() starts the runner against the recorded
  // container, so a revive reuses the project container and re-establishes the connection; a new
  // container is created only when a failed attempt removed the recorded one. Concurrent revives share one
  // flight, as concurrent refreshes do. While the session is in error a tool call refuses
  // REALM_NOT_ACTIVE (retryable), so a revive never runs concurrently with an exec: the state
  // itself serializes them. initialCode is the probe failure's catalogue code, when it has one;
  // it seeds the outcome the revive.end line carries if no attempt produces a code of its own.
  async #revive(initialCode: ErrorCode | undefined): Promise<void> {
    if (this.#reviveInFlight !== null) {
      return this.#reviveInFlight;
    }
    const run = this.#reviveRun(initialCode);
    this.#reviveInFlight = run;
    void run.then(
      () => {
        if (this.#reviveInFlight === run) {
          this.#reviveInFlight = null;
        }
      },
      () => {
        if (this.#reviveInFlight === run) {
          this.#reviveInFlight = null;
        }
      },
    );
    return run;
  }

  // One revive run. A session with no reattach policy, a stopping daemon, or a session that
  // already left error runs nothing and records nothing, as the refresh dispatch does. A begun
  // revive always closes its accounting: attempt and result metrics, and the revive.begin /
  // revive.end audit pair when the audit seam is bound.
  async #reviveRun(initialCode: ErrorCode | undefined): Promise<void> {
    const policy = this.#options.reattach;
    const { handle, metrics, logger, sessionId } = this.#options;
    if (policy === undefined || this.#options.isStopping() || handle.controller.snapshot().state !== "error") {
      return;
    }
    const correlationId = randomUUID();
    metrics.recordReviveAttempt();
    let began = false;
    let resultRecorded = false;
    let endWritten = false;
    try {
      this.#auditRevive("revive.begin", "ok", correlationId);
      began = true;
      const outcome = (await this.#reviveAttempts(policy, initialCode)) ?? initialCode;
      if (outcome === undefined) {
        metrics.recordReviveResult("failure");
        resultRecorded = true;
        this.#auditRevive("revive.end", "AUDIT_OUTCOME_UNKNOWN", correlationId);
        endWritten = true;
        logger.warn("health.revive_failed", { sessionId });
        return;
      }
      metrics.recordReviveResult(outcome === "ok" ? "success" : "failure");
      resultRecorded = true;
      this.#auditRevive("revive.end", outcome, correlationId);
      endWritten = true;
      logger.info("health.revive", { state: handle.controller.snapshot().state, sessionId });
    } catch (error: unknown) {
      if (!resultRecorded) {
        metrics.recordReviveResult("failure");
      }
      if (began && !endWritten) {
        try {
          this.#auditRevive("revive.end", codeOf(error), correlationId);
        } catch {
          // The audit seam must not throw; the original failure is already recorded above.
        }
      }
      logger.warn("health.revive_failed", { code: codeOf(error), sessionId });
    }
  }

  // The attempts of one revive: runs policy.restart() up to policy.attempts times, waiting
  // policy.delayMs times the attempt number before each, and stops at the first attempt that
  // leaves the error state, when the daemon is stopping, or when another call has already moved
  // the session on. Returns the outcome the revive.end line carries: "ok" when the session left
  // error, otherwise the last catalogue code an attempt or the closing snapshot produced.
  async #reviveAttempts(policy: SessionReattachPolicy, initialCode: ErrorCode | undefined): Promise<AuditOutcome | undefined> {
    const { handle, logger, sessionId } = this.#options;
    let lastCode: ErrorCode | undefined = initialCode;
    for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
      await policy.sleep(policy.delayMs * attempt);
      if (this.#options.isStopping() || handle.controller.snapshot().state !== "error") {
        break;
      }
      try {
        const snapshot = await policy.restart();
        logger.info("health.reattach", { attempt, state: snapshot.state, sessionId });
        if (snapshot.state !== "error") {
          return "ok";
        }
        lastCode = catalogueCode(snapshot.reason) ?? lastCode;
      } catch (error: unknown) {
        lastCode = codeOf(error);
        logger.warn("health.reattach_failed", { attempt, code: lastCode, sessionId });
      }
    }
    if (handle.controller.snapshot().state !== "error") {
      return "ok";
    }
    return lastCode ?? catalogueCode(handle.controller.snapshot().reason) ?? initialCode;
  }

  // One line of the revive audit pair (liveness contract, n2-1), mirroring the refresh pair in
  // the controller: revive.begin opens with phase admission, revive.end closes with phase result,
  // and both carry the revive correlation id so the pair joins. An unbound seam writes nothing.
  #auditRevive(tool: "revive.begin" | "revive.end", outcome: AuditOutcome, correlationId: string): void {
    this.#options.appendAudit?.({
      sessionId: this.#options.sessionId,
      tool,
      outcome,
      phase: tool === "revive.begin" ? "admission" : "result",
      correlationId,
    });
  }
}
