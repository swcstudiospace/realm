// The production wiring of the events fabric (Realm 20, E19): the spool sink under the state directory behind an emitter that
// counts into the daemon's metrics and logs its drops, plus the emitters of the daemon-scope events (the startup reap) and of
// the events a CLI process reports (the pre-flight receipt). One function builds the pieces so the daemon and the CLI wire them
// the same way.

import type { BindingReceipt } from "../core/binding-receipt.js";
import type { Logger } from "../observe/logger.js";
import { DAEMON_SCOPE } from "./envelope.js";
import { createEventEmitter, type EventCounters, type EventEmitter } from "./emitter.js";
import { createSpoolSink, eventsDirOf } from "./spool.js";

export interface EventFabricOptions {
  readonly stateDir: string;
  readonly clock: () => Date;
  readonly counters?: EventCounters;
  readonly logger?: Logger;
  // The retained-bytes cap of the spool. Defaults to DEFAULT_SPOOL_MAX_BYTES; a test passes a small one.
  readonly spoolMaxBytes?: number;
}

export interface EventFabric extends EventEmitter {
  // Closes the spool's append descriptor. A later emit reopens it.
  close(): void;
}

// The emitter over the spool of a state directory.
export function createEventFabric(options: EventFabricOptions): EventFabric {
  const dir = eventsDirOf(options.stateDir);
  const sink = createSpoolSink({ dir, ...(options.spoolMaxBytes === undefined ? {} : { maxBytes: options.spoolMaxBytes }) });
  const emitter = createEventEmitter({
    sink,
    clock: options.clock,
    healthDir: dir,
    ...(options.counters === undefined ? {} : { counters: options.counters }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  return { ...emitter, close: () => { sink.close(); } };
}

// What the startup reap reports, as the counts of the report the daemon already builds (src/daemon/startup.ts StartupReport).
export interface ReapSummary {
  readonly containersRemoved: number;
  readonly recordsDeleted: number;
  readonly adopted: number;
  readonly reapFailure?: string;
}

// Emits the daemon-scope reap event: counts and the failure code only, never a container id or a path.
export function emitReapCompleted(events: EventEmitter, report: ReapSummary): void {
  events.emit({
    name: "realm.reap.completed",
    sessionId: DAEMON_SCOPE,
    payload: {
      containersRemoved: report.containersRemoved,
      recordsDeleted: report.recordsDeleted,
      adopted: report.adopted,
      ...(report.reapFailure === undefined ? {} : { reapFailure: report.reapFailure }),
    },
  });
}

// Emits the receipt-issued event of a pre-flight (E1/E6): the receipt's digests, host and window under the receipt's own session.
// The digest proves self-consistency, not issuance, so the event is a report of an issuance by the CLI process that made it, never
// a credential; the workspace path is left out.
export function emitReceiptIssued(events: EventEmitter, receipt: BindingReceipt): void {
  events.emit({
    name: "realm.binding.receipt.issued",
    sessionId: receipt.sessionId,
    payload: {
      digest: receipt.digest,
      checksDigest: receipt.checksDigest,
      host: receipt.host,
      issuedAt: receipt.issuedAt,
      expiresAt: receipt.expiresAt,
      ttlSeconds: receipt.ttlSeconds,
    },
  });
}
