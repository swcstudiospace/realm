<!-- openwiki:v1 {"module":"src/observe","sourcesHash":"8d6fd8f032bb5930be3ac4563250e2508c4937d1e0f316a9622fbf0a09ca9cb6","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/observe/ids.ts","src/observe/log-file.ts","src/observe/logger.ts","src/observe/metrics.ts"]} -->
# src/observe

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides correlation IDs, leveled JSON logging, and in-memory metrics for daemon observability.

## Interface

`src/observe/ids.ts` exports `newCorrelationId()`, which returns `randomUUID()`, and `isCorrelationId(value)`, a type guard.

`src/observe/logger.ts` exports types `LogLevel`, `LogFailureCategory`, `LogSink`, `LogFields`, `Logger`, and `LoggerOptions`, plus `createLogger(options)`, `nullLogger`, and `parseLogLevel(raw)`. `Logger` offers `debug`/`info`/`warn`/`error(event, fields?)`, `child(fields)`, and `droppedLines(category?)`. `LogSink` requires `write(line): boolean` and optionally `lastFailure()`.

`src/observe/log-file.ts` exports `DEFAULT_LOG_MAX_BYTES` (4 MiB), interfaces `FileSinkFs` and `FileSinkOptions`, `createFileSink(options)`, and `createStderrSink(stream)`. `createFileSink` returns a `LogSink` with additional `close(): boolean` and `lastFailure()`. `FileSinkOptions.fs` allows partial replacement of the filesystem operations.

`src/observe/metrics.ts` exports `BUCKET_UPPER_BOUNDS_MS`, `PROBE_FAILED_REASON`, types including `HealthVerdict`, `Timing`, `MetricsSnapshot`, `Metrics`, and `MetricsOptions`, plus `createMetrics(options)` and `isMetricsSnapshot(value)`. `Metrics` exposes `record*`/`set*`/`forgetSession` mutators and `snapshot()`. No callers outside this module are shown in the given source; internally, `createLogger` calls `sink.write` and `sink.lastFailure?.()`, and `createFileSink` is used through the `LogSink` interface.

## Contracts

In `src/observe/ids.ts`, `isCorrelationId` accepts only strings matching `/^[A-Za-z0-9_-]{1,64}$/`.

In `src/observe/logger.ts`, levels are ordered `debug` <​ `info` <​ `warn` <​ `error`; events below the configured threshold return without calling the sink. `formatLine` emits `ts`, `level`, `event` first, then `code` if present, then other fields, skipping `undefined` values and reserved keys. The event string and field values pass through `redactString`/`redactValue`, and values under keys matching `SENSITIVE_KEY_PATTERN` are replaced with `REDACTED`. Logger methods do not throw: formatting failure increments the `emit` count, sink `false` increments the category from `lastFailure()` or `sink`, sink throw increments `sink`, child field copy failure increments `child` and returns a logger with the parent's bound fields. `droppedLines` counters are shared across children. `nullLogger` discards all events, its `child()` returns itself, and `droppedLines()` returns `0`. `parseLogLevel` returns `{level: "info", invalid: false}` for `undefined`/empty input, `{level: found, invalid: false}` for a case-insensitive trimmed match, otherwise `{level: "info", invalid: true}`. It reads no environment itself.

In `src/observe/log-file.ts`, the file sink opens with `O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW|O_NONBLOCK` and mode `0o600`, calls `fchmod` to `0o600`, and rejects a non-regular result of `isRegular`. Before write-open, an existing non-regular path via `lstatSync` causes an `open` failure; `ENOENT` is not a rejection. A separate read descriptor probes the last byte; a non-newline tail sets `needsBoundary` so a `\n` is prepended to the next record, and the same flag is set after a partial write. Size is initialised from `fstatSize` and incremented by bytes written. When `size > 0 && size + lineBytes > maxBytes`, it renames `path` to `path + ".1"`, closes, and reopens; a size-`0` file never rotates. All writes loop until all bytes are written or `write` returns `<​= 0`/throws. `write` never throws: failures return `false` and set `lastFailure()` to the current stage (`open`, `rotate`, `close`, `write`), resetting to `undefined` at the start of each `write`/`close`. `close()` returns `false` and records `close` on failure, dropping the descriptor either way. `createStderrSink` returns `false` and records `stderr` only on a synchronous throw.

In `src/observe/metrics.ts`, mutators do not throw and ignore out-of-vocabulary inputs: unknown control methods, states, outcomes, health codes, verdicts, and lease/refresh/revive/reconcile outcomes are dropped. Unknown tools are recorded as `unknown`, and unknown error codes are omitted. Non-finite durations coerce to `0` via `finiteMs`, negative `setSessionHealth` burn rates and invalid session keys (empty or `> 128` chars) are ignored, and per-map rows are capped at 256 for `hostBoot`, `statusLatency`, `sessionHealth`, and `sessionDrift`; existing rows still increment past the cap, new rows are dropped. `recordWarmPool` only accepts safe positive integers. `snapshot()` returns `schema: 1`, sorted rows, timing buckets of `BUCKET_UPPER_BOUNDS_MS.length + 1` counts, and copies of counter objects. `isMetricsSnapshot` requires exact key sets, finite numbers, timing bounds equal to `BUCKET_UPPER_BOUNDS_MS`, `schema === 1`, and the `hostBoot`/`hostBootMs` pair to be both present or both absent; optional sections are validated only when present.

## Connections

`src/observe/ids.ts` depends on `node:crypto`. `src/observe/log-file.ts` depends on `node:buffer`, `node:fs`, and `LogFailureCategory`/`LogSink` from `src/observe/logger.ts`. `src/observe/logger.ts` depends on `ErrorCode` from `../core/errors.js` and `REDACTED`, `SENSITIVE_KEY_PATTERN`, `redactString`, `redactValue` from `../audit/redact.js`. `src/observe/metrics.ts` depends on `ERROR_CODES`/`ErrorCode` from `../core/errors.js`, `STATES`/`State` from `../core/states.js`, `CONTROL_METHODS`/`ControlMethod` from `../daemon/channel.js`, and boot-report guards/types from `../host/boot-report.js`.

## Review notes

Check that any new `LogFailureCategory` is added to `emptyCounts()` and handled by sinks, that reserved-key handling keeps `ts`/`level`/`event`/`code` ordering and precedence, and that any new field value type still serialises deterministically. For `src/observe/log-file.ts`, check stage assignment around rotation, boundary-newline handling on the rotation path, descriptor retention after failure, and that `size` stays consistent with bytes actually written. For `src/observe/metrics.ts`, check that new recorders validate against closed vocabularies before inserting, respect the 256-row caps and session-key limits, keep `snapshot()`/`isMetricsSnapshot` key sets in sync including optional-section pairing, and preserve sorted output.

<!-- openwiki:generated -->

## Files

- `src/observe/ids.ts`
- `src/observe/log-file.ts`
- `src/observe/logger.ts`
- `src/observe/metrics.ts`
