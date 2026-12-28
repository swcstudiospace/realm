<!-- openwiki:v1 {"module":"src/observe","sourcesHash":"e2ccc1a3cde45944041b795736d2fa8231a333d05fc4c79be4a8ad4215046d5d","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/observe/ids.ts","src/observe/log-file.ts","src/observe/logger.ts","src/observe/metrics.ts"]} -->
# src/observe

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides correlation IDs, leveled JSON-line logging with file and stderr sinks, and in-memory metrics with snapshot validation for the codebase in `src/observe`.

## Interface

- `src/observe/ids.ts` exports `newCorrelationId()`, which returns `randomUUID()` from `node:crypto`, and `isCorrelationId(value)`, a type guard accepting strings matching `/^[A-Za-z0-9_-]{1,64}$/`.
- `src/observe/logger.ts` exports `LogLevel`, `LogFailureCategory`, `LogSink`, `LogFields`, `Logger`, `LoggerOptions`, `createLogger(options)`, `nullLogger`, and `parseLogLevel(raw)`. `createLogger` takes a sink, level, and `now()` clock; within the given source, sinks produced by `src/observe/log-file.ts` satisfy its `LogSink` interface (`write(line): boolean`, optional `lastFailure()`).
- `src/observe/log-file.ts` exports `DEFAULT_LOG_MAX_BYTES` (4 MiB), `FileSinkFs`, `FileSinkOptions`, `createFileSink(options)` returning a `LogSink` with `close()` and `lastFailure()`, and `createStderrSink(stream)` returning a `LogSink` with `lastFailure()`. `FileSinkOptions.fs` allows partial override of the default `node:fs`-backed implementation.
- `src/observe/metrics.ts` exports `BUCKET_UPPER_BOUNDS_MS`, `PROBE_FAILED_REASON`, `createMetrics(options)`, `isMetricsSnapshot(value)`, and types including `HealthVerdict`, `LoggedToolName`, `ToolCallOutcome`, `Timing`, `MetricsSnapshot`, `Metrics`, and per-area count/row types. `createMetrics` takes `now()` and `monotonicMs()`. No call sites outside this module are shown in the given source.

## Contracts

- `src/observe/logger.ts` filters events below the configured level rank (debug <​ info <​ warn <​ error). `formatLine` assembles each line manually as `ts`, `level`, `event`, then `code` when present, then other fields; `ownFields` drops `ts`/`level`/`event` from bound and per-call fields while keeping `code`, and `undefined` values are omitted. Non-reserved values pass through `redactValue`, values under keys matching `SENSITIVE_KEY_PATTERN` are replaced with `REDACTED`, and `event` passes through `redactString`.
- `createLogger`'s `emit` catches failures from formatting (counted as `emit`) and from `sink.write` returning false or throwing (counted under `sink.lastFailure()` if provided, else `sink`), incrementing a drop counter shared with all children. `child(fields)` catches field-copy failures, counts `child`, and falls back to the parent's bound fields. `parseLogLevel` returns `info` with `invalid: false` for absent/empty input, `info` with `invalid: true` for unrecognized input, and matches case-insensitively after trimming.
- `src/observe/log-file.ts` opens the log with `O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW|O_NONBLOCK` at mode `0600`, applies `fchmod` 0600, and refuses paths where `lstat` or `fstat` shows a non-regular file (missing paths are not refused). It tracks size from `fstat` plus bytes written; when `size > 0` and the next line would exceed `maxBytes`, it renames the file to `<​path>.1`, closes, and reopens. A partial write or a pre-existing tail not ending in `\n` sets `needsBoundary`, causing a `\n` to be written before the next record unless rotation intervenes. All failures return `false` and set `lastFailure()` to the stage category (`open`, `rotate`, `close`, `write`); `close()` also returns `false` with category `close` on failure. `createStderrSink` returns `false` with category `stderr` only on a synchronous throw from `stream.write`.
- `src/observe/metrics.ts` silently ignores records outside its closed vocabularies: unknown control methods, states, outcomes, boot host/transport/phase values, health codes, verdicts, and lease/refresh/revive/reconcile outcomes are dropped; unknown tool names are recorded as `unknown` and unknown error codes are omitted. Durations pass through `finiteMs` (non-finite becomes 0, negatives clamp to 0) except `recordStatusLatency`, which rejects non-finite or negative durations. Row maps for host boot, status latency, session health, and session drift each cap new rows at 256 (updates to existing rows still apply). `recordHealAttempt` and `recordDriftDetected` only affect existing rows; `forgetSession` deletes only the health and drift rows. `snapshot()` returns schema `1`, sorted row arrays, fresh object copies, and `bucketCounts` of length `BUCKET_UPPER_BOUNDS_MS.length + 1`.
- `isMetricsSnapshot` requires the base key set and `schema === 1`, allows the optional keys `hostBoot`, `statusLatency`, `sessionHealth`, `sessionDrift`, `refresh`, `revive`, `reconcile`, `leases`, `warmPool`, `heartbeats`, and `events`, enforces that `hostBoot` and `timings.hostBootMs` are present or absent together, checks each row's keys and vocabulary membership, and requires timing bounds to equal `BUCKET_UPPER_BOUNDS_MS` exactly. `isWarmPoolCounts` additionally tolerates a `claims` key if finite, without requiring it.

## Connections

- `src/observe/ids.ts` depends only on `node:crypto`. `src/observe/log-file.ts` depends on `node:buffer`, `node:fs`, and types from `src/observe/logger.ts`.
- `src/observe/logger.ts` imports `ErrorCode` from `src/core/errors.ts` and `REDACTED`, `SENSITIVE_KEY_PATTERN`, `redactString`, and `redactValue` from `src/audit/redact.ts`.
- `src/observe/metrics.ts` imports `ERROR_CODES`/`ErrorCode` from `src/core/errors.ts`, `STATES`/`State` from `src/core/states.ts`, `CONTROL_METHODS`/`ControlMethod` from `src/daemon/channel.ts`, and boot-report guards and types from `src/host/boot-report.ts`. The contents of those imported modules are not shown here.

## Review notes

- Check that any change to key ordering, reserved-key handling, or redaction in `src/observe/logger.ts` keeps the hand-assembled prefix order and that new failure paths increment the shared drop counter with the correct category rather than throwing.
- Check file-sink changes against descriptor lifecycle: `needsBoundary` handling across partial writes, rotation, and reopen, plus `lastFailure` being reset at the start of each `write`/`close`.
- Check that new metrics record methods keep the closed-vocabulary guards and row caps, and that `createMetrics().snapshot()` and `isMetricsSnapshot` stay in agreement on required versus optional keys, especially the `hostBoot`/`hostBootMs` pairing.
- Check that any change to `BUCKET_UPPER_BOUNDS_MS` is reflected consistently in timing creation, freezing, and validation.

<!-- openwiki:generated -->

## Files

- `src/observe/ids.ts`
- `src/observe/log-file.ts`
- `src/observe/logger.ts`
- `src/observe/metrics.ts`
