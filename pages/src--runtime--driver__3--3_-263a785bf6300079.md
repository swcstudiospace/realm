<!-- openwiki:v1 {"module":"src/runtime/driver (3/3)","sourcesHash":"354aefe1bf23cf9c6f4a03584156a1d5053c157b19d03b61207999e426c868cd","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/runtime/driver/server.ts","src/runtime/driver/supervisor.ts"]} -->
# src/runtime/driver (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase binds the driver’s gRPC services to a Unix socket and spawns, logs, and stops per-sandbox supervisor processes in `src/runtime/driver/server.ts` and `src/runtime/driver/supervisor.ts`.

## Interface

- `src/runtime/driver/server.ts` exports `BoundService`, `SocketServer`, `SocketServerOptions`, `SHUTDOWN_GRACE_MS` (`3000`), `startSocketServer(socketPath, services, options)`, `accountUid()`, and `prepareParent(parent, uid)`. Within the shown code, `startSocketServer` calls `prepareParent`, `clearStaleSocket`, `bindSocket`, `verifySocket`, and `closeAndRemove`; the returned `SocketServer.close()` reuses one `closeAndRemove` promise.
- `src/runtime/driver/supervisor.ts` exports `SupervisorSpawn`, `SupervisorHandle`, `assertSha256OfFile(path, expectedSha256)`, `spawnSupervisor(options)`, `SandboxSupervisorLaunch`, `launchSandboxSupervisor(runtime, launch)`, and `endSupervisorProcess(child, exited, bounds?)`. `launchSandboxSupervisor` is the shown caller of `runtime.spawnSupervisor`; `spawnSupervisor`’s returned `stop()` calls `endSupervisorProcess`.

## Contracts

- `startSocketServer` rejects a non-absolute `socketPath` and a non-finite or negative `shutdownGraceMs` with `SCHEMA_INVALID`; `accountUid()` also throws `SCHEMA_INVALID` when `process.getuid` is unavailable. The default grace is `SHUTDOWN_GRACE_MS`.
- `prepareParent` creates a missing parent with mode `0700`, then rejects a symbolic link, non-directory, or foreign-owned path with `SCHEMA_INVALID`; an existing directory with other permission bits is changed to `0700`.
- A pre-existing socket path is rejected with `SCHEMA_INVALID` unless it is a socket owned by the current uid. If a connection probe succeeds it is rejected with `LOCK_CONFLICT`; if the probe reports `ECONNREFUSED` or `ENOENT`, the socket is unlinked as stale. Other probe errors reject with `LOCK_CONFLICT`.
- Binding temporarily sets the process umask to `0177` and restores the previous value in `finally`; bind errors become `SCHEMA_INVALID`. After binding, `verifySocket` rejects a missing, non-socket, or foreign-owned path with `SCHEMA_INVALID` and changes other modes to `0600`. On verification failure, `startSocketServer` attempts shutdown and removal; if that fails, it preserves a `RealmError` refusal or creates `SCHEMA_INVALID`, adds the cleanup note `SOCKET_NOT_REMOVED`, and throws it.
- `closeAndRemove` resolves after graceful shutdown and socket removal, rejects with `CLEANUP_FAILED` if `tryShutdown` errors, and after `graceMs` calls `forceShutdown()`, removes the path if it is still a socket, and resolves. A missing or non-socket path is not removed; unlink errors other than `ENOENT` become `CLEANUP_FAILED`. Repeated `close()` calls return the same promise.
- `assertSha256OfFile` throws `SCHEMA_INVALID` for an unreadable file or a digest mismatch. `spawnSupervisor` performs this check before opening the log or spawning; failures are logged as spawn failures and rejected. Child `error` before `spawn` rejects with `OPENSHELL_START_FAILED`; after `spawn`, the same handler runs but the already-resolved promise is unaffected. `exited` resolves on any exit, and `hasExited()` reflects the exit event.
- `endSupervisorProcess` sends `SIGTERM`, waits 5000 ms by default, then sends `SIGKILL` and waits another 5000 ms through `withTimeout(..., "CLEANUP_FAILED")`. `stop()` is a no-op when `exitCode` or `signalCode` is already set.
- Supervisor logs are opened with `O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW` at mode `0600`, truncated when over 10 MiB, and prefixed with a spawn separator. Open or write failure discards output and logs the failure. A 60-second unref’d interval rechecks size while running.

## Connections

- `src/runtime/driver/server.ts` depends on `@​grpc/grpc-js`, Node `fs`, `net`, and `path`, `RealmError`/`makeRealmError` from `../../core/errors.js`, and `addCleanupNote` from `./compute-driver-state.js`.
- `src/runtime/driver/supervisor.ts` depends on Node `crypto`, `child_process`, `fs`, and `path`, error and timeout helpers from `../../core/`, logging functions from `./refusal.js`, argument/environment builders from `./runtime-channel.js`, and `SUPERVISOR_LOG_NAME` from `./secret-store.js`.

## Review notes

- Check changes to path, uid, mode, and probe logic for races between `lstat`, connect, unlink, bind, and `chmod`, and check that umask restoration still happens on every bind outcome.
- Check `closeAndRemove` for single settlement, timer clearing, force-shutdown behaviour, and the fact that removal tests only `isSocket()`, not ownership or identity.
- Check supervisor changes for hash-to-spawn ordering by path, parent-side closing of the log descriptor, interval cleanup on exit and pre-spawn error, exact environment copying, and preservation of the `SIGTERM`-then-`SIGKILL` bounds.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/server.ts`
- `src/runtime/driver/supervisor.ts`
