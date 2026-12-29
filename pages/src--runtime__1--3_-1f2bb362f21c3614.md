<!-- openwiki:v1 {"module":"src/runtime (1/3)","sourcesHash":"5077c639ce9cf77c9b78b346db03365d481f59c326216685befc06432b2573ad","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/runtime/agentos-driver.ts","src/runtime/agentos-probe.ts","src/runtime/agentos-runner.ts","src/runtime/agentos-workload.ts","src/runtime/agentos.ts","src/runtime/budget-resources.ts","src/runtime/config-file.ts","src/runtime/config.ts","src/runtime/create-evidence.ts","src/runtime/dataplane-scripts.ts","src/runtime/desktop-attach.ts","src/runtime/desktop-transport.ts","src/runtime/egress-contract.ts","src/runtime/egress-phase-store.ts","src/runtime/egress.ts","src/runtime/exec-watchdog.ts","src/runtime/gateway-config.ts"]} -->
# src/runtime (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon runtime for AgentOS sandboxes, configuration loading, egress and phase confinement, desktop attach, and in-sandbox helper workloads.

## Interface

- `src/runtime/agentos.ts` exports the `AgentOsDriver` port, `AgentOsSupervisor`, and backoff constants. The supervisor calls only the driver port for `create`, `start`, `alive`, `stop`, `runnerExited`, `gatewayAnswers`, `driverAnswers`, and optional `gatewayHoldsSandbox`.
- `src/runtime/agentos-driver.ts` exports `createOpenShellAgentOsDriver`, `answerOfConnectError`, `DEFAULT_AGENTOS_RUNNER_PATH`, `DEFAULT_AGENTOS_PROBE_PATH`, and `GATEWAY_STATUS_TIMEOUT_MS`. It implements `AgentOsDriver` using injected OpenShell and runner-child ports.
- `src/runtime/agentos-workload.ts` exports `spawnRunnerChild`, `productionRunnerChild`, `RunnerChild`, `RunnerProcess`, `SpawnProcess`, and `RunnerChildSpawner`.
- `src/runtime/agentos-runner.ts` and `src/runtime/agentos-probe.ts` are standalone sandbox programs with no exports; the runner creates an `AgentOs` VM and writes a heartbeat, and the probe exits from heartbeat freshness.
- `src/runtime/config.ts` exports `loadRuntimeConfig`, `runtimeRootsOf`, `retiredKeyNotes`, and `describeRuntimeConfigProblems`; `src/runtime/config-file.ts` exports `readRuntimeConfigFile`.
- `src/runtime/egress.ts` exports `validateEgressAllow` and `renderNetworkPolicies`; `src/runtime/budget-resources.ts` exports `containerResourcesOf`; `src/runtime/gateway-config.ts` exports `renderRealmGatewayConfig` and `realmGatewayPkiPaths`.
- `src/runtime/egress-contract.ts` exports `PhaseEgressContracts` and `phaseEgressFor`; `src/runtime/egress-phase-store.ts` exports `egressPhaseStore`, `readPersistedEgressPhase`, and `linkDigest`.
- `src/runtime/create-evidence.ts` exports `attachRuntimeEvidence` and `OCI_RUNTIME_FIELD`; `src/runtime/dataplane-scripts.ts` exports workload argv builders and parsers; `src/runtime/exec-watchdog.ts` exports `watchdogWorkload`.
- `src/runtime/desktop-attach.ts` exports state, refusal, probe, and record-validation functions; `src/runtime/desktop-transport.ts` exports `decideDesktopAttach`, `probeDesktopTransport`, and `runDesktopAttachRoute`.

## Contracts

- Positive finite timeouts are enforced with `RangeError` in the supervisor and driver factory. Invalid configuration, egress rules, gateway input, budgets, watchdog arguments, and persisted phase records throw or return `SCHEMA_INVALID` as coded.
- `loadRuntimeConfig` accepts only a closed key set, requires a digest-pinned image matching `@​sha256:` plus 64 lowercase hex characters, requires absolute `stateDir` and `workspaceRoot`, requires optional quotas to be positive integers, and rejects overlapping explicit roots.
- The supervisor retries only the initial start, holds after five consecutive failures with `AGENTOS_CRASH_LOOP`, and resets failures after 60,000 ms continuously alive. After the initial start, `check` does not restart; runner exit or failed probe holds the supervisor and throws `AGENTOS_CRASH_LOOP` or `OPENSHELL_GATEWAY_LOST`, preserving typed `RealmError` codes and the identity-denied cause when present.
- Per-session driver state serializes starts and stops for that session only. A stop increments the stop count, detaches the held child before terminating it, overtakes in-flight starts, and makes later start failure use `OPENSHELL_START_FAILED`; failed child cleanup makes stop throw `AGENTOS_STOP_FAILED`.
- Driver `create` waits for the sandbox name to disappear from the gateway listing within the bounded release window, then runs one create argv within `timeoutMs`; non-zero, rejected, or timed-out outcomes become `OPENSHELL_START_FAILED`, with identity denial carried as cause when stderr matches.
- `PhaseEgressContracts.switchTo` allows only graph successors, writes audit begin/end lines around persistence, restores the prior persisted record if the end-line path fails, and returns `switched: false` without writes for the current phase. `decide` throws `EGRESS_DENIED` unless host and port exactly match an effective rule.
- The probe returns exit 0 only when `/tmp/realm-agentos/heartbeat` mtime age is between 0 and 15,000 ms. The runner rewrites that path every 5,000 ms through a staging rename, exits 0 after VM disposal on `SIGTERM`/`SIGINT`, and exits 1 with a fixed stderr line on failures handled in code.
- `RunnerChild.terminate` sends `SIGTERM`, waits one grace period, sends `SIGKILL`, waits again, and returns `CLEANUP_FAILED` for non-`ESRCH` group-signal errors or a child still not exited.
- Desktop attach requires a gate check before probing in `runDesktopAttachRoute`, requires the last three probe attempts within 30,000 ms, stores only a SHA-256 token hash, and returns `POLICY_DENIED` or `REALM_NOT_ACTIVE` refusal objects on the coded refusal paths.

## Connections

- Core helpers: `src/core/errors.ts`, `src/core/timeout.ts`, `src/core/backoff.ts`, `src/core/confinement-graph.ts`, `src/core/canonical-json.ts`, and `src/core/phase-retirement.ts`.
- Runtime and session seams: `src/runtime/openshell.ts` argv builders and sandbox naming, `src/runtime/session-execution.ts`, `src/session/runner-record.ts`, `src/session/proc-identity.ts`, `src/session/paths.ts`, and `src/runtime/hardening.ts`.
- Audit and filesystem seams: `src/audit/log.ts`, `src/audit/redact.ts`, `src/audit/chain.ts`, `src/audit/receipt-anchor.ts`, `src/fs/atomic-write.ts`, and `src/fs/root.ts`.
- External and platform inputs shown in code: Node built-ins, `@​rivet-dev/agentos-core` in `src/runtime/agentos-runner.ts`, injected `OpenShellRunner`, injected `RunnerChildSpawner`, injected sleep/random/clock functions, and caller-supplied OCI-config and `/proc` readers.

## Review notes

- Check the duplicated heartbeat path and timing constants in `src/runtime/agentos-probe.ts` and `src/runtime/agentos-runner.ts` together; the code keeps separate copies.
- Check every new driver call for an explicit bound, per-session sandbox naming, and whether rejections, timeouts, and non-zero exits collapse to the intended catalogue code without leaking raw child or runner text.
- Check start/stop ordering changes against the stop-count, in-flight start/stop, epoch, and classification fields; concurrent checks and stops are part of the coded behaviour.
- Check configuration, egress, gateway, and phase-store changes for closed key sets, exact validation order, deterministic rendering order, audit-before-swap ordering, hash-chain digest inputs, and failure restoration.
- Check desktop changes for gate-before-probe order, timeout symbol use, record key closure, and that raw tokens never enter returned records or responses.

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
- `src/runtime/dataplane-scripts.ts`
- `src/runtime/desktop-attach.ts`
- `src/runtime/desktop-transport.ts`
- `src/runtime/egress-contract.ts`
- `src/runtime/egress-phase-store.ts`
- `src/runtime/egress.ts`
- `src/runtime/exec-watchdog.ts`
- `src/runtime/gateway-config.ts`
