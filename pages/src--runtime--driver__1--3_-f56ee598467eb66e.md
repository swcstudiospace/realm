<!-- openwiki:v1 {"module":"src/runtime/driver (1/3)","sourcesHash":"991a2d2e6caea9d2127052026354fc3a9eb0e1c93611f4e1a037ae42d7726e4c","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/runtime/driver/admission.ts","src/runtime/driver/channel.ts","src/runtime/driver/compute-driver-create.ts","src/runtime/driver/compute-driver-output.ts","src/runtime/driver/compute-driver-state.ts","src/runtime/driver/compute-driver.ts","src/runtime/driver/fs-guards.ts","src/runtime/driver/grpc-status.ts","src/runtime/driver/isolation/json.ts","src/runtime/driver/isolation/launch.ts","src/runtime/driver/lifecycle-guards.ts","src/runtime/driver/lifecycle-helpers.ts"]} -->
# src/runtime/driver (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the realm's OpenShell `ComputeDriver` gRPC service, including create validation, runtime channel preparation, sandbox registry and observation, and filesystem guards.

## Interface

- `src/runtime/driver/compute-driver.ts`: exports `COMPUTE_DRIVER_SERVICE_NAME`, `isImplementationVersion`, `ComputeDriverConfig`, `RuntimeHost`, `ComputeDriverDeps`, `GetCapabilitiesRequest`, `ResourceQuantityMessage`, `DriverSandboxMessage`, `DriverSandboxOut`, `SandboxRecord`, `loadComputeDriverService`, `protoIncludeDirectory`, `ComputeDriver`, and `computeDriverImplementation`. The last binds `GetCapabilities`, `AuthenticateSandbox`, `ValidateSandboxCreate`, `GetSandbox`, `ListSandboxes`, `CreateSandbox`, `StopSandbox`, `StartSandbox`, `DeleteSandbox`, `WatchSandboxes`, `EnsureWorkspace`, and `DeleteWorkspace` to driver methods; `AuthenticateSandbox` always rejects as unimplemented.
- `src/runtime/driver/admission.ts`: exports `DRIVER_ADMISSION_ACKNOWLEDGEMENT`, returned by `ComputeDriver.getCapabilities` as `resource_admission_policy`.
- `src/runtime/driver/compute-driver-create.ts`: exports `isDesktopImageRef`, `DriverResourceConfig`, `CreatePlan`, `atStage`, `planCreate`, and `runtimeKeysOf`; `planCreate` and `runtimeKeysOf` are called by `ComputeDriver.validateSandboxCreate`, `createSandbox`, and `buildSandbox`.
- `src/runtime/driver/channel.ts`: exports `ChannelPaths`, `channelPathsOf`, `makeChannelDirectory`, `generateRuntimeTls`, `writeRuntimeFiles`, `fixRootfulChannelOwnership`, `assertSocketPathsFit`, `ListenerTrust`, `awaitRuntimeListener`, `removeKeyFile`, and `removeTlsWorkDirectory`; `ComputeDriver` calls these during create, and `RuntimeHost.awaitListener` is defined in terms of `awaitRuntimeListener`.
- `src/runtime/driver/compute-driver-output.ts`: exports `sandboxOut` and `holdsWorkspace`, used by `ComputeDriver.snapshotOf` and `workspaceHeld`.
- `src/runtime/driver/compute-driver-state.ts`: exports `WORKSPACE_ID_PATTERN`, `containerNameOf`, state-directory helpers, `recordedCodeOf`, `recordCode`, `recordCause`, cleanup-note constants, `addCleanupNote`, `assertApart`, `assertWorkspaceId`, and `assertPinnedWorkspaceRoot`.
- `src/runtime/driver/fs-guards.ts`, `src/runtime/driver/lifecycle-guards.ts`, and `src/runtime/driver/lifecycle-helpers.ts`: export path, tree, inspect, volume, and secret-plan helpers used by the compute and lifecycle code shown.
- `src/runtime/driver/grpc-status.ts`: exports `DRIVER_STATUS`, `DriverFailure`, `driverNotFound`, `driverUnimplemented`, `DriverStatusError`, `driverFailureOf`, and `toServerError`, used by the unary, sync, and watch wrappers in `compute-driver.ts`.
- `src/runtime/driver/isolation/json.ts` and `src/runtime/driver/isolation/launch.ts`: export `JsonNumber`, `JsonValue`, `integerOf`, `parseJsonDocument`, `VerificationKey`, `LaunchAuthentication`, and `decodeLaunchAuthentication`; the latter is called from `planCreate`.

## Contracts

- `ComputeDriver` constructor rejects non-absolute roots and supervisor paths, an invalid `implementationVersion`, or a `gatewayId` failing `GATEWAY_ID_PATTERN` with `SCHEMA_INVALID`; it also requires the workspace root to be an existing owned real directory and the secret and state roots to be apart from the workspace root.
- `planCreate` rejects missing sandbox, spec, or template; empty id; a container name failing `CONTAINER_ID_PATTERN`; a workspace failing `WORKSPACE_ID_PATTERN`; a desktop image (via `refuseAttach`); any image other than `config.sandboxImage`; GPU; non-empty platform or driver config; `user_namespaces`; isolation selection; environment entries; and empty command arguments. It resolves resources only when request and limit agree, parse, are integral, and are within `profileResources()`; otherwise it refuses `create.resources`. It also refuses socket paths longer than 107 UTF-8 bytes and resolves the workspace only from a verified registry entry inside `config.workspaceRoot`.
- `CreateSandbox` requires launch material, while `ValidateSandboxCreate` accepts its absence; present material must decode for `config.gatewayId` on both paths. Creates serialize per container name, reserve the sandbox name before the first await, refuse a live holder of the workspace, reclaim stale directories only when inspect returns null, the name is not in `unremovedContainers`, no other registry record holds the container, and `assertStateDirClear` passes. Every failure after preparation attempts supervisor, container, state-directory, and secret cleanup and appends notes via `addCleanupNote`.
- Channel files are created with mode `0600`, `O_EXCL`, and `O_NOFOLLOW`; directories use `0700`. `generateRuntimeTls` issues an ECDSA P-256 CA and leaf through `execFile("openssl", ...)` with a 30-second timeout, then removes the CA key and TLS work directory, raising `CLEANUP_FAILED` if removal cannot be confirmed. `awaitRuntimeListener` polls for 15 seconds and completes only after a TLS `secureConnect` against the control socket; timeout raises `OPENSHELL_START_FAILED`. After that succeeds, `buildSandbox` removes `server.key` and refuses when `authentication.supervisor.hasSshHostPrivateKey` is false or the supervisor has already exited.
- `sandboxOut` reports `Ready=True` only when inspect status is `running` and `record.supervisorExited` is false. `holdsWorkspace` treats `configured`, `created`, `exited`, and `stopped` as non-holding, throws on unreadable state or mounts, and otherwise requires a mount whose `Source` equals the workspace.
- `StopSandbox`, `StartSandbox`, and `DeleteWorkspace` throw `REALM_INVALID_TRANSITION`; `DeleteSandbox` returns `{deleted:false}` for an unresolvable name or a container held by another registered sandbox. `WatchSandboxes` emits a deletion immediately when the registry entry is gone, otherwise after `WATCH_DELETE_CONFIRM_POLLS` (3) omissions, and suppresses deletions from snapshots omitting more than half of previously known sandboxes up to that same bound.
- `parseJsonDocument` returns `undefined` for invalid UTF-8, trailing text, duplicate keys, lone surrogates, depth over 128, or malformed tokens; `integerOf` accepts only integer text matching `0` or an optional minus before a non-zero digit. `decodeLaunchAuthentication` enforces exact field sets, UUID and generation patterns, `u64`/`i64` ranges, non-empty whitespace-free tokens and identifiers, at least one distinct Ed25519 verification key, and gateway equality, refusing with `SCHEMA_INVALID` via `refusal`.
- `driverFailureOf` maps `RealmError` through `DRIVER_STATUS`, preserves `DriverStatusError`, and maps any other thrown value to `INTERNAL` with fixed details `"internal driver error"`.

## Connections

- Core and session code: `../../core/errors.js`, `../../core/timeout.js`, `../../fs/root.js`, `../../session/paths.js`, `../../session/workspace-registry.js`.
- Runtime code: `../libpod-client.js`, `../libpod-routes.js`, `../openshell.js`, `../hardening.js`, `../desktop-attach.js`, `../session-grants.js`, `../gateway-config.js`, `../sweep.js`.
- Driver-internal modules shown: `secret-store.js`, `runtime-channel.js`, `refusal.js`, `sandbox-serial.js`, `supervisor.js`, `lifecycle.js` (types and `Pick<​DriverLifecycle,...>` only in the given source), `sandbox-binding.js` (type only), and `isolation/launch.js`.
- External and Node APIs: `@​grpc/grpc-js`, `@​grpc/proto-loader`, `node:fs`, `node:path`, `node:crypto`, `node:tls`, `node:child_process`, `node:perf_hooks`, and the `openssl` executable. `loadComputeDriverService` loads `compute_driver.proto` from `src/runtime/driver/proto` located by walking up from the module directory.

## Review notes

- Check that any change to `DRIVER_ADMISSION_ACKNOWLEDGEMENT`, `SUPPORTED_CAPABILITIES`, `getCapabilities`, or `DRIVER_STATUS` keeps the exported wire shape and the full `Record<​ErrorCode, status>` mapping compiling.
- Check create changes against every `planCreate` refusal, the stale-reclaim conditions, `reservedNames`, `SandboxSerial` use, and both cleanup paths (`discardPrepared`, `discardCreated`), including `unremovedContainers` updates.
- Check channel changes for `0600`/`0700` modes, `O_EXCL|O_NOFOLLOW`, socket-length checks before writes, CA-key and server-key removal ordering, and that errors carry only catalogue codes.
- Check watch changes for the 3-poll confirmation, the majority-omission veto cap, registry-gone immediate deletion, cancellation handling, and `awaitReady` bounding `List`, `Get`, and `Watch` by `READY_WAIT_MS` unless `readyWaitMs` is supplied.
- Check launch and JSON changes for strict field sets, integer range handling as `bigint`, Ed25519 key parsing, and refusal logging that passes only check names through `refusal`.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/admission.ts`
- `src/runtime/driver/channel.ts`
- `src/runtime/driver/compute-driver-create.ts`
- `src/runtime/driver/compute-driver-output.ts`
- `src/runtime/driver/compute-driver-state.ts`
- `src/runtime/driver/compute-driver.ts`
- `src/runtime/driver/fs-guards.ts`
- `src/runtime/driver/grpc-status.ts`
- `src/runtime/driver/isolation/json.ts`
- `src/runtime/driver/isolation/launch.ts`
- `src/runtime/driver/lifecycle-guards.ts`
- `src/runtime/driver/lifecycle-helpers.ts`
