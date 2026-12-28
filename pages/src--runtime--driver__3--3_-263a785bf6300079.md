<!-- openwiki:v1 {"module":"src/runtime/driver (3/3)","sourcesHash":"e2ce124243a198b71de92e1ba367044709109f6006f6ea5be88b0339f17853d3","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/runtime/driver/server.ts","src/runtime/driver/supervisor.ts"]} -->
# src/runtime/driver (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the driver's Unix-socket gRPC server and the spawning and stopping of per-sandbox supervisor processes in `src/runtime/driver/server.ts` and `src/runtime/driver/supervisor.ts`.

## Interface

`src/runtime/driver/server.ts` exports `startSocketServer(socketPath, services, options)` returning a `SocketServer` with `socketPath` and idempotent `close()`, `accountUid()`, `prepareParent(parent, uid)`, `SHUTDOWN_GRACE_MS` (`3000`), and the types `BoundService`, `SocketServer`, and `SocketServerOptions`. `startSocketServer` registers each `BoundService` on a new `Server` via `server.addService`.

`src/runtime/driver/supervisor.ts` exports `spawnSupervisor(options)` returning a `SupervisorHandle` (`exited`, `hasExited()`, `stop()`), `assertSha256OfFile(path, expectedSha256)`, `endSupervisorProcess(child, exited, bounds)`, `launchSandboxSupervisor(runtime, launch)`, and the types `SupervisorSpawn`, `SupervisorHandle`, and `SandboxSupervisorLaunch`. `launchSandboxSupervisor` is the only internal caller shown of `runtime.spawnSupervisor`; `spawnSupervisor` internally calls `assertSha256OfFile` and `endSupervisorProcess`.

## Contracts

In `src/runtime/driver/server.ts`, `startSocketServer` throws `SCHEMA_INVALID` for a non-absolute `socketPath` or a non-finite or negative `shutdownGraceMs`, and `accountUid` throws `SCHEMA_INVALID` when `process.getuid` is absent or returns `undefined`. `prepareParent` creates a missing parent with mode `0o700`, throws `SCHEMA_INVALID` if creation fails or if the path is missing after creation, a symbolic link, not a directory, or owned by another uid, and chmods an existing directory to `0o700` when its permission bits differ. `clearStaleSocket` accepts a missing path, throws `SCHEMA_INVALID` for a non-socket or foreign-owned path, throws `LOCK_CONFLICT` when a connection to the socket succeeds or the probe fails with any code other than `ECONNREFUSED`/`ENOENT`, and otherwise unlinks the socket. `bindSocket` sets umask `0o177` only around `bindAsync` with `unix:` address and insecure credentials, restores the previous umask in `finally`, and maps bind errors to `SCHEMA_INVALID`. `verifySocket` throws `SCHEMA_INVALID` for a missing, non-socket, or foreign-owned path and chmods to `0o600` when needed; on its failure `startSocketServer` attempts `closeAndRemove`, rethrows the original error if that succeeds, and otherwise adds a cleanup note via `addCleanupNote` and throws the refusal. `closeAndRemove` calls `tryShutdown`, force-shuts-down after `graceMs`, rejects `CLEANUP_FAILED` on a `tryShutdown` error, and on success unlinks via `removeOwnSocket`, which ignores missing or non-socket paths and `ENOENT` and maps other unlink errors to `CLEANUP_FAILED`.

In `src/runtime/driver/supervisor.ts`, `assertSha256OfFile` throws `SCHEMA_INVALID` when the file cannot be read or its lowercase hex SHA-256 differs from the expected value. `spawnSupervisor` verifies `expectedSha256` before spawning, opens `logPath` with `O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW` at mode `0o600` writing a timestamped separator line, and falls back to `"ignore"` output while logging when opening or writing fails. It spawns with copied args and environment, `shell: false`, `windowsHide: true`, and piped stdin, closes the parent log descriptor after the spawn attempt, rejects with `OPENSHELL_START_FAILED` on a child `error` event, and resolves on the `spawn` event. `endSupervisorProcess` sends `SIGTERM`, waits `graceMs` (default `5000`), then sends `SIGKILL` and waits `killWaitMs` (default `5000`) via `withTimeout` with code `CLEANUP_FAILED`.

## Connections

`src/runtime/driver/server.ts` depends on `@​grpc/grpc-js` (`Server`, `ServerCredentials`), `node:fs`, `node:net`, `node:path`, `../../core/errors.js` (`RealmError`, `makeRealmError`), and `./compute-driver-state.js` (`addCleanupNote`).

`src/runtime/driver/supervisor.ts` depends on `node:crypto`, `node:child_process`, `node:fs`, `node:path`, `../../core/errors.js`, `../../core/timeout.js` (`withTimeout`), `./refusal.js` (supervisor log functions), `./runtime-channel.js` (`supervisorArguments`, `supervisorEnvironment`), and `./secret-store.js` (`SUPERVISOR_LOG_NAME`).

## Review notes

Check changes to the process-wide umask window in `bindSocket`, the `lstat`-based type and ownership checks before any `unlinkSync`, and that `removeOwnSocket` checks only socket type. Verify `closeAndRemove` still settles once, clears its timer, and handles `graceMs` of zero. In `src/runtime/driver/supervisor.ts`, check the hash-then-spawn-by-path sequence in `spawnSupervisor`, log descriptor closure on every spawn path, that child `error` handling distinguishes pre- and post-`spawn` state, and the `SIGTERM`-to-`SIGKILL` bounds in `endSupervisorProcess`.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/server.ts`
- `src/runtime/driver/supervisor.ts`
