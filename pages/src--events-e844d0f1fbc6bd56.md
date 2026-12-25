<!-- openwiki:v1 {"module":"src/events","sourcesHash":"aac2a4d72cbf872c20f0f7ba379f2562cdf90ba0e07a0d36699a56c7951768ba","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/events/emitter.ts","src/events/envelope.ts","src/events/fabric.ts","src/events/lifecycle-events.ts","src/events/sink.ts","src/events/spool.ts"]} -->
# src/events

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/events` turns typed Realm facts into versioned JSONL event envelopes, appends them to a local spool, and records delivery failures without propagating sink errors to producers.

## Interface

- `src/events/emitter.ts`: exports `EventCounters`, `EventEmitterOptions`, `EventEmitter`, and `createEventEmitter`. `EventEmitter.emit` stamps `correlationId` (input value or `newCorrelationId()`) and `ts` from the injected clock; `emitDraft` delivers a pre-built `EventDraft`; `attachBus` subscribes to an `EventBus`, converts each event with `draftFromBusEvent`, and returns the bus unsubscribe function.
- `src/events/envelope.ts`: exports `EventName` (21 names), `DAEMON_SCOPE`, `EventDraft`, `EventEnvelope`, `MAX_ENVELOPE_BYTES` (8192), `isEventScope`, `buildEnvelope`, `serializeEnvelope`, `ParsedEventLine`, `parseEventLine`, and `draftFromBusEvent` (maps `state.transition` and the rejected-transition branch to lifecycle drafts using the bus event's `at`).
- `src/events/sink.ts`: exports `SinkFailure` (`dir|lock|seq|build|write`), `SinkResult`, and `EventSink.deliver(draft)`, which returns a result rather than a specified thrown contract.
- `src/events/spool.ts`: exports `SPOOL_FILE`, `SPOOL_ROTATED_FILE`, `SEQ_FILE`, `HEALTH_FILE`, `eventsDirOf`, `SpoolSinkOptions`, `SpoolSink`, `createSpoolSink`, `SpoolReadOptions`, `SpoolReading`, `readSpool`, `SpoolHealth`, `readSpoolHealth`, and `writeSpoolHealth`.
- `src/events/fabric.ts`: exports `createEventFabric` (builds spool sink plus emitter, adds `close()`), `emitReapCompleted`, `emitReceiptIssued`, and `emitReceiptVerdict`, with `ReapSummary` and `ReceiptVerdictReport` types.
- `src/events/lifecycle-events.ts`: exports `emitCheckpointBoundary`, `emitLeaseFenced`, `emitLeaseReaped`, `emitCleanRoomCompleted`, and `emitResetCompleted`, plus `BoundaryFact`, `ReapFact`, `CleanRoomFact`, and `ResetFact`; each calls only `emit` on a narrowed `Pick<​EventEmitter, "emit">`.

## Contracts

- In `src/events/emitter.ts`, `deliver` catches a throwing sink and maps it to category `write`; a non-`ok` `SinkResult` supplies the category. Success calls `recordEventEmitted`; failure calls `recordEventDropped`, logs `events.dropped`, and updates health when `healthDir` is set. `emitDraft` wraps `deliver` in try/catch and logs `events.emit_failed` from the handler. A module-level `degraded` flag writes `lastOkAt` only on the first success after a drop; drop records increment `droppedTotal`, set `lastDropAt`/`lastDropCategory`, and preserve any prior `lastOkAt`.
- In `src/events/envelope.ts`, `buildEnvelope` throws `TypeError` when `sessionId` fails `isEventScope`, `correlationId` fails its pattern, or `seq` is not an integer ≥ 1 (both fields limited to 1–128 chars from `[A-Za-z0-9._-]` after an alphanumeric first char). `eventId` is `evt_` plus 32 hex chars of SHA-256 over `sessionId`, `seq`, `name`, `ts`. The payload passes through `redactValue`; a non-plain-object redacted value becomes `{ redacted: true }`, and an envelope whose serialised size exceeds `MAX_ENVELOPE_BYTES` (including unserialisable payloads, measured as infinite) is returned with payload `{ truncated: true }`.
- `parseEventLine` in `src/events/envelope.ts` returns `invalid` for non-JSON, non-record, bad `schemaVersion` (<​ 1 or non-integer), malformed fields, non-date `ts`, non-record `payload`, or an `eventId` not matching the recomputed digest; it returns `unsupported` for `schemaVersion` > 1 and otherwise returns the envelope, checking `name` only against `/^[a-z][a-z0-9.]{0,63}$/`.
- `deliver` in `src/events/spool.ts` first calls `buildEnvelope(draft, 1)` and returns `build` before creating directories or reserving sequence state. It persists the incremented sequence (`(previous ?? floor) + 1`) to `seq.json` before appending the line, re-checks lock ownership before persisting, and converts any caught error to `{ ok: false, category }` (`write` for non-`SpoolFailure`). The cap is clamped to at least `4 * MAX_ENVELOPE_BYTES`; each file sink receives half the cap. Above 1024 tracked scopes, lowest-`seq` scopes are pruned to 768 and the floor rises to the highest evicted `seq`.
- `readSpool` in `src/events/spool.ts` reads rotated then live files, deduplicates on `eventId`, applies optional `sinceSeq` (strictly greater) and `sessionId` filters, and counts `unsupported` and `invalid` lines; missing files yield an empty reading. `readSpoolHealth` returns `undefined` for unreadable, malformed, or non-schema-1 records; `writeSpoolHealth` returns `false` on failure.

## Connections

- `src/events/emitter.ts` depends on `newCorrelationId`, `Logger`, `EventBus`, envelope helpers, spool health I/O, and the `EventSink` port.
- `src/events/envelope.ts` depends on `redactValue` from the audit module, `RealmEvent` from core, and Node `Buffer`/`createHash`.
- `src/events/spool.ts` depends on Node `fs`, `path`, and `crypto`, `createFileSink` from the observe log-file module, envelope build/parse helpers, and the sink types.
- `src/events/fabric.ts` depends on `BindingReceipt`, `Logger`, `DAEMON_SCOPE`, `createEventEmitter`, and `createSpoolSink`/`eventsDirOf`.
- `src/events/sink.ts` depends only on envelope types; `src/events/lifecycle-events.ts` depends only on the `EventEmitter` type.

## Review notes

- Check changes to scope/correlation patterns, `eventIdOf` inputs, or `EVENT_SCHEMA_VERSION` handling against both `buildEnvelope` validation and `parseEventLine` acceptance, since they must agree for round-tripping.
- Check sequence changes preserve persist-before-append ordering, the floor/prune logic in `src/events/spool.ts`, and the lock ownership re-check; a gap is produced by design of that ordering, a repeat is not excluded by any other code shown.
- Check emitter changes keep sink exceptions mapped to `write`, counters and health updated exactly once per outcome, and the `degraded` reset tied to a successful delivery.
- Check payload changes in `src/events/fabric.ts` and `src/events/lifecycle-events.ts` field by field: each emitter copies only the listed fields and spreads optional fields only when defined.
- Check `readSpool` ordering and dedup if rotation filenames or `parseEventLine` kinds change, and `SpoolHealth` validation if new `SinkFailure` categories are added, since `readSpoolHealth` filters against a fixed list.

<!-- openwiki:generated -->

## Files

- `src/events/emitter.ts`
- `src/events/envelope.ts`
- `src/events/fabric.ts`
- `src/events/lifecycle-events.ts`
- `src/events/sink.ts`
- `src/events/spool.ts`
