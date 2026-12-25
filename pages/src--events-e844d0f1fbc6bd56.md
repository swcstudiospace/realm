<!-- openwiki:v1 {"module":"src/events","sourcesHash":"81aef8cbb7fae95f89ca2891b0ab1b13c0e371b653a0f652e11edf248b563179","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/events/emitter.ts","src/events/envelope.ts","src/events/fabric.ts","src/events/lifecycle-events.ts","src/events/sink.ts","src/events/spool.ts"]} -->
# src/events

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds versioned Realm event envelopes and appends them to a local JSONL spool through a counting, failure-isolating emitter.

## Interface

`src/events/envelope.ts` exports `EventName` (21 literal names), `DAEMON_SCOPE`, `EventDraft`, `EventEnvelope`, `MAX_ENVELOPE_BYTES`, `isEventScope`, `buildEnvelope`, `serializeEnvelope`, `ParsedEventLine`, `parseEventLine`, and `draftFromBusEvent`. `src/events/sink.ts` exports the port `EventSink` with `SinkResult` and the closed `SinkFailure` union `"dir" | "lock" | "seq" | "build" | "write"`. `src/events/emitter.ts` exports `EventCounters`, `EventEmitterOptions`, `EventEmitter` (`emit`, `emitDraft`, `attachBus`), and `createEventEmitter`; `emit` stamps `correlationId ?? newCorrelationId()` and `clock().toISOString()`, while `attachBus` returns `bus.subscribe(...)` and converts each bus event via `draftFromBusEvent` with a fresh correlation id. `src/events/spool.ts` exports `SPOOL_FILE`, `SPOOL_ROTATED_FILE`, `SEQ_FILE`, `HEALTH_FILE`, `eventsDirOf`, `SpoolSinkOptions`, `SpoolSink`, `createSpoolSink`, `SpoolReadOptions`, `SpoolReading`, `readSpool`, `SpoolHealth`, `readSpoolHealth`, and `writeSpoolHealth`. `src/events/fabric.ts` exports `EventFabricOptions`, `EventFabric`, `createEventFabric` (which internally calls `createSpoolSink` and `createEventEmitter` with `healthDir` set to the events directory), `ReapSummary`, `emitReapCompleted`, `emitReceiptIssued`, `ReceiptVerdictReport`, and `emitReceiptVerdict`. `src/events/lifecycle-events.ts` exports `BoundaryFact`/`emitCheckpointBoundary`, `emitLeaseFenced`, `ReapFact`/`emitLeaseReaped`, `CleanRoomFact`/`emitCleanRoomCompleted`, and `ResetFact`/`emitResetCompleted`; each helper takes `Pick<​EventEmitter, "emit">` or `EventEmitter` and calls `events.emit` once with a fixed name and payload fields. No call sites outside this module are shown in the given source.

## Contracts

In `src/events/emitter.ts`, `deliver` maps a sink result of `{ ok: false }` to its `category`, and a thrown sink exception to `"write"`. On success it calls `recordEventEmitted` and, only if the internal `degraded` flag is set, clears it and records `lastOkAt`. On failure it calls `recordEventDropped`, logs `events.dropped` with name and category, sets `degraded`, and increments `droppedTotal` with `lastDropAt` and `lastDropCategory` in the health file when `healthDir` is present. `emitDraft` wraps `deliver` in a try/catch that logs `events.emit_failed`.

In `src/events/envelope.ts`, `buildEnvelope` throws `TypeError` when `sessionId` fails `isEventScope`, `correlationId` fails its pattern, or `seq` is not an integer ≥ 1. It applies `redactValue` to the payload before serialising, replaces a non-plain-record redacted value with `{ redacted: true }`, and replaces an envelope whose serialised size exceeds `MAX_ENVELOPE_BYTES` (8192) — including unserialisable payloads, whose size is treated as infinite — with payload `{ truncated: true }`. `eventId` is `evt_` plus the first 32 hex characters of SHA-256 over `sessionId`, `seq`, `name`, and `ts`. `parseEventLine` returns `invalid` for non-JSON, non-record, malformed fields, a name failing `/^[a-z][a-z0-9.]{0,63}$/`, or an `eventId` mismatch; `unsupported` for integer `schemaVersion` greater than 1; and `event` otherwise, without checking the name against `EventName`.

In `src/events/spool.ts`, `deliver` first calls `buildEnvelope(draft, 1)` and returns category `"build"` on throw, before creating the directory or reserving a sequence. It then acquires the lock, loads sequence state (parsed `seq.json`, or recovered from the retained spool files), prunes lowest-seq scopes from 1024 down to 768 while raising `floor`, computes `seq` as `(previous ?? floor) + 1`, rechecks lock ownership against its token, persists the state to `seq.json` before building the real envelope and writing the line, and maps a `false` write result to `"write"` and any non-`SpoolFailure` error to `"write"`. `readSpool` reads the rotated file then the live file, deduplicates on `eventId`, applies `sinceSeq` and `sessionId` filters, and counts `unsupported` and `invalid` lines. `readSpoolHealth` returns `undefined` for missing, unparsable, or schema-invalid health data and may derive `lastOkAt` from the spool file's modification time.

## Connections

`src/events/emitter.ts` imports `newCorrelationId` from `src/observe/ids.js`, `Logger` from `src/observe/logger.js`, and `EventBus` from `src/core/events.js`. `src/events/envelope.ts` imports `redactValue` from `src/audit/redact.js` and `RealmEvent` from `src/core/events.js`, plus Node `buffer` and `crypto`. `src/events/spool.ts` imports `createFileSink` from `src/observe/log-file.js` (constructed with half the spool cap) and Node `crypto`, `fs`, and `path`. `src/events/fabric.ts` imports `BindingReceipt` from `src/core/binding-receipt.js` and `Logger` from `src/observe/logger.js`.

## Review notes

Check any change to `EventName`, the name-shape regex in `parseEventLine`, or `EVENT_SCHEMA_VERSION` against the version branches in `parseEventLine`, since names are cast to `EventName` after only a shape check. Check changes to `buildEnvelope` for the ordering of validation, redaction, and the size check, and for the `{ redacted: true }` and `{ truncated: true }` fallbacks. Check changes to `src/events/spool.ts` for the persist-before-append ordering, the lock ownership recheck before `persistSeqs`, the `floor` and pruning behaviour, and the `removeLockIf` displacement path that throws `"lock"`. Check changes to `src/events/emitter.ts` for the `degraded` flag lifecycle, the counter and logger calls on each branch, and the health-record update shapes. Check new producer helpers in `src/events/fabric.ts` and `src/events/lifecycle-events.ts` for which fields they copy into payloads and which optional fields they omit when `undefined`.

<!-- openwiki:generated -->

## Files

- `src/events/emitter.ts`
- `src/events/envelope.ts`
- `src/events/fabric.ts`
- `src/events/lifecycle-events.ts`
- `src/events/sink.ts`
- `src/events/spool.ts`
