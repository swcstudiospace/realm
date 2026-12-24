// Startup reconcile (SPE-51270): the daemon-side recovery driver for a session that a restart
// stranded in error with no container. The reap deletes unbound records by design and keeps
// bound ones (CBIND), restoration was delegated to clients, and each client up makes exactly
// one create attempt — so a create that fails while the gateway is transiently down strands
// the session in { state: "error", containerId: null } forever: SessionHealth probes only
// active sessions, and its reattach hydrates a recorded container id, which is null here.
// This driver closes that gap. It runs controller.create — the identical path an up takes,
// with the same capability, pin and confinement checks — and changes no state itself: every
// transition goes through the controller's state machine.
//
// A flight never runs while an operation holds the session lock (an up that hit the failure reports its own): the
// trigger and the seed are skipped, and a flight waiting out a backoff ends when an operation takes the session.
//
// Two triggers: the startup seed (the reap's kept records, and adopted sessions whose
// hydration failed, handed over by runStartupMaintenance) and any later transition of the
// session to error while its record names no container. One flight per session: concurrent
// triggers share it, as concurrent revives do in SessionHealth. A flight retries only the
// transient start-failure class, with the bounded backoff of its policy; any other code is
// terminal on first sight. Every flight is accounted: a reconcile.begin / reconcile.end
// audit pair, attempt and result metrics, and a daemon log line — reconcile.recovered, or
// reconcile.exhausted naming the final code. Exhaustion leaves the record in error with the
// last failure as its reason: a named failure, never a silent strand.

import { randomUUID } from "node:crypto";
import type { AuditEntryInput, AuditOutcome } from "../audit/log.js";
import type { SessionRecord } from "../contract/validate.js";
import type { ErrorCode } from "../core/errors.js";
import type { EventEmitter } from "../events/emitter.js";
import type { Metrics } from "../observe/metrics.js";
import type { Logger } from "../observe/logger.js";
import type { RealmHandle } from "../realm/compose.js";
import { catalogueCode, codeOf } from "./sessions.js";

// The failure codes a reconcile flight retries: the transient start-failure class. A create
// that fails with one of these met a gateway, engine or budget that was not ready yet; the
// same create can succeed once it is. Every other code (a policy, schema, pin or workspace
// refusal) is a property of the request, not of the moment, and is terminal on first sight.
const RECONCILE_RETRYABLE_CODES: readonly ErrorCode[] = [
  "OPENSHELL_START_FAILED",
  "STARTUP_BUDGET_EXCEEDED",
  "PODMAN_MACHINE_DOWN",
];

// How many seed flights runStartupMaintenance's handover drives at once: the hydration
// bound's value, for the same reason (each flight is a container create against one engine).
const RECONCILE_SEED_CONCURRENCY = 4;

export interface SessionReconcilePolicy {
  // The waits before each retry, in milliseconds: delaysMs[i] is waited after the i-th
  // failed attempt, so a flight makes at most delaysMs.length + 1 create attempts.
  readonly delaysMs: readonly number[];
  // The wait itself. Tests inject one that records and resolves at once; production waits
  // on an unref'd timer, so a reconcile never keeps the daemon alive.
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SessionReconcilerOptions {
  readonly sessionId: string;
  readonly handle: RealmHandle;
  readonly metrics: Metrics;
  readonly logger: Logger;
  // True once the daemon is stopping: a flight then starts no new attempt.
  readonly isStopping: () => boolean;
  // True while an operation (an up, a down, a tool call) holds the session's lock. That operation owns the session's
  // outcome and reports its own failure, so a flight neither starts nor retries under it. Absent, no operation is
  // ever in flight.
  readonly operationInFlight?: ((sessionId: string) => boolean) | undefined;
  // The session's record as the store holds it now, or null when the session is gone.
  readonly loadRecord: () => SessionRecord | null;
  // The audit seam: the daemon binds the state directory, so a flight writes its
  // reconcile.begin and reconcile.end lines into the session's audit file. Absent, a
  // flight writes no audit lines; its metrics and log lines still record it.
  readonly appendAudit?: ((entry: AuditEntryInput) => void) | undefined;
  // The events fabric's emitter (E19): a finished flight is emitted as realm.reconcile.completed under the flight's correlation
  // id, the one its audit pair carries. Absent, no event is emitted.
  readonly events?: EventEmitter | undefined;
  // Absent, the reconciler is inert: transitions are observed for no purpose and no
  // flight ever runs (the pre-SPE-51270 behaviour, kept for handles built without one).
  readonly policy: SessionReconcilePolicy | undefined;
}

// How one reconcile flight ended: the session recovered, or it stayed in error with this
// final failure code.
export type ReconcileOutcome = { readonly ok: true } | { readonly ok: false; readonly code: ErrorCode };

// The outcome of one startup handover: how many seeded sessions recovered, how many did
// not, and the final code of each that did not, in seed order.
export interface ReconcileSeedOutcome {
  readonly recovered: number;
  readonly failed: number;
  readonly failureCodes: readonly ErrorCode[];
  // The failure of each session counted in failed, in seed order: its id beside its final code. A flight failure names
  // itself in its log line and audit pair; a handover failure (the session reconciler could not be produced, so no
  // flight ran) is named only here, so the startup report can name it per session.
  readonly failures: readonly { readonly sessionId: string; readonly code: ErrorCode }[];
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

// The reconcile driver of one session. Built with the session's entry (as SessionHealth
// is), subscribed to the controller's event bus for the session's life, and disposed when
// the session is torn down.
export class SessionReconciler {
  readonly #options: SessionReconcilerOptions;
  readonly #unsubscribe: () => void;
  #disposed = false;
  // The flight in flight, or null. Concurrent triggers share one flight: a second caller
  // gets the first call's run, as concurrent revives do in SessionHealth.
  #flight: Promise<ReconcileOutcome> | null = null;

  constructor(options: SessionReconcilerOptions) {
    this.#options = options;
    this.#unsubscribe = options.handle.controller.events.subscribe((event) => {
      if (event.type !== "state.transition" || event.to !== "error" || this.#disposed || this.#options.policy === undefined) {
        return;
      }
      // Only the containerless class is this driver's: a session whose record names a
      // container is the hydration / reattach / refresh class, and is left to them.
      const record = this.#options.loadRecord();
      if (record === null || record.containerId !== null) {
        return;
      }
      void this.reconcile();
    });
  }

  dispose(): void {
    this.#disposed = true;
    this.#unsubscribe();
  }

  // Runs one reconcile flight for the session, or joins the flight already running. The
  // promise never rejects: a flight that cannot run, or that fails, resolves with its
  // outcome. With no policy, or for a session that is already active or has no record,
  // nothing runs and nothing is recorded — the outcome just says so.
  reconcile(): Promise<ReconcileOutcome> {
    if (this.#flight !== null) {
      return this.#flight;
    }
    if (this.#operationHeld()) {
      // An operation holds the session lock: a create here would race it and re-create under the up that hit the
      // failure, hiding that up's own failure. No flight, no audit pair, no retry budget spent.
      this.#options.logger.info("reconcile.skipped", { sessionId: this.#options.sessionId, reason: "operation-in-flight" });
      return Promise.resolve({ ok: false, code: "LOCK_CONFLICT" });
    }
    const run = this.#run();
    this.#flight = run;
    void run.then(
      () => {
        if (this.#flight === run) {
          this.#flight = null;
        }
      },
      () => {
        if (this.#flight === run) {
          this.#flight = null;
        }
      },
    );
    return run;
  }

  #operationHeld(): boolean {
    return this.#options.operationInFlight?.(this.#options.sessionId) === true;
  }

  async #run(): Promise<ReconcileOutcome> {
    const { handle, metrics, logger, sessionId } = this.#options;
    const policy = this.#options.policy;
    if (policy === undefined || this.#disposed) {
      return { ok: false, code: "REALM_NOT_ACTIVE" };
    }
    if (handle.controller.snapshot().state === "active") {
      return { ok: true };
    }
    if (this.#options.loadRecord() === null) {
      return { ok: false, code: "REALM_UNBOUND" };
    }
    const correlationId = randomUUID();
    metrics.recordReconcileAttempt();
    let began = false;
    let resultRecorded = false;
    let endWritten = false;
    let attempts = 0;
    try {
      this.#auditReconcile("reconcile.begin", "ok", correlationId);
      began = true;
      const outcome = await this.#attempts(policy, (count) => {
        attempts = count;
      });
      metrics.recordReconcileResult(outcome.ok ? "success" : "failure");
      resultRecorded = true;
      this.#auditReconcile("reconcile.end", outcome.ok ? "ok" : outcome.code, correlationId);
      endWritten = true;
      if (outcome.ok) {
        logger.info("reconcile.recovered", { sessionId, attempts });
      } else {
        logger.warn("reconcile.exhausted", { sessionId, attempts, code: outcome.code });
      }
      this.#emitCompleted(outcome, attempts, correlationId);
      return outcome;
    } catch (error: unknown) {
      const code = codeOf(error);
      if (!resultRecorded) {
        metrics.recordReconcileResult("failure");
      }
      if (began && !endWritten) {
        try {
          this.#auditReconcile("reconcile.end", code, correlationId);
        } catch {
          // The audit seam must not throw; the failure is already recorded above.
        }
      }
      logger.warn("reconcile.exhausted", { sessionId, attempts, code });
      this.#emitCompleted({ ok: false, code }, attempts, correlationId);
      return { ok: false, code };
    }
  }

  // The attempts of one flight: create, then — while the failure is in the transient class
  // and a delay remains — wait the delay and create again. Resolves ok at the first attempt
  // that leaves the session active. A session that leaves error for any other state (a
  // client up recovered it, a stop or destroy took it), a record that is gone, a stopping
  // daemon or a disposed reconciler ends the flight where it stands.
  async #attempts(policy: SessionReconcilePolicy, countAttempts: (count: number) => void): Promise<ReconcileOutcome> {
    const { handle } = this.#options;
    const sleep = policy.sleep ?? defaultSleep;
    let lastCode: ErrorCode | undefined;
    for (let attempt = 0; attempt <= policy.delaysMs.length; attempt += 1) {
      if (attempt > 0) {
        const delay = policy.delaysMs[attempt - 1];
        if (delay === undefined) {
          break;
        }
        await sleep(delay);
      }
      if (this.#disposed || this.#options.isStopping()) {
        return { ok: false, code: lastCode ?? "REALM_STOPPING" };
      }
      if (attempt > 0 && this.#operationHeld()) {
        // A client operation took the session during the backoff: it owns the outcome from here.
        return { ok: false, code: lastCode ?? "LOCK_CONFLICT" };
      }
      const record = this.#options.loadRecord();
      if (record === null) {
        return { ok: false, code: lastCode ?? "REALM_UNBOUND" };
      }
      const before = handle.controller.snapshot().state;
      if (before === "active") {
        return { ok: true };
      }
      if (before !== "error" && before !== "connecting" && before !== "unbound") {
        // Stopping, or taken by a destroy: the flight's work is over either way.
        return { ok: false, code: lastCode ?? "REALM_STOPPING" };
      }
      countAttempts(attempt + 1);
      let code: ErrorCode | undefined;
      try {
        const snapshot = await handle.controller.create(record.workspaceRoot);
        if (snapshot.state === "active") {
          return { ok: true };
        }
        if (snapshot.state === "connecting") {
          // Another create holds the start; it is not this flight's failure. Keep the
          // last code and let the backoff schedule re-check.
          code = lastCode;
          if (code === undefined) {
            continue;
          }
        } else if (snapshot.state !== "error") {
          const terminalCode: ErrorCode = snapshot.state === "stopping" ? "REALM_STOPPING" : "REALM_UNBOUND";
          return { ok: false, code: lastCode ?? terminalCode };
        } else {
          code = catalogueCode(snapshot.reason);
        }
      } catch (error: unknown) {
        code = codeOf(error);
      }
      lastCode = code ?? lastCode;
      if (code === undefined) {
        // A failure with no catalogue code cannot be classified as transient; retrying
        // it on the transient schedule would be a guess. It is terminal.
        return { ok: false, code: "SCHEMA_INVALID" };
      }
      if (!RECONCILE_RETRYABLE_CODES.includes(code)) {
        return { ok: false, code };
      }
    }
    return { ok: false, code: lastCode ?? "LOCK_CONFLICT" };
  }

  // The finished flight as an event: its outcome, the final failure code when it failed, and the attempts it made.
  #emitCompleted(outcome: ReconcileOutcome, attempts: number, correlationId: string): void {
    this.#options.events?.emit({
      name: "realm.reconcile.completed",
      sessionId: this.#options.sessionId,
      correlationId,
      payload: outcome.ok ? { outcome: "success", attempts } : { outcome: "failure", code: outcome.code, attempts },
    });
  }

  // One line of the reconcile audit pair (SPE-51270), mirroring the revive pair in
  // SessionHealth: reconcile.begin opens with phase admission, reconcile.end closes with
  // phase result, and both carry the flight's correlation id so the pair joins. An
  // unbound seam writes nothing.
  #auditReconcile(tool: "reconcile.begin" | "reconcile.end", outcome: AuditOutcome, correlationId: string): void {
    this.#options.appendAudit?.({
      sessionId: this.#options.sessionId,
      tool,
      outcome,
      phase: tool === "reconcile.begin" ? "admission" : "result",
      correlationId,
    });
  }
}

// Drives the startup seed: one reconcile flight per seeded session, a bounded number at
// a time (RECONCILE_SEED_CONCURRENCY), and resolves with the aggregate outcome the
// startup report carries. A session with no reconciler (its entry could not be built)
// counts as failed with SCHEMA_INVALID: the seed was handed over and not recovered.
export async function runReconcileSeeds(
  sessionIds: readonly string[],
  reconcilerOf: (sessionId: string) => SessionReconciler | undefined,
): Promise<ReconcileSeedOutcome> {
  let next = 0;
  // One outcome slot per seed, filled as its flight settles: the aggregate reports the
  // failure codes in seed order, not in the order concurrent flights happened to finish.
  const outcomes: (ReconcileOutcome | undefined)[] = sessionIds.map(() => undefined);
  const worker = async (): Promise<void> => {
    for (let index = next; sessionIds[index] !== undefined; index = next) {
      next += 1;
      const sessionId = sessionIds[index];
      if (sessionId === undefined) {
        break;
      }
      // The handover itself can fail for one session (its entry cannot be built from its stored pin): that session
      // counts failed with the handover's own code, and the remaining seeds are still driven.
      try {
        const reconciler = reconcilerOf(sessionId);
        outcomes[index] =
          reconciler === undefined ? { ok: false, code: "SCHEMA_INVALID" } : await reconciler.reconcile();
      } catch (error: unknown) {
        outcomes[index] = { ok: false, code: codeOf(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_SEED_CONCURRENCY, sessionIds.length) }, worker));
  let recovered = 0;
  const failureCodes: ErrorCode[] = [];
  const failures: { sessionId: string; code: ErrorCode }[] = [];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome !== undefined && outcome.ok) {
      recovered += 1;
    } else {
      const code = outcome === undefined ? "SCHEMA_INVALID" : outcome.code;
      failureCodes.push(code);
      const sessionId = sessionIds[index];
      if (sessionId !== undefined) {
        failures.push({ sessionId, code });
      }
    }
  }
  return { recovered, failed: failureCodes.length, failureCodes, failures };
}
