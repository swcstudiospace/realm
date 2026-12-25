<!-- openwiki:v1 {"module":"src/runtime/driver (3/3)","sourcesHash":"ea63ad827f7128a297efb3dd01c7c521d90ee0e7994f2bbcebe29ec0c61a0bb1","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/runtime/driver/supervisor.ts"]} -->
# src/runtime/driver (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/runtime/driver/supervisor.ts` starts and stops the per-sandbox host supervisor process and writes its output to a per-sandbox log.

## Interface (exported names and what calls them)

- `SupervisorSpawn`: input for one spawn: `binary`, `args`, whole replacement `env` (not merged), optional `expectedSha256`, optional `sandboxName`, optional `logPath`.
- `SupervisorHandle`: returned handle with `exited: Promise<​void>`, `hasExited(): boolean`, `stop(): Promise<​void>`.
- `assertSha256OfFile(path, expectedSha256)`: throws if the file digest differs.
- `spawnSupervisor(options)`: validates the pin, opens the log, spawns the process; `launchSandboxSupervisor` in the same file reaches it via `runtime.spawnSupervisor(options)` passed in by its caller, and both `create` and startup respawn are not in this file.
- `SandboxSupervisorLaunch`: `binary`, `gatewayEndpoint`, `gatewayCaPath`, `image`, `sandboxId`, `sandboxName`, `secretDir`, `sshSocketPath`.
- `launchSandboxSupervisor(runtime, launch)`: builds `logPath` as `join(secretDir, SUPERVISOR_LOG_NAME)`, `args` via `supervisorArguments`, and `env` via `supervisorEnvironment`, then calls `runtime.spawnSupervisor`.
- `endSupervisorProcess(child, exited, bounds?)`: used by the `stop()` closure returned from `spawnSupervisor`; defaults are `graceMs: 5000`, `killWaitMs: 5000`.

## Contracts (invariants and failure behaviour the code enforces)

- If `expectedSha256` is set, the binary is read and SHA-256 hashed by path immediately before spawning; an unreadable file or a digest mismatch throws/rejects with `SCHEMA_INVALID`, logs the spawn failure via `logSupervisorSpawnFailed`, and no process is started. Neither digest nor path is included in the error construction shown.
- The log is opened with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW` and mode `0o600`, then one separator line is written: ISO timestamp, the literal spawn text, and `sandbox=<​name>` only when `sandboxName` is defined. If there is no `logPath`, or open/write fails, the descriptor is closed if opened, `logSupervisorLogUnavailable` is logged with the error `code` or `"unknown"`, and spawning proceeds with stdout/stderr set to `"ignore"`.
- `spawn` is called with `shell: false`, `windowsHide: true`, `stdio: ["pipe", output, output]`, a copied `args` array, and a copied `env` object. The parent closes its log descriptor in a `finally` after `spawn` returns.
- The returned promise resolves only on the child's `"spawn"` event after `logSupervisorSpawned`; a child `"error"` before that event logs `logSupervisorSpawnFailed` and rejects with `OPENSHELL_START_FAILED`. The child `"exit"` handler sets the exited flag, calls `logSupervisorExited` with pid, code, and signal, and resolves `exited`.
- `stop()` returns immediately when `child.exitCode` or `child.signalCode` is non-null. Otherwise `endSupervisorProcess` sends `SIGTERM`, waits up to `graceMs` for exit, then sends `SIGKILL` and uses `withTimeout(exited, killWaitMs, "CLEANUP_FAILED")`, so a process still running after `killWaitMs` rejects with `CLEANUP_FAILED` rather than hanging.

## Connections (what it depends on)

- Node built-ins in `src/runtime/driver/supervisor.ts`: `node:crypto` (`createHash`), `node:child_process` (`spawn`), `node:fs` (`openSync`, `closeSync`, `readFileSync`, `writeSync`, `constants`), `node:path` (`join`).
- `src/core/errors.js` per the import: `makeRealmError` and `RealmError`; `src/core/timeout.js`: `withTimeout`.
- `src/runtime/driver/refusal.ts` per the import path `./refusal.js`: `logSupervisorExited`, `logSupervisorLogUnavailable`, `logSupervisorSpawned`, `logSupervisorSpawnFailed`.
- `src/runtime/driver/runtime-channel.ts` per `./runtime-channel.js`: `supervisorArguments`, `supervisorEnvironment`; `src/runtime/driver/secret-store.ts` per `./secret-store.js`: `SUPERVISOR_LOG_NAME`.

## Review notes (what to check when it changes)

- Hash-then-spawn ordering in `spawnSupervisor`: any change widening the gap between `readFileSync` hashing and `spawn` by path changes what the digest check covers; check both stay adjacent and before process creation.
- Log fallback: a failed open must still lead to a spawnable `output` value, the parent descriptor must still be closed exactly once, and the separator write failure must not leak an open descriptor.
- Race between `"error"`, `"spawn"`, and `"exit"`: `spawnedNow` gates only the failure log, while `reject` on a settled promise has no effect; verify resolve/reject behaviour and `hasExited()` state after each event order.
- Stop semantics: changes to `STOP_GRACE_MS`, `KILL_WAIT_MS`, signal order, or the `exitCode`/`signalCode` early-return affect whether awaiting callers can hang or proceed before exit.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/supervisor.ts`
