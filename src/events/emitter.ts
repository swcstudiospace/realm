// The event emitter (Realm 20, E19): the one place Realm events enter the fabric. Producers (the lifecycle bus bridge, the
// reap, the reconcile driver, the pre-flight receipt, the budget reporter) call emit; the emitter stamps the correlation id
// and the time, hands the draft to the sink port, and counts the outcome. emit never throws and never blocks on anything but
// the sink's own bounded synchronous write: a sink failure is counted (dropped), logged, recorded in the spool health file for
// the doctor, and the caller carries on. An event can never fail a tool call.

import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import type { EventBus } from "../core/events.js";
import { draftFromBusEvent, type EventDraft, type EventName } from "./envelope.js";
import { readSpoolHealth, writeSpoolHealth, type SpoolHealth } from "./spool.js";
import type { EventSink, SinkFailure } from "./sink.js";

// The counters the emitter feeds (src/observe/metrics.ts implements them).
export interface EventCounters {
  recordEventEmitted(): void;
  recordEventDropped(): void;
}

export interface EventEmitterOptions {
  readonly sink: EventSink;
  readonly clock: () => Date;
  readonly counters?: EventCounters;
  readonly logger?: Logger;
  // The events directory whose health file records drops for the doctor. Absent, no health is recorded.
  readonly healthDir?: string;
}

// What a producer says about an event: the name, the session scope and the payload. The correlation id is the producer's
// when it has one (an audit line's, a reconcile flight's), else a fresh one.
interface EmitInput {
  readonly name: EventName;
  readonly sessionId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly correlationId?: string;
}

export interface EventEmitter {
  emit(input: EmitInput): void;
  // Delivers a lifecycle bus event (a transition or a rejected transition) as its envelope. Used by the bus bridge.
  emitDraft(draft: EventDraft): void;
  // Subscribes the emitter to a controller's bus for the session's life. Returns the unsubscribe.
  attachBus(bus: EventBus): () => void;
}

export function createEventEmitter(options: EventEmitterOptions): EventEmitter {
  // True from a drop until the next delivery succeeds, so the health file's lastOkAt is written once on recovery.
  let degraded = false;

  const record = (update: (health: SpoolHealth | undefined) => SpoolHealth): void => {
    if (options.healthDir === undefined) {
      return;
    }
    if (!writeSpoolHealth(options.healthDir, update(readSpoolHealth(options.healthDir)))) {
      options.logger?.warn("events.health_unwritten");
    }
  };

  const deliver = (draft: EventDraft): void => {
    let failure: SinkFailure | undefined;
    try {
      const result = options.sink.deliver(draft);
      failure = result.ok ? undefined : result.category;
    } catch {
      // A sink that throws instead of returning breaks the port's contract; it is counted as a write failure all the same.
      failure = "write";
    }
    const now = options.clock().toISOString();
    if (failure === undefined) {
      options.counters?.recordEventEmitted();
      if (degraded) {
        degraded = false;
        record((health) => {
          const base: SpoolHealth = health ?? { schema: 1, droppedTotal: 0 };
          return { ...base, lastOkAt: now };
        });
      }
      return;
    }
    const category: SinkFailure = failure;
    options.counters?.recordEventDropped();
    options.logger?.warn("events.dropped", { name: draft.name, category });
    degraded = true;
    record((health) => ({
      schema: 1,
      droppedTotal: (health?.droppedTotal ?? 0) + 1,
      lastDropAt: now,
      lastDropCategory: category,
      ...(health?.lastOkAt === undefined ? {} : { lastOkAt: health.lastOkAt }),
    }));
  };

  const emitDraft = (draft: EventDraft): void => {
    try {
      deliver(draft);
    } catch {
      // deliver only fails on a counter or logger that throws; the emitter's contract is that nothing reaches the caller.
      options.logger?.warn("events.emit_failed");
    }
  };

  return {
    emit(input) {
      emitDraft({
        name: input.name,
        sessionId: input.sessionId,
        correlationId: input.correlationId ?? newCorrelationId(),
        ts: options.clock().toISOString(),
        payload: input.payload,
      });
    },
    emitDraft,
    attachBus(bus) {
      return bus.subscribe((event) => {
        emitDraft(draftFromBusEvent(event, newCorrelationId()));
      });
    },
  };
}
