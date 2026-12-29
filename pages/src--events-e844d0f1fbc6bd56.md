<!-- openwiki:v1 {"module":"src/events","sourcesHash":"30c6f927d3111a8601f06789c3b6e1d7c82ff517ac0698c2b9c81b8a4129c3af","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/events/emitter.ts","src/events/envelope.ts","src/events/fabric.ts","src/events/lifecycle-events.ts","src/events/sink.ts","src/events/spool.ts"]} -->
# src/events

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds, stamps, and appends versioned Realm events to a local JSONL spool, counts delivery outcomes, and reads retained events and spool health back.

## Interface

`src/events/emitter.ts` exports `EventCounters`, `EventEmitterOptions`, `EventEmitter` (`emit`, `emitDraft`, `attachBus`), and `createEventEmitter`. `emit` fills `correlationId` with `newCorrelationId()` when absent and `ts` from the injected clock; `attachBus` subscribes to an `EventBus` and returns its unsubscribe function.

`src/events/envelope.ts` exports `EventName` (21 literal names), `DAEMON_SCOPE`, `EventDraft`, `EventEnvelope`, `MAX_ENVELOPE_BYTES` (8192), `isEventScope`, `buildEnvelope`, `serializeEnvelope`, `ParsedEventLine`, `parseEventLine`, and `draftFromBusEvent`.

`src/events/sink.ts` exports `SinkFailure` (`dir|lock|seq|build|write`), `SinkResult`, and `EventSink.deliver(draft)`. `src/events/spool.ts` exports `SPOOL_FILE`, `SPOOL_ROTATED_FILE`, `SEQ_FILE`, `HEALTH_FILE`, `eventsDirOf`, `SpoolSinkOptions`, `SpoolSink`, `createSpoolSink`, `SpoolReadOptions`, `SpoolReading`, `readSpool`, `SpoolHealth`, `readSpoolHealth`, and `writeSpoolHealth`.

`src/events/fabric.ts` exports `createEventFabric` plus `emitReapCompleted`, `emitReceiptIssued`, and `emitReceiptVerdict`. `src/events/lifecycle-events.ts` exports `emitCheckpointBoundary`, `emitLeaseFenced`, `emitLeaseReaped`, `emitCleanRoomCompleted`, and `emitResetCompleted`, each taking `Pick<​EventEmitter, "emit">` and a fact type.

## Contracts

In `src/events/emitter.ts`, a sink result with `ok: false` or a thrown sink error becomes category `write`; delivery then increments the dropped counter, logs `events.dropped`, and updates health when `healthDir` is set, incrementing `droppedTotal` and setting `lastDropAt`/`lastDropCategory` while preserving `lastOkAt`. The next success after a drop clears the in-memory `degraded` flag and writes `lastOkAt`. `emitDraft` wraps `deliver` in a catch that logs `events.emit_failed`.

In `src/events/envelope.ts`, `buildEnvelope` throws `TypeError` when `sessionId` or `correlationId` fails its pattern or `seq` is not an integer `>= 1`. It redacts the payload, replaces a non-plain-record redaction with `{ redacted: true }`, and replaces an envelope serialising over `MAX_ENVELOPE_BYTES` or failing `JSON.stringify` with `{ truncated: true }`. `eventId` is `evt_` plus 32 hex chars of SHA-256 over `sessionId`, `seq`, `name`, and `ts`. `parseEventLine` returns `invalid` for bad JSON, shapes, patterns, dates, or a mismatched `eventId`; `unsupported` for `schemaVersion > 1`; and accepts any name matching `/^[a-z][a-z0-9.]{0,63}$/` without checking membership in `EventName`.

In `src/events/spool.ts`, `deliver` trial-builds at `seq` 1 before creating the directory, reserves `seq` as previous value or `floor + 1`, persists `seq.json` before appending, and re-checks lock ownership before persisting. Lock acquisition is bounded by `lockWaitMs` (default 250), takeover uses `lockStaleMs` (default 2000) and a hard factor of 30, and `removeLockIf` throws `lock` when a displaced foreign lock cannot be restored. At 1024 tracked scopes, pruning keeps 768 and raises `floor` to the highest evicted `seq`. `readSpool` reads the rotated file then the live file, deduplicates by `eventId`, and counts `unsupported` and `invalid` lines.

## Connections

`src/events/emitter.ts` depends on `newCorrelationId`, `Logger`, and `EventBus`. `src/events/envelope.ts` depends on `redactValue` and `RealmEvent`, plus Node `buffer` and `crypto`. `src/events/spool.ts` depends on `createFileSink` and Node `crypto`, `fs`, and `path`. `src/events/fabric.ts` depends on `BindingReceipt` for `emitReceiptIssued` and wires `createSpoolSink` under `eventsDirOf(stateDir)` into `createEventEmitter` with `healthDir` set to that directory.

## Review notes

Check any change to `EVENT_SCHEMA_VERSION`, the scope/correlation patterns, or `eventIdOf`, since `buildEnvelope` and `parseEventLine` must stay consistent. Check changes to pruning, `floor`, or `recoverSeqs` for `seq` reuse across eviction and restart. Check lock changes against the ownership re-check and the displaced-lock path in `removeLockIf`. Check payload construction in `src/events/fabric.ts` and `src/events/lifecycle-events.ts`, which copy only named fields into each payload, and check emitter changes against the counter, `degraded`, and health-file updates on both success and failure.

<!-- openwiki:generated -->

## Files

- `src/events/emitter.ts`
- `src/events/envelope.ts`
- `src/events/fabric.ts`
- `src/events/lifecycle-events.ts`
- `src/events/sink.ts`
- `src/events/spool.ts`
