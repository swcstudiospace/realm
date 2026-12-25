<!-- openwiki:v1 {"module":"src/runtime (3/3)","sourcesHash":"97fa4e6173e5ee1b735fc9a112e83156ab552c4e5947ddd8159d37a3248f070c","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/runtime/session-execution.ts","src/runtime/sweep.ts","src/runtime/teardown-stages.ts"]} -->
# src/runtime (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/runtime/session-execution.ts`, `src/runtime/sweep.ts`, and `src/runtime/teardown-stages.ts` compose per-session container execution, realm-wide container removal, and the time bounds for ending a session.

## Interface

- `src/runtime/session-execution.ts` exports `SessionExecution`, which implements `ExecutionService` with `create(req)`, `start(containerId, sandbox)`, `probe(containerId, sandbox)`, `stop(containerId, sandbox)`, and `destroy(containerId, sandbox)`. Its constructor takes `SessionExecutionOptions`: `libpod`, `runner`, optional `agentosFor`, `config`, optional `secretRoot`, `sandboxStateRoot`, `egressAllow`, optional `egressAllowSource`, `readProcStatus`, `readOciConfig`, `stopDeadlineMs`, `gatewayIdentityTimeoutMs`, `allowRootfulPodman`, and `resources`.
- `src/runtime/session-execution.ts` also exports `AGENTOS_WORKLOAD_BINARY`, `SessionContainers`, `SupervisorFor`, `HardeningFailedError`, `IdentityProperty`, `SessionProperty`, `SessionVerdict`, `ConformanceReaders`, `SessionExpectation`, `verdictOf`, `conformanceFailures`, `selectOpenShellEnvironment`, `spawnOpenShellRunner`, `productionOpenShellRunner`, `IDENTITY_DENIED_CAUSE`, `isIdentityDenial`, and `runSandboxExec`. Within the shown code, `create` calls `runOpenShellCreate` and `verifyOrRemove`; `verifyOrRemove` calls `conformanceFailures`; `productionOpenShellRunner` calls `selectOpenShellEnvironment` then `spawnOpenShellRunner`.
- `src/runtime/sweep.ts` exports `SweepClient`, `SWEEP_CALL_TIMEOUT_MS`, `removeAllRealmContainers(libpod, onRemoved?)`, and `listRealmContainers(libpod)`; `removeAllRealmContainers` calls `listRealmContainers` before and after removals.
- `src/runtime/teardown-stages.ts` exports `AGENTOS_STOP_DEADLINE_MS`, `CONTAINER_STOP_GRACE_MS`, `SANDBOX_DELETE_DEADLINE_MS`, `CONTAINER_END_CONFIRM_MS`, `CONTAINER_CONFIRM_POLL_MS`, and `SESSION_END_WORST_CASE_MS`; `src/runtime/session-execution.ts` imports the first five.

## Contracts

- `SessionExecution` constructor replaces `options.egressAllow` with `validateEgressAllow(options.egressAllow)` and throws `RangeError` when `stopDeadlineMs` or `gatewayIdentityTimeoutMs` is not positive and finite.
- `create` calls `requireAgentOs`, `requireSecretRoot`, and `requireSandboxStateRoot` before `loadRuntimeConfig`, `libpod.info`, `writePolicyDocument`, or `runOpenShellCreate`. Missing `agentosFor` throws `AGENTOS_NOT_CONFIGURED`; absent or non-absolute `secretRoot` or `sandboxStateRoot` throws `SCHEMA_INVALID`; non-absolute `req.workspaceRoot` throws `SCHEMA_INVALID`; a `realmSandboxName(req.idempotencyKey)` longer than `GATEWAY_SANDBOX_NAME_MAX_LENGTH` throws `SCHEMA_INVALID`.
- `create` builds `binding.rootless` as `info.rootless || allowRootfulPodman === true`, writes the policy document before `runOpenShellCreate`, records `pending.containerId` after that call returns, and calls `verifyOrRemove`. On an error between create and verification, it calls `deleteNamedSandbox(sandbox)`; if that returns false it throws `AGENTOS_STOP_FAILED` with `catalogueCodeOf(error)` as cause, otherwise it rethrows the original error. If a pending create was marked `stopped`, it runs `endContainer(..., "remove")` and then throws `OPENSHELL_START_FAILED`.
- `verifyOrRemove` returns only when `conformanceFailures` returns an empty array. For `inspect === null`, a thrown inspect, or a non-empty failure list, it calls `removeContainer(containerId, { force: true })`, then throws `HardeningFailedError(first, removeCause ?? inspectCause)` when a failure property exists, else `OPENSHELL_START_FAILED` with that cause.
- `start` and `probe` resolve the session with `sessionOf`, which throws `SCHEMA_INVALID` when `sessionOfRealmSandbox` returns `undefined`, before any libpod call. `start` throws `OPENSHELL_START_FAILED` when inspect is `null` or `isRunning` is false, otherwise awaits `agentos.start()`. `probe` returns `"unhealthy"` for a non-running container, returns `"healthy"` or `"unhealthy"` from `agentos.check()` for a running container, and when inspect is `null` throws `REALM_NOT_ACTIVE` with `IDENTITY_DENIED_CAUSE` unless `gatewayHoldsSandbox` returns exactly `true`.
- `gatewayHoldsSandbox` returns `null` on runner rejection, timeout, or non-zero exit, and otherwise checks whether trimmed non-empty stdout lines include the sandbox name.
- `stop` and `destroy` both call `endSession`; `requireSandbox` throws `AGENTOS_STOP_FAILED` before other steps when `sessionOfRealmSandbox` returns `undefined`. Ends for the same sandbox name run through `SandboxSerial.run` with `waitMs = 3 * stopDeadlineMs + SANDBOX_DELETE_DEADLINE_MS`. `settleCreatesFor` marks matching pending creates `stopped`, waits up to `stopDeadlineMs`, and reports `settled: false` on timeout. AgentOS stop, container step, and sandbox delete each produce a `StopStep`; `throwIfStopFailed` throws `AGENTOS_STOP_FAILED` with the first defined `causeCode` among failed steps.
- `containerStep` returns a failed step when inspect throws. In `stop` mode a `null` inspect returns `STEP_OK` without stopping; in `remove` mode it still calls `removeContainer(..., { force: true })`. A `PODMAN_MACHINE_DOWN` failure returns `STEP_OK` only when `containerEnded` observes `null` inspect, or for `stop` an ended status in `configured`, `created`, `exited`, or `stopped`, within `CONTAINER_END_CONFIRM_MS`.
- `deleteSessionSandbox` skips a second delete when `deletedSandboxes` already contains the name; `deleteNamedSandbox` adds the name only when `deleteSandbox` resolves true within `SANDBOX_DELETE_DEADLINE_MS`.
- `spawnOpenShellRunner` spawns `argv[0]` with `shell: false`, a frozen copy of the given environment, and `detached` set from `process.platform !== "win32"`. Captured stdout and stderr are each capped by `BoundedOutput` at `OPENSHELL_OUTPUT_LIMIT_BYTES`. On timeout it kills the process group where applicable and the child, rejecting with `OpenShellRunnerError` kind `"timed-out"` only when the group signal succeeded or was already gone (`ESRCH`), otherwise `"failed"`.
- `runSandboxExec` throws `SCHEMA_INVALID` unless `timeoutMs` is a positive integer, maps a runner rejection to `TOOL_TIMEOUT` for kind `"timed-out"` and `REALM_NOT_ACTIVE` otherwise, throws `TOOL_TIMEOUT` when elapsed time reaches `timeoutMs`, and throws `REALM_NOT_ACTIVE` with `IDENTITY_DENIED_CAUSE` when exit code is non-zero and `isIdentityDenial(stderr)` matches `unknown_identity` or `sandbox-removed`.
- `removeAllRealmContainers` force-removes each container from the first `listRealmContainers`, calls `onRemoved` after each successful removal and again for unreported ids absent from the second listing, throws `REALM_STOPPING` with the first removal code when the second listing is non-empty, and otherwise returns `{ removed: found.length, firstRemovalCode: removalFailure }`.

## Connections

- `src/runtime/session-execution.ts` depends on `node:child_process`, `node:path`, `../core/errors.js`, `../lifecycle/refresh-classify.js`, `../core/timeout.js`, `../fs/root.js`, `../core/ports.js`, `../contract/validate.js`, `../session/paths.js`, `./agentos.js`, `./config.js`, `./egress.js`, `./hardening.js`, `./libpod-client.js`, `./create-evidence.js`, `./kernel-caps.js`, `./seccomp-evidence.js`, `./driver/sandbox-binding.js`, `./exec-watchdog.js`, `./driver/sandbox-serial.js`, `./teardown-stages.js`, and `./openshell.js`.
- `src/runtime/sweep.ts` depends on `../core/errors.js`, `../core/timeout.js`, `./libpod-client.js`, and `./openshell.js`. It lists with `OPENSHELL_MANAGED_LABEL_KEY`/`OPENSHELL_MANAGED_LABEL_VALUE` and filters by `isRealmSandboxName(container.labels?.[OPENSHELL_SANDBOX_NAME_LABEL_KEY])`.
- `src/runtime/teardown-stages.ts` depends only on `./libpod-client.js` constants in the shown source: `DEFAULT_REQUEST_TIMEOUT_MS` and `FORCE_REMOVE_STOP_GRACE_SECONDS`. Its `SESSION_END_WORST_CASE_MS` is the sum of `createWait`, `agentosStop`, `containerStep`, `containerConfirm`, and `sandboxDelete` stage bounds.

## Review notes

- Check any change to refusal ordering in `create`, `start`, `probe`, `stop`, and `destroy` against the calls made before and after each throw, especially libpod, policy-file, runner, and AgentOS calls.
- Check changes to `pendingCreates`, `deletedSandboxes`, `pendingDeletes`, and `SandboxSerial` use for interleavings of `create` with `stop` or `destroy` on the same sandbox name.
- Check changes to `verifyOrRemove`, `verdictOf`, `identityFailureOf`, and `conformanceFailures` for property order, cause-code precedence, and whether removal still precedes the throw on create.
- Check changes to stage constants in `src/runtime/teardown-stages.ts` against the bounds consumed in `src/runtime/session-execution.ts`: `AGENTOS_STOP_DEADLINE_MS`, `SANDBOX_DELETE_DEADLINE_MS`, `CONTAINER_END_CONFIRM_MS`, `CONTAINER_CONFIRM_POLL_MS`, and `CONTAINER_STOP_GRACE_MS`.
- Check changes to `selectOpenShellEnvironment`, `OPENSHELL_ENV_NAMES`, `BoundedOutput`, `killProcessTree`, and `runSandboxExec` for environment names passed through, output caps, timeout mapping, and the two identity-denial literals.

<!-- openwiki:generated -->

## Files

- `src/runtime/session-execution.ts`
- `src/runtime/sweep.ts`
- `src/runtime/teardown-stages.ts`
