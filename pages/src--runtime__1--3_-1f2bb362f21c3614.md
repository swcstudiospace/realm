<!-- openwiki:v1 {"module":"src/runtime (1/3)","sourcesHash":"0370e8732288fa777052cfcfe8a7b504751d7457920e2ac166a5b428dffd9e31","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/runtime/agentos-driver.ts","src/runtime/agentos-probe.ts","src/runtime/agentos-runner.ts","src/runtime/agentos-workload.ts","src/runtime/agentos.ts","src/runtime/bounded-output.ts","src/runtime/budget-resources.ts","src/runtime/config-file.ts","src/runtime/config.ts","src/runtime/create-evidence.ts","src/runtime/dataplane-scripts.ts","src/runtime/desktop-attach.ts","src/runtime/desktop-transport.ts","src/runtime/egress-contract.ts","src/runtime/egress-phase-store.ts","src/runtime/egress.ts","src/runtime/exec-watchdog.ts"]} -->
# src/runtime (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon runtime: sandbox creation and supervision, runtime configuration, egress policy, and in-sandbox helpers.

## Interface

- `src/runtime/agentos.ts` exports the `AgentOsDriver` port and `AgentOsSupervisor`. The supervisor calls the driver's `create`, `start`, `alive`, `stop`, and `runnerExited`, plus the optional classification probes `gatewayAnswers`, `driverAnswers`, and `gatewayHoldsSandbox`.
- `src/runtime/agentos-driver.ts` exports `createOpenShellAgentOsDriver`, which implements `AgentOsDriver`, plus `answerOfConnectError`, `DEFAULT_AGENTOS_RUNNER_PATH`, `DEFAULT_AGENTOS_PROBE_PATH`, and `GATEWAY_STATUS_TIMEOUT_MS`. `src/runtime/agentos-workload.ts` exports `spawnRunnerChild`, `productionRunnerChild`, and the `RunnerChild`, `RunnerProcess`, and `RunnerChildSpawner` types used by that driver.
- `src/runtime/agentos-runner.ts` is the in-sandbox workload: it creates one `AgentOs` VM and writes a heartbeat. `src/runtime/agentos-probe.ts` is its liveness probe, exiting `0` or `1` from heartbeat freshness.
- `src/runtime/config.ts` exports `RuntimeConfig`, `loadRuntimeConfig`, `runtimeRootsOf`, `retiredKeyNotes`, and `describeRuntimeConfigProblems`; `src/runtime/config-file.ts` exports `readRuntimeConfigFile`, returning parsed JSON unvalidated.
- `src/runtime/egress.ts` exports `validateEgressAllow` and `renderNetworkPolicies`. `src/runtime/egress-contract.ts` exports `PhaseEgressContracts` and `phaseEgressFor`; `src/runtime/egress-phase-store.ts` exports `egressPhaseStore`, `readPersistedEgressPhase`, and `linkDigest`.
- `src/runtime/bounded-output.ts` exports `BoundedOutput`; `src/runtime/budget-resources.ts` exports `containerResourcesOf`; `src/runtime/create-evidence.ts` exports `attachRuntimeEvidence` and `OCI_RUNTIME_FIELD`; `src/runtime/dataplane-scripts.ts` exports bash workload builders and parsers; `src/runtime/desktop-attach.ts` and `src/runtime/desktop-transport.ts` export desktop state, refusal, validation, and attach-route functions; `src/runtime/exec-watchdog.ts` exports `watchdogWorkload`.

## Contracts

- `createOpenShellAgentOsDriver` and `AgentOsSupervisor` reject non-positive or non-finite timeouts with `RangeError`. The driver keeps one `SessionRunner` per session ID; starts that overlap without an intervening stop join one attempt, a stop increments the stop count so overtaken starts fail, and `stop()` runs no OpenShell command.
- Driver `create` waits, bounded by `nameReleaseMs` and the caller timeout, for the gateway to stop listing `realm-<​sessionId>` before invoking the create argv, and maps failure to `OPENSHELL_START_FAILED`, with `IDENTITY_DENIED_CAUSE` when stderr matches the identity-denial check. Starts refuse when `stateDir` is absent and fail if the runner record cannot be written.
- Supervisor `start` retries failed starts with backoff and throws `AGENTOS_CRASH_LOOP` at five consecutive failures. `check` is terminal after the initial start: an exited runner or failed probe holds the supervisor and throws `AGENTOS_CRASH_LOOP` or `OPENSHELL_GATEWAY_LOST` after classification, preserving a typed `RealmError` code instead of reclassifying it. `stop` throws `AGENTOS_STOP_FAILED` on driver failure.
- Probe and runner share `HEARTBEAT_PATH` (`/tmp/realm-agentos/heartbeat`) and freshness is computed from `/proc/uptime`: the probe accepts ages from `0` to `15_000` ms; the runner rewrites the heartbeat every `5_000` ms via a staging file and rename.
- `BoundedOutput` retains at most `OPENSHELL_OUTPUT_LIMIT_BYTES` and continues accepting chunks after truncation. `loadRuntimeConfig` enforces a closed key set, digest-pinned image syntax, absolute paths, positive-integer quotas, and `maxSessions <​= 64`, throwing `SCHEMA_INVALID` without echoing values. `validateEgressAllow` rejects wildcards, IPv6, `localhost`, non-canonical IPv4 forms, and listed private/reserved ranges. `PhaseEgressContracts.switchTo` admits only successor phases, writes the audit pair before swapping, and persists only after successful audit and store writes.
- Desktop attach refuses with `POLICY_DENIED` when the capability gate is absent or rejects, and with the attach refusal when probing or record validation fails; records reject unknown keys with `SCHEMA_INVALID`.

## Connections

These files depend on `src/core/errors.ts`, `src/core/timeout.ts`, `src/core/backoff.ts`, `src/core/confinement-graph.ts`, and `src/core/canonical-json.ts` for errors, bounding, retry timing, and digests. Sandbox-facing behaviour depends on `src/runtime/openshell.ts` for argv builders and on `src/runtime/session-execution.ts` for identity-denial and environment selection. Persistence and evidence use `src/session/runner-record.ts`, `src/session/proc-identity.ts`, `src/audit/log.ts`, `src/audit/redact.ts`, `src/audit/receipt-anchor.ts`, and `src/fs/atomic-write.ts`. Configuration and egress connect to `src/contract/validate.ts` and `src/runtime/hardening.ts`. The in-sandbox runner imports only `@​rivet-dev/agentos-core` and Node built-ins; the probe imports only Node built-ins.

## Review notes

Check that per-session state in `src/runtime/agentos-driver.ts` is never shared across session IDs, that stop/start interleavings still increment and compare the stop count, and that timeouts remain bounded on every OpenShell and socket call. Verify the heartbeat path and interval stay synchronised between `src/runtime/agentos-runner.ts` and `src/runtime/agentos-probe.ts`. Confirm identity-denial handling still distinguishes typed internal failures from gateway loss in `src/runtime/agentos.ts`. When changing config or egress, verify closed-key rejection, no value echoing in errors, overlap checks, IPv4 range refusals, and audit-before-swap ordering. For desktop changes, confirm the raw token never enters records, receipts, or logs, and that all refusal paths remain single-coded with no partial state.

<!-- openwiki:generated -->

## Files

- `src/runtime/agentos-driver.ts`
- `src/runtime/agentos-probe.ts`
- `src/runtime/agentos-runner.ts`
- `src/runtime/agentos-workload.ts`
- `src/runtime/agentos.ts`
- `src/runtime/bounded-output.ts`
- `src/runtime/budget-resources.ts`
- `src/runtime/config-file.ts`
- `src/runtime/config.ts`
- `src/runtime/create-evidence.ts`
- `src/runtime/dataplane-scripts.ts`
- `src/runtime/desktop-attach.ts`
- `src/runtime/desktop-transport.ts`
- `src/runtime/egress-contract.ts`
- `src/runtime/egress-phase-store.ts`
- `src/runtime/egress.ts`
- `src/runtime/exec-watchdog.ts`
