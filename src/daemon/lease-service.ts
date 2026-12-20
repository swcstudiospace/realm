// The session lease service (Realm 20, E5, SPE-51389): one live driver per sandbox, under a heartbeated lease with a
// fencing token (src/core/lease-contract.ts), and wedged sessions detected and reaped as a service.
//
// - guard: every mutating call the daemon admits for a session (a mutating tool call, a rollback replay) is checked against
//   the session's lease before it runs. A stale or missing token is refused with a typed code and one audit line, and the
//   call writes nothing. A session that was never leased is unaffected; a store that cannot be read refuses (fail closed).
// - control: the `lease` control method (acquire, renew, release, status) over the same store.
// - tick: the wedge detector. A session whose lease heartbeat is overdue beyond wedgeAfterMs AND whose runner does not
//   answer a probe is fenced (the counter advances, so every token the old driver holds is stale), then reaped through the
//   daemon's own destroy seam (the lifecycle controller's destroy, whose transitions the lifecycle contract judges), and a
//   self-verifying reap receipt is written to the session's audit chain and kept for status.
//
// The service reads no environment and owns no teardown path: the reap seam, the session list, the clock and the audit writer
// arrive in its options, so the daemon and the tests drive the same code.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { requiredCapability } from "../capability/admit.js";
import type { CapabilityPrincipal } from "../capability/gate.js";
import type { LeasePolicy } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import {
  isFencingToken,
  isLeaseHolder,
  issueReapReceipt,
  LEASE_CONTRACT_VERSION,
  leaseViewOf,
  type LeaseGrant,
  type LeaseRecord,
  type LeaseView,
  type ReapReceipt,
} from "../core/lease-contract.js";
import type { State } from "../core/states.js";
import { withTimeout } from "../core/timeout.js";
import { TEARDOWN_TIMEOUT_MS } from "../lifecycle/bounds.js";
import type { LifecycleController } from "../lifecycle/controller.js";
import type { EventEmitter } from "../events/emitter.js";
import { emitLeaseFenced, emitLeaseReaped } from "../events/lifecycle-events.js";
import type { Logger } from "../observe/logger.js";
import type { Metrics } from "../observe/metrics.js";
import { LeaseStore, type FenceOutcome, type LeaseRecovery, type MonotonicSource } from "../session/lease.js";
import type { CallLease } from "../tools/dispatch.js";

// The most a runner probe may take before the runner counts as unresponsive. The controller's own probe is bounded by the
// startup budget (up to 200 s), far too long for a detector that must not stall its tick on a wedged runner.
const WEDGE_PROBE_TIMEOUT_MS = 10_000;
// The slack on the teardown bound a reap may take: the controller's teardown bound plus the session lock wait.
const REAP_TIMEOUT_MS = TEARDOWN_TIMEOUT_MS + 30_000;
// Reap attempts per session before the detector stops retrying and leaves the fenced session to an operator (realm down).
const MAX_REAP_ATTEMPTS = 3;
// The shortest tick: a policy may set a short heartbeat, and a detector that spins is no service.
const MIN_TICK_MS = 250;
// The least an exec bounded by its lease may run: a lease about to expire still lets a call that was admitted run to a deadline the
// runner and its in-sandbox watchdog can meet.
const MIN_BOUNDED_EXEC_MS = 1_000;

// The capabilities a mutating call needs. Reads, listings, knowledge lookups, status and retry never mutate a session, and an
// unmapped call is refused by the dispatcher before it could run, so none of them is fenced.
const NON_MUTATING: readonly string[] = ["fs.read", "fs.list", "knowledge.read", "daemon.attach", "none", "unmapped"];

// One lease control request, parsed.
type LeaseRequest =
  | { readonly op: "status" }
  | { readonly op: "recover" }
  | { readonly op: "acquire"; readonly holder: string }
  | { readonly op: "renew" | "release"; readonly holder: string; readonly token: number };

// What the lease control method replies.
export type LeaseControlResult =
  | { readonly op: "status"; readonly lease: LeaseView }
  | { readonly op: "acquire" | "renew"; readonly grant: LeaseGrant }
  | { readonly op: "release"; readonly released: true }
  | ({ readonly op: "recover" } & LeaseRecovery);

// Parses the params of a lease control request: the channel has already checked the key set of the op, so this checks the
// shapes. Every refusal is SCHEMA_INVALID.
function parseLeaseRequest(params: unknown): LeaseRequest {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const op: unknown = Reflect.getOwnPropertyDescriptor(params, "op")?.value;
  const holder: unknown = Reflect.getOwnPropertyDescriptor(params, "holder")?.value;
  const token: unknown = Reflect.getOwnPropertyDescriptor(params, "token")?.value;
  if (op === "status") {
    return { op };
  }
  if (op === "recover") {
    return { op };
  }
  if (op === "acquire" && isLeaseHolder(holder)) {
    return { op, holder };
  }
  if ((op === "renew" || op === "release") && isLeaseHolder(holder) && isFencingToken(token)) {
    return { op, holder, token };
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// What one tick did to one session that was a candidate. responsive: the heartbeat was overdue but the runner answered, so
// nothing was done. reaped: fenced, destroyed and receipted. reap-failed: fenced, but the reap or the fence failed this tick
// (retried next tick, up to the bound). abandoned: the bound was reached; the session stays fenced for an operator.
export interface WedgeOutcome {
  readonly sessionId: string;
  readonly action: "responsive" | "reaped" | "reap-failed" | "abandoned";
  readonly receipt?: ReapReceipt;
}

// The part of a live session the detector needs: its id and the two controller reads.
export interface LeaseSession {
  readonly sessionId: string;
  readonly handle: { readonly controller: Pick<LifecycleController, "snapshot" | "probe"> };
}

export interface LeaseServiceOptions {
  readonly stateDir: string;
  readonly policy: LeasePolicy;
  readonly clock: () => Date;
  // The monotonic source lease expiry and wedge age are measured on (a wall clock can step). Production passes one; absent, they are
  // measured on the wall clock.
  readonly monotonic?: MonotonicSource;
  readonly logger: Logger;
  readonly metrics: Pick<Metrics, "recordLease">;
  // The events fabric's emitter (E19): a fence and a reap are emitted beside their audit line and metric. Absent, none is emitted.
  readonly events?: Pick<EventEmitter, "emit">;
  // The live sessions, read at each tick.
  readonly sessions: () => Iterable<LeaseSession>;
  // The daemon's destroy of one session under its session lock: the existing controller seam, never a second teardown path.
  readonly reap: (sessionId: string) => Promise<void>;
  // True once the daemon is stopping: a tick then does nothing.
  readonly isStopping: () => boolean;
  // Told of each wedge fence (a held lease overdue past wedgeAfterMs over an unresponsive runner), once per wedge: the health
  // monitor's wedge SLI. It must not throw.
  readonly onWedge?: (sessionId: string) => void;
  // True for a session whose lease must outlive the session's own stop and start: a member of an active loop crew (E13), whose
  // lease is issued and ended by the crew service, because a handoff snapshots the workspace while the sandbox is stopped. Absent,
  // no lease is retained.
  readonly retainsLease?: (sessionId: string) => boolean;
  // Test seams. Production passes none.
  readonly store?: LeaseStore;
  readonly audit?: (stateDir: string, entry: AuditEntryInput) => void;
  readonly probeTimeoutMs?: number;
  readonly reapTimeoutMs?: number;
  readonly tickMs?: number;
  readonly maxReapAttempts?: number;
}

// One mutating call about to run for a session.
export interface FenceGuardInput {
  readonly sessionId: string;
  // The raw tool object, or one naming the operation (a rollback replay).
  readonly tool: unknown;
  // The fencing token the caller presented, if any.
  readonly fence: number | undefined;
  readonly correlationId?: string;
  // The verified attribution of the call (its capability token's host, key id and did), when the gate verified one: the
  // reject line carries it, so a refused stale driver is tied to a verified host (FF-L-7). Absent for a call with no token.
  readonly principal?: CapabilityPrincipal;
}

export interface LeaseService {
  // Throws the typed refusal (LEASE_HELD, LEASE_STALE_TOKEN, SESSION_FENCED or LEASE_STORE_FAILED) when a mutating call may
  // not run, after writing one audit line; returns when it may, with the lease the call was admitted under: the dispatcher
  // asks it again before a queued exec runs and bounds the exec by what the lease has left (FF-L-8). Calls that do not mutate,
  // and every call while the policy mode is off, return at once with no lease.
  guard(input: FenceGuardInput): CallLease | undefined;
  // The lease control method for one session. live is whether the session has a running entry: acquire, renew and release
  // need one, status does not.
  control(input: { readonly sessionId: string; readonly live: boolean; readonly params: unknown }): LeaseControlResult;
  // The additive member of a status reply: { lease } when the mode is on and the session has a lease or a reap receipt, else {}.
  statusFragment(sessionId: string): { readonly lease?: LeaseView };
  // The session's life ended (down, a reap, a fresh admission): its lease is cleared, unless the session is a member of an active
  // loop crew (retainsLease), whose lease stays until the crew's own handoff or dissolve ends it. A store failure is logged,
  // never thrown, so a teardown is not blocked by the lease store.
  sessionEnded(sessionId: string): void;
  // One pass of the wedge detector over the live sessions. Never throws.
  tick(): Promise<readonly WedgeOutcome[]>;
  // Arms the detector's timer when a live session already has a lease (one that survived a daemon restart); an acquire arms it
  // too, and the last lease's end disarms it. Idempotent.
  start(): void;
  // Stops the detector's timer. Idempotent.
  stop(): void;
}

function toolNameOf(tool: unknown): string {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    return "unknown";
  }
  return Object.keys(tool)[0] ?? "unknown";
}

function leaseCodeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "LEASE_STORE_FAILED";
}

export function createLeaseService(options: LeaseServiceOptions): LeaseService {
  const { stateDir, policy, clock, logger, metrics } = options;
  const store = options.store ?? new LeaseStore(stateDir, clock, options.monotonic);
  const audit = options.audit ?? appendAudit;
  const probeTimeoutMs = options.probeTimeoutMs ?? WEDGE_PROBE_TIMEOUT_MS;
  const reapTimeoutMs = options.reapTimeoutMs ?? REAP_TIMEOUT_MS;
  const maxReapAttempts = options.maxReapAttempts ?? MAX_REAP_ATTEMPTS;
  const tickMs = options.tickMs ?? Math.max(MIN_TICK_MS, Math.floor(Math.min(policy.heartbeatMs, policy.wedgeAfterMs / 4)));
  const enabled = policy.mode === "enforce";
  // Records of a store older than the seal (FF-L-10) are sealed once here, so a lease in force across the upgrade stays readable;
  // a failure is logged, and the unsealed record is then refused LEASE_STORE_FAILED until `realm lease recover`.
  if (enabled) {
    try {
      const sealed = store.sealLegacy();
      if (sealed > 0) {
        logger.info("lease.records_sealed", { sealed });
      }
    } catch (error: unknown) {
      logger.warn("lease.seal_failed", { code: leaseCodeOf(error) });
    }
  }
  // Reap attempts per session, in memory: a restart gives each fenced session a fresh set of attempts.
  const attempts = new Map<string, number>();
  let ticking = false;
  let timer: NodeJS.Timeout | undefined;

  const unreadableView = (): LeaseView => ({
    mode: policy.mode,
    state: "unreadable",
    ttlMs: policy.ttlMs,
    heartbeatMs: policy.heartbeatMs,
    wedgeAfterMs: policy.wedgeAfterMs,
  });

  const viewOf = (sessionId: string): LeaseView | undefined => {
    if (!enabled) {
      return undefined;
    }
    try {
      const state = store.read(sessionId);
      const reap = store.readReap(sessionId);
      if (state === null && reap === null) {
        return undefined;
      }
      return leaseViewOf(state, policy, store.nowMsFor(state?.lease ?? null), reap ?? undefined);
    } catch (error: unknown) {
      logger.warn("lease.store_unreadable", { sessionId, code: leaseCodeOf(error) });
      return unreadableView();
    }
  };

  // One line of the lease audit trail: a lease operation or a refusal, with the verified principal when there is one. A line that
  // cannot be written is logged: the refusal or the operation stands whether or not its line landed.
  const auditLease = (sessionId: string, tool: string, outcome: "ok" | ErrorCode, path: string, extra: Partial<AuditEntryInput> = {}): void => {
    try {
      audit(stateDir, { sessionId, tool, outcome, phase: "result", path, ...extra });
    } catch (auditError: unknown) {
      logger.error("lease.audit_failed", { sessionId, tool, code: leaseCodeOf(auditError) });
    }
  };

  const check = (input: FenceGuardInput): void => {
    try {
      store.check(input.sessionId, input.fence);
    } catch (error: unknown) {
      const code = leaseCodeOf(error);
      const tool = toolNameOf(input.tool);
      metrics.recordLease("rejected");
      logger.warn("lease.rejected", { sessionId: input.sessionId, tool, code });
      auditLease(input.sessionId, "lease.reject", code, `tool:${tool}`, {
        ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
        ...(input.principal === undefined
          ? {}
          : { host: input.principal.host, kid: input.principal.kid, ...(input.principal.did === undefined ? {} : { did: input.principal.did }) }),
      });
      throw error instanceof RealmError ? error : makeRealmError(code);
    }
  };

  // What the lease has left, for bounding an exec: undefined when the session has no held lease (or its record cannot be read, which
  // the next check refuses).
  const remainingMs = (sessionId: string): number | undefined => {
    try {
      const lease = store.read(sessionId)?.lease ?? null;
      return lease === null || lease.status !== "held"
        ? undefined
        : Math.max(MIN_BOUNDED_EXEC_MS, Date.parse(lease.expiresAt) - store.nowMsFor(lease));
    } catch (error: unknown) {
      logger.warn("lease.store_unreadable", { sessionId, code: leaseCodeOf(error) });
      return undefined;
    }
  };

  const guard = (input: FenceGuardInput): CallLease | undefined => {
    if (!enabled || NON_MUTATING.includes(requiredCapability(input.tool))) {
      return undefined;
    }
    check(input);
    return { recheck: () => { check(input); }, remainingMs: () => remainingMs(input.sessionId) };
  };

  // Runs one store operation of the control method, counting a refusal the way a rejected call is counted, and leaving one audit
  // line for it either way (FF-L-7). The holder is the label the caller declared: the line names it as declared, not as verified.
  const refused = <T>(sessionId: string, op: string, holder: string, run: () => T): T => {
    try {
      const value = run();
      auditLease(sessionId, `lease.${op}`, "ok", `holder:${holder}`);
      return value;
    } catch (error: unknown) {
      const code = leaseCodeOf(error);
      metrics.recordLease("rejected");
      logger.warn("lease.refused", { sessionId, op, code });
      auditLease(sessionId, `lease.${op}`, code, `holder:${holder}`);
      throw error;
    }
  };

  const control = (input: { readonly sessionId: string; readonly live: boolean; readonly params: unknown }): LeaseControlResult => {
    if (!enabled) {
      throw makeRealmError("POLICY_DENIED");
    }
    const request = parseLeaseRequest(input.params);
    const { sessionId } = input;
    if (request.op === "status") {
      return { op: "status", lease: viewOf(sessionId) ?? leaseViewOf(null, policy, clock().getTime()) };
    }
    if (request.op === "recover") {
      // The owner's recovery of an unreadable lease record (FF-L-10): it needs no live session, because the unreadable record is
      // exactly what stops the session's mutating calls.
      const recovery = refused(sessionId, "recover", "owner", () => store.recover(sessionId));
      logger.warn("lease.recovered", { sessionId, recovered: recovery.recovered });
      return { op: "recover", ...recovery };
    }
    if (!input.live) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    switch (request.op) {
      case "acquire": {
        const grant = refused(sessionId, "acquire", request.holder, () => store.acquire(sessionId, request.holder, policy));
        metrics.recordLease("acquired");
        logger.info("lease.acquired", { sessionId, holder: grant.holder, ttlMs: grant.ttlMs, contractVersion: LEASE_CONTRACT_VERSION });
        arm();
        return { op: "acquire", grant };
      }
      case "renew": {
        const grant = refused(sessionId, "renew", request.holder, () => store.renew(sessionId, request.holder, request.token, policy));
        metrics.recordLease("renewed");
        logger.debug("lease.renewed", { sessionId, holder: grant.holder });
        return { op: "renew", grant };
      }
      case "release":
        refused(sessionId, "release", request.holder, () => {
          store.release(sessionId, request.holder, request.token);
        });
        metrics.recordLease("released");
        logger.info("lease.released", { sessionId, holder: request.holder });
        return { op: "release", released: true };
    }
  };

  const sessionEnded = (sessionId: string): void => {
    if (!enabled) {
      return;
    }
    attempts.delete(sessionId);
    try {
      if (options.retainsLease?.(sessionId) !== true) {
        store.end(sessionId);
      }
    } catch (error: unknown) {
      logger.warn("lease.end_failed", { sessionId, code: leaseCodeOf(error) });
    }
    disarmIfIdle();
  };

  // Whether the runner of a session answers. An error session is unresponsive without a probe; a session that is not active
  // is not the detector's to judge (a startup has its own budget). The probe is bounded here, so a wedged runner stalls
  // nothing.
  const runnerResponsive = async (session: LeaseSession, state: State): Promise<boolean> => {
    if (state === "error") {
      return false;
    }
    if (state !== "active") {
      return true;
    }
    try {
      const snapshot = await withTimeout(session.handle.controller.probe(), probeTimeoutMs, "TOOL_TIMEOUT");
      return snapshot.state !== "error";
    } catch (error: unknown) {
      logger.warn("lease.probe_failed", { sessionId: session.sessionId, code: leaseCodeOf(error) });
      return false;
    }
  };

  const inspect = async (session: LeaseSession): Promise<WedgeOutcome | undefined> => {
    const { sessionId } = session;
    let lease: LeaseRecord | null;
    try {
      lease = store.read(sessionId)?.lease ?? null;
    } catch (error: unknown) {
      logger.warn("lease.store_unreadable", { sessionId, code: leaseCodeOf(error) });
      return undefined;
    }
    if (lease === null) {
      return undefined;
    }
    const overdueMs = Math.max(0, store.nowMsFor(lease) - Date.parse(lease.lastHeartbeatAt));
    if (lease.status === "held" && overdueMs <= policy.wedgeAfterMs) {
      return undefined;
    }
    const observed = session.handle.controller.snapshot().state;
    if (observed === "unbound" || observed === "stopping") {
      return undefined;
    }
    // A fenced lease already decided; a held one is fenced only when the runner is also unresponsive.
    if (lease.status === "held" && (await runnerResponsive(session, observed))) {
      return { sessionId, action: "responsive" };
    }
    // The state the reap found: the probe above may have moved the session to error.
    const stateBefore = session.handle.controller.snapshot().state;
    const tries = attempts.get(sessionId) ?? 0;
    if (tries >= maxReapAttempts) {
      if (tries === maxReapAttempts) {
        attempts.set(sessionId, tries + 1);
        logger.error("lease.reap_abandoned", { sessionId, attempts: tries });
      }
      return { sessionId, action: "abandoned" };
    }
    attempts.set(sessionId, tries + 1);
    let fenced: FenceOutcome | null;
    try {
      fenced = store.fence(sessionId);
    } catch (error: unknown) {
      metrics.recordLease("reapFailed");
      logger.warn("lease.fence_failed", { sessionId, code: leaseCodeOf(error) });
      return { sessionId, action: "reap-failed" };
    }
    if (fenced === null) {
      return undefined;
    }
    if (lease.status === "held") {
      metrics.recordLease("fenced");
      options.onWedge?.(sessionId);
      logger.warn("lease.fenced", { sessionId, holder: fenced.holder, overdueMs, fencedToken: fenced.fencedToken });
      if (options.events !== undefined) {
        emitLeaseFenced(options.events, { sessionId, holder: fenced.holder, overdueMs });
      }
    }
    // The reap is journalled before it runs (FF-L-9): the receipt is issued from facts known now, written under this reap's own
    // name and recorded in the audit chain as an intent line, so a crash between the destroy and the receipt leaves both the
    // receipt and the intent. A journal that cannot be written stops this attempt before anything is destroyed.
    const receipt = issueReapReceipt({
      sessionId,
      holder: fenced.holder,
      previousToken: fenced.previousToken,
      fencedToken: fenced.fencedToken,
      lastHeartbeatAt: fenced.lastHeartbeatAt,
      overdueMs,
      stateBefore,
      reapedAt: clock().toISOString(),
    });
    try {
      store.journalReap(receipt);
      audit(stateDir, { sessionId, tool: "session.reap.intent", outcome: "ok", phase: "result", sha256: receipt.digest });
    } catch (error: unknown) {
      metrics.recordLease("reapFailed");
      logger.error("lease.reap_journal_failed", { sessionId, code: leaseCodeOf(error), attempt: tries + 1 });
      return { sessionId, action: "reap-failed" };
    }
    try {
      await withTimeout(options.reap(sessionId), reapTimeoutMs, "TOOL_TIMEOUT");
    } catch (error: unknown) {
      metrics.recordLease("reapFailed");
      logger.warn("lease.reap_failed", { sessionId, code: leaseCodeOf(error), attempt: tries + 1 });
      auditLease(sessionId, "session.reap", leaseCodeOf(error), "reap", { sha256: receipt.digest });
      return { sessionId, action: "reap-failed" };
    }
    attempts.delete(sessionId);
    try {
      store.writeReap(receipt);
    } catch (error: unknown) {
      logger.error("lease.receipt_unwritten", { sessionId, code: leaseCodeOf(error) });
    }
    // The result line is the anchor a verifier looks for: it names the receipt's digest, and only a completed reap writes it "ok".
    try {
      audit(stateDir, { sessionId, tool: "session.reap", outcome: "ok", phase: "result", sha256: receipt.digest });
    } catch (error: unknown) {
      logger.error("lease.reap_audit_failed", { sessionId, code: leaseCodeOf(error), digest: receipt.digest });
    }
    metrics.recordLease("reaped");
    if (options.events !== undefined) {
      emitLeaseReaped(options.events, { sessionId, holder: fenced.holder, overdueMs, stateBefore, digest: receipt.digest, contractVersion: LEASE_CONTRACT_VERSION });
    }
    logger.warn("lease.reaped", { sessionId, holder: fenced.holder, overdueMs, digest: receipt.digest, contractVersion: LEASE_CONTRACT_VERSION });
    return { sessionId, action: "reaped", receipt };
  };

  const tick = async (): Promise<readonly WedgeOutcome[]> => {
    if (!enabled || ticking || options.isStopping()) {
      return [];
    }
    ticking = true;
    try {
      const outcomes: WedgeOutcome[] = [];
      for (const session of [...options.sessions()]) {
        if (options.isStopping()) {
          break;
        }
        const outcome = await inspect(session);
        if (outcome !== undefined) {
          outcomes.push(outcome);
        }
      }
      return outcomes;
    } finally {
      ticking = false;
      disarmIfIdle();
    }
  };

  // The detector's timer lives only while a live session has a lease (a record, held or fenced, or one that cannot be read, which
  // the tick reports): a daemon with no leased session holds no timer. It is armed by an acquire and at start (a lease that
  // survived a restart), disarmed when the last lease ends, and always unref'd.
  const hasLease = (): boolean => {
    for (const session of options.sessions()) {
      try {
        if ((store.read(session.sessionId)?.lease ?? null) !== null) {
          return true;
        }
      } catch (error: unknown) {
        logger.warn("lease.store_unreadable", { sessionId: session.sessionId, code: leaseCodeOf(error) });
        return true;
      }
    }
    return false;
  };
  const arm = (): void => {
    if (!enabled || timer !== undefined) {
      return;
    }
    timer = setInterval(() => {
      tick().catch((error: unknown) => {
        logger.error("lease.tick_failed", { code: leaseCodeOf(error) });
      });
    }, tickMs);
    timer.unref();
  };
  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const disarmIfIdle = (): void => {
    if (timer !== undefined && !hasLease()) {
      stop();
    }
  };
  const start = (): void => {
    if (hasLease()) {
      arm();
    }
  };
  const statusFragment = (sessionId: string): { readonly lease?: LeaseView } => {
    const lease = viewOf(sessionId);
    return lease === undefined ? {} : { lease };
  };

  return { guard, control, statusFragment, sessionEnded, tick, start, stop };
}
