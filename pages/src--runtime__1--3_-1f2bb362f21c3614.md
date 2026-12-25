<!-- openwiki:v1 {"module":"src/runtime (1/3)","sourcesHash":"1040abccbe76174b203f0f82a0beb406fcff6c73d3ccd3cfdfb7bd77a1b58eaf","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/runtime/agentos-driver.ts","src/runtime/agentos-probe.ts","src/runtime/agentos-runner.ts","src/runtime/agentos-workload.ts","src/runtime/agentos.ts","src/runtime/budget-resources.ts","src/runtime/config-file.ts","src/runtime/config.ts","src/runtime/create-evidence.ts","src/runtime/desktop-attach.ts","src/runtime/desktop-transport.ts","src/runtime/egress-contract.ts","src/runtime/egress-phase-store.ts","src/runtime/egress.ts","src/runtime/exec-watchdog.ts","src/runtime/gateway-config.ts"]} -->
# src/runtime (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon runtime for AgentOS sandboxes, configuration loading, egress control, desktop attach, and gateway configuration rendering.

## Interface

- `src/runtime/agentos.ts` exports `AgentOsDriver`, `AgentOsSupervisor`, and constants `AGENTOS_BACKOFF_BASE_MS`, `AGENTOS_BACKOFF_CAP_MS`, `AGENTOS_MAX_CONSECUTIVE_FAILURES`, `AGENTOS_STABLE_WINDOW_MS`. The supervisor calls the driver port's `create`, `start`, `alive`, `stop`, `runnerExited`, `gatewayAnswers`, `driverAnswers`, and optional `gatewayHoldsSandbox`.
- `src/runtime/agentos-driver.ts` exports `createOpenShellAgentOsDriver`, `answerOfConnectError`, `DEFAULT_AGENTOS_RUNNER_PATH`, `DEFAULT_AGENTOS_PROBE_PATH`, and `GATEWAY_STATUS_TIMEOUT_MS`. `src/runtime/agentos-workload.ts` exports `spawnRunnerChild` and `productionRunnerChild`.
- `src/runtime/agentos-runner.ts` and `src/runtime/agentos-probe.ts` export nothing; both execute at load.
- `src/runtime/config.ts` exports `loadRuntimeConfig`, `runtimeRootsOf`, `retiredKeyNotes`, `describeRuntimeConfigProblems`, `RuntimeConfig`, and `RuntimeRoots`. `src/runtime/config-file.ts` exports `readRuntimeConfigFile`. `src/runtime/budget-resources.ts` exports `containerResourcesOf`.
- `src/runtime/egress.ts` exports `validateEgressAllow` and `renderNetworkPolicies`. `src/runtime/egress-contract.ts` exports `PhaseEgressContracts` and `phaseEgressFor`. `src/runtime/egress-phase-store.ts` exports `egressPhaseStore`, `readPersistedEgressPhase`, `linkDigest`, and `EGRESS_PHASE_END_TOOL`.
- `src/runtime/desktop-attach.ts` exports `desktopState`, `refuseAttach`, `refuseInput`, `attachProbeOk`, `bootWithoutMachineOk`, `isTokenHash`, `secretFree`, and `validateDesktopAttachRecord`. `src/runtime/desktop-transport.ts` exports `isLoopbackSocketTarget`, `tokenHashOf`, `decideDesktopAttach`, `probeDesktopTransport`, and `runDesktopAttachRoute`.
- `src/runtime/create-evidence.ts` exports `attachRuntimeEvidence` and `OCI_RUNTIME_FIELD`. `src/runtime/exec-watchdog.ts` exports `watchdogWorkload`. `src/runtime/gateway-config.ts` exports `realmGatewayPkiPaths`, `renderRealmGatewayConfig`, `BUILTIN_ISOLATION_BACKEND`, and `GATEWAY_ID_PATTERN`.

## Contracts

- `createOpenShellAgentOsDriver` and `AgentOsSupervisor` throw `RangeError` for non-positive or non-finite timeouts. The driver keeps one `SessionRunner` per session ID in a map; concurrent `start` calls join an in-flight start unless a `stop` intervened, and a `stop` increments a counter that overtakes pending starts.
- Driver `start` throws `OPENSHELL_START_FAILED` when `stateDir` is undefined, spawning fails, `recordSpawnedRunner` returns false, the child exits, a stop overtakes it, or no probe exits 0 before `startTimeoutMs`. Probe exit non-zero with `isIdentityDenial(probed.stderr)` adds `IDENTITY_DENIED_CAUSE`. `stop` throws `AGENTOS_STOP_FAILED` when `terminate` returns a `RealmError`.
- `AgentOsSupervisor.start` retries `driver.start` with `computeBackoffDelayMs`, counts failures, and throws `AGENTOS_CRASH_LOOP` at the fifth consecutive failure. `check` returns `false` when idle, stopped, held-classifying, or starting; otherwise a failed probe or exited runner moves it to held and throws the classified code. `stop` cancels entries in `inFlight` and throws `AGENTOS_STOP_FAILED` on driver failure.
- `src/runtime/agentos-probe.ts` exits 0 only when `statSync` on `/tmp/realm-agentos/heartbeat` gives age between 0 and 15000 ms. `src/runtime/agentos-runner.ts` writes that heartbeat every 5000 ms via a staging file and `renameSync`; `SIGTERM`/`SIGINT` dispose the VM and exit 0, other failures write `agentos runner failed` and exit 1.
- `loadRuntimeConfig` throws `SCHEMA_INVALID` for non-object inputs, keys outside its checked sets, non-digest image values failing its pattern, non-absolute paths, non-positive-integer quotas, or overlapping explicit roots. `readRuntimeConfigFile` throws `SCHEMA_INVALID` for non-files, files over 65536 bytes, or invalid JSON.
- `validateEgressAllow` throws `SCHEMA_INVALID` for non-array input, invalid hosts, or ports outside 1–65535. `renderNetworkPolicies` also throws `SCHEMA_INVALID` for non-absolute binaries and returns `{}` for an empty validated list.
- `PhaseEgressContracts.switchTo` returns unchanged for the current phase, writes an audit begin line first, throws `POLICY_DENIED` for non-successor targets, and restores the prior store record when the end-line write fails. `validateDesktopAttachRecord` returns `{ok:false, code:"SCHEMA_INVALID"}` for unknown keys or mistyped fields.

## Connections

- The driver depends on argv builders from `src/runtime/openshell.ts`, `withTimeout`/`dialWithin` from `src/core/timeout.ts`, `redactString` from `src/audit/redact.ts`, and runner records from `src/session/runner-record.ts`. `AgentOsSupervisor` depends on `src/core/backoff.ts`, `src/core/errors.ts`, and `realmSandboxName` from `src/runtime/openshell.ts`.
- `PhaseEgressContracts` depends on `validateEgressAllow` in `src/runtime/egress.ts`, `egressPhaseStore` in `src/runtime/egress-phase-store.ts`, and scope checks in `src/runtime/phase-scope.ts`. The store depends on audit anchoring in `src/audit/receipt-anchor.ts` and atomic writes in `src/fs/atomic-write.ts`.
- `src/runtime/desktop-transport.ts` depends on the pure functions in `src/runtime/desktop-attach.ts` and `withTimeout` from `src/core/timeout.ts`.

## Review notes

- Check that `/tmp/realm-agentos/heartbeat` and the 5000/15000 ms timing stay identical in `src/runtime/agentos-runner.ts` and `src/runtime/agentos-probe.ts`, since each defines its own copy.
- Check per-session ordering in `src/runtime/agentos-driver.ts` whenever `startInFlight`, `stopInFlight`, or `stops` changes, and check that `drivers`' `runners` map handling is intentional.
- Check any change to egress ranges, rule sorting, phase hash-chain fields, config key handling, or gateway TOML line order against existing persisted records and callers of the frozen return values.

<!-- openwiki:generated -->

## Files

- `src/runtime/agentos-driver.ts`
- `src/runtime/agentos-probe.ts`
- `src/runtime/agentos-runner.ts`
- `src/runtime/agentos-workload.ts`
- `src/runtime/agentos.ts`
- `src/runtime/budget-resources.ts`
- `src/runtime/config-file.ts`
- `src/runtime/config.ts`
- `src/runtime/create-evidence.ts`
- `src/runtime/desktop-attach.ts`
- `src/runtime/desktop-transport.ts`
- `src/runtime/egress-contract.ts`
- `src/runtime/egress-phase-store.ts`
- `src/runtime/egress.ts`
- `src/runtime/exec-watchdog.ts`
- `src/runtime/gateway-config.ts`
