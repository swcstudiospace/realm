// The daemon's wiring of the warm sandbox pool (Realm 20, E7). It binds the pool of src/session/warm-pool.ts to the daemon's
// one admission ledger, its metrics, its request log and the audit files: every claim and every capacity eviction writes an
// audit pair (`warm.claim` or `warm.evict`, an admission line then a result line sharing one correlation id) into the
// claimant session's audit file, and every pool event becomes one log line and one metric. It reads no environment.

import { appendAudit } from "../audit/log.js";
import type { Policy, WarmPoolPolicy } from "../contract/validate.js";
import type { ErrorCode } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import type { Metrics } from "../observe/metrics.js";
import { WarmPool, type WarmAuditHooks, type WarmClaim, type WarmPoolEvent, type WarmTimer } from "../session/warm-pool.js";

// The pool policy of a loaded policy: an absent key is off, so an older or hand-built policy never starts a pool.
export function warmPoolPolicyOf(policy: Policy): WarmPoolPolicy {
  return policy.warmPool ?? { size: 0, maxAgeMs: 300_000 };
}

export interface DaemonWarmPoolOptions {
  readonly stateDir: string;
  readonly image: string;
  readonly policy: Policy;
  // The daemon's session cap (MAX_CONCURRENT_SESSIONS) and the ledger's committed count, which includes the slots.
  readonly maxSessions: number;
  readonly committed: () => number;
  // The platform probe the up path runs: undefined when ready, else the catalogue code.
  readonly probe: () => Promise<ErrorCode | undefined>;
  readonly now: () => number;
  readonly metrics: Metrics;
  readonly logger: Logger;
  readonly newSlotId?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timer?: WarmTimer;
}

interface DaemonWarmPool {
  readonly pool: WarmPool;
  // The slot ids the ledger counts beside the session records.
  readonly slotIds: () => string[];
  // Claims one warm slot for a new bound session, writing the claim audit pair into the claimant's audit file, and starts a
  // background replenishment. Undefined when no usable slot exists: the bind is cold.
  readonly claimFor: (sessionId: string) => WarmClaim | undefined;
  // The ledger's eviction hook: frees one slot for a request that would otherwise be refused for capacity, writing the evict
  // audit pair into the requester's audit file. True when a slot was freed.
  readonly evictFor: (sessionId: string) => boolean;
}

// One audit pair per attempt: begin writes the admission line, end the result line, both under one correlation id.
function auditHooks(stateDir: string, sessionId: string, tool: "warm.claim" | "warm.evict"): WarmAuditHooks {
  let correlationId = newCorrelationId();
  return {
    begin: () => {
      correlationId = newCorrelationId();
      appendAudit(stateDir, { sessionId, tool, outcome: "ok", phase: "admission", correlationId });
    },
    end: (_slotId, outcome) => {
      appendAudit(stateDir, { sessionId, tool, outcome, phase: "result", correlationId });
    },
  };
}

function observerOf(metrics: Metrics, logger: Logger): (event: WarmPoolEvent) => void {
  return (event) => {
    switch (event.kind) {
      case "fill":
        metrics.recordWarmPool("fills");
        logger.info("warm.fill", { slotId: event.slotId });
        return;
      case "fill-failure":
        metrics.recordWarmPool("fillFailures");
        logger.warn("warm.fill_failed", { code: event.code });
        return;
      case "claim":
        metrics.recordWarmPool("claims");
        logger.info("warm.claim", { slotId: event.slotId, ageMs: event.ageMs });
        return;
      case "evict":
        metrics.recordWarmPool("evictions");
        logger.info("warm.evict", { slotId: event.slotId, reason: event.reason });
        return;
      case "adopt":
        metrics.recordWarmPool("adopted", event.adopted);
        metrics.recordWarmPool("reaped", event.reaped);
        logger.info("warm.adopt", { adopted: event.adopted, reaped: event.reaped });
        return;
      case "cleanup-failed":
        logger.warn("warm.cleanup_failed", { slotId: event.slotId, code: event.code });
        return;
    }
  };
}

export function createDaemonWarmPool(options: DaemonWarmPoolOptions): DaemonWarmPool {
  // Replenishment is detached to the next turn, so the claimant's own reservation is counted before it looks for room.
  const replenishSoon = (): void => {
    setImmediate(() => {
      pool.kick();
    });
  };
  const pool = new WarmPool({
    stateDir: options.stateDir,
    image: options.image,
    maxSessions: options.maxSessions,
    policy: () => warmPoolPolicyOf(options.policy),
    committed: options.committed,
    probe: options.probe,
    now: options.now,
    observe: observerOf(options.metrics, options.logger),
    ...(options.newSlotId === undefined ? {} : { newSlotId: options.newSlotId }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.timer === undefined ? {} : { timer: options.timer }),
  });
  return {
    pool,
    slotIds: () => pool.slotIds(),
    claimFor: (sessionId) => {
      const claim = pool.claim(auditHooks(options.stateDir, sessionId, "warm.claim"));
      if (claim !== undefined) {
        replenishSoon();
      }
      return claim;
    },
    evictFor: (sessionId) => {
      const evicted = pool.evictOne(auditHooks(options.stateDir, sessionId, "warm.evict")) !== undefined;
      if (evicted) {
        replenishSoon();
      }
      return evicted;
    },
  };
}
