<!-- openwiki:v1 {"module":"src/runtime/driver (1/3)","sourcesHash":"18a5f3d3975ddb4d9069bde450712eb78f91b3c648fb3d9a423cc903e7482d6e","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/runtime/driver/admission.ts","src/runtime/driver/channel.ts","src/runtime/driver/compute-driver-create.ts","src/runtime/driver/compute-driver-output.ts","src/runtime/driver/compute-driver-state.ts","src/runtime/driver/compute-driver.ts","src/runtime/driver/fs-guards.ts","src/runtime/driver/grpc-status.ts","src/runtime/driver/isolation/json.ts","src/runtime/driver/isolation/launch.ts","src/runtime/driver/lifecycle-guards.ts","src/runtime/driver/lifecycle-helpers.ts"]} -->
# src/runtime/driver (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the realm's OpenShell ComputeDriver gRPC service and the host-side preparation, validation, and reporting for sandbox containers.

## Interface

- `src/runtime/driver/compute-driver.ts` exports `ComputeDriver`, `computeDriverImplementation`, `loadComputeDriverService`, `protoIncludeDirectory`, `COMPUTE_DRIVER_SERVICE_NAME`, `isImplementationVersion`, and the `ComputeDriverConfig`, `ComputeDriverDeps`, `RuntimeHost`, `DriverSandboxMessage`, `DriverSandboxOut`, and `SandboxRecord` types. `computeDriverImplementation` binds `GetCapabilities`, `AuthenticateSandbox`, `ValidateSandboxCreate`, `GetSandbox`, `ListSandboxes`, `CreateSandbox`, `StopSandbox`, `StartSandbox`, `DeleteSandbox`, `WatchSandboxes`, `EnsureWorkspace`, and `DeleteWorkspace` to driver methods.
- `src/runtime/driver/admission.ts` exports `DRIVER_ADMISSION_ACKNOWLEDGEMENT`, returned as `resource_admission_policy` by `getCapabilities`.
- `src/runtime/driver/channel.ts` exports `ChannelPaths`, `ListenerTrust`, `channelPathsOf`, `makeChannelDirectory`, `generateRuntimeTls`, `writeRuntimeFiles`, `fixRootfulChannelOwnership`, `assertSocketPathsFit`, `awaitRuntimeListener`, `removeKeyFile`, and `removeTlsWorkDirectory`; `ComputeDriver.buildSandbox` calls most of them.
- `src/runtime/driver/compute-driver-create.ts` exports `CreatePlan`, `DriverResourceConfig`, `isDesktopImageRef`, `atStage`, `planCreate`, and `runtimeKeysOf`; `validateSandboxCreate` and `createSandbox` call `planCreate`.
- `src/runtime/driver/compute-driver-output.ts` exports `sandboxOut` and `holdsWorkspace`. `src/runtime/driver/compute-driver-state.ts` exports name, directory, cleanup, logging, and root-separation helpers used by `ComputeDriver`.
- `src/runtime/driver/grpc-status.ts` exports `DRIVER_STATUS`, `DriverStatusError`, `driverNotFound`, `driverUnimplemented`, `driverFailureOf`, and `toServerError`, used by the RPC wrappers in `src/runtime/driver/compute-driver.ts`.
- `src/runtime/driver/isolation/json.ts` exports `JsonNumber`, `JsonValue`, `integerOf`, and `parseJsonDocument`. `src/runtime/driver/isolation/launch.ts` exports `VerificationKey`, `LaunchAuthentication`, and `decodeLaunchAuthentication`, called by `planCreate`.
- `src/runtime/driver/fs-guards.ts`, `src/runtime/driver/lifecycle-guards.ts`, and `src/runtime/driver/lifecycle-helpers.ts` export path, tree, inspect, volume, and secret-plan helpers consumed by driver and lifecycle code.

## Contracts

- `ComputeDriver` construction rejects non-absolute roots and supervisor paths, an invalid `implementationVersion`, or a `gatewayId` failing `GATEWAY_ID_PATTERN`, with `SCHEMA_INVALID`; it also applies `assertPinnedWorkspaceRoot` and `assertApart` to workspace, secret, and state roots.
- `planCreate` rejects missing sandbox, identity, workspace, or spec fields; a non-matching image; GPU; non-empty platform or driver config; `user_namespaces`; isolation selection; environment entries; and empty command arguments. Desktop-image references are rejected through `refuseAttach`. Resource requests must parse, agree between request and limit, be integral, and stay within `profileResources()`; otherwise the refusal is `SCHEMA_INVALID`. Present launch material must decode for `config.gatewayId` on both create RPCs.
- `src/runtime/driver/channel.ts` creates directories at `0700` and files at `0600` with `O_EXCL|O_NOFOLLOW`, rejects socket paths over 107 UTF-8 bytes, runs `openssl` via `execFile` without a shell, polls for a completed TLS handshake for up to 15,000 ms, and maps failures to `SCHEMA_INVALID`, `OPENSHELL_START_FAILED`, or `CLEANUP_FAILED`.
- `src/runtime/driver/isolation/json.ts` rejects invalid UTF-8, duplicate keys, lone surrogates, trailing text, and nesting deeper than 128. `src/runtime/driver/isolation/launch.ts` rejects unknown fields, missing fields, out-of-range integers, invalid session or generation values, empty or whitespace-containing tokens, negative expiries, and non-Ed25519 or duplicate verification keys.
- `createSandbox` requires launch material, reserves the sandbox name, serializes work per container name, rejects a live container holding the workspace, prepares state, secret, and channel material, and removes prepared or created resources on failure while rethrowing the original error. `stopSandbox`, `startSandbox`, and `deleteWorkspace` throw `REALM_INVALID_TRANSITION`. `AuthenticateSandbox` rejects with `UNIMPLEMENTED`. Unknown thrown values become `INTERNAL` with fixed details in `src/runtime/driver/grpc-status.ts`.
- `WatchSandboxes` emits deletions immediately only when the registry entry is gone; otherwise it requires 3 consecutive omissions, with mass-omission snapshots vetoed up to that bound.

## Connections

- Core and realm modules: `../../core/errors.js`, `../../core/timeout.js`, `../../fs/root.js`, `../../session/paths.js`, `../../session/workspace-registry.js`, `../desktop-attach.js`, `../hardening.js`, `../libpod-client.js`, `../libpod-routes.js`, `../openshell.js`, `../gateway-config.js`, and `../sweep.js`.
- Driver-internal modules: `./secret-store.js`, `./runtime-channel.js`, `./sandbox-binding.js`, `./refusal.js`, `./lifecycle.js`, `./lifecycle-guards.js`, `./supervisor.js`, `./sandbox-serial.js`, and `./isolation/launch.js`.
- External runtime dependencies shown: `@​grpc/grpc-js`, `@​grpc/proto-loader`, Node `fs`, `path`, `tls`, `child_process`, `crypto`, and the `openssl` executable. Container operations go through the injected `LibpodClient` subset and `DriverLifecycle`; supervisor and listener effects go through injected `RuntimeHost`.

## Review notes

- Check any change to `DRIVER_ADMISSION_ACKNOWLEDGEMENT`, `SUPPORTED_CAPABILITIES`, proto loading, or `DRIVER_STATUS` against all `ErrorCode` values and the gRPC method names bound in `computeDriverImplementation`.
- Check create changes for ordering: validation before writes or libpod calls, name reservation before the first await, per-container serialization, stale-directory reclaim conditions, and cleanup that records unremoved containers.
- Check channel changes for modes, `O_EXCL|O_NOFOLLOW`, socket-length limits, CA-key and server-key removal, handshake-based readiness, and error paths that expose no paths or key material.
- Check launch and JSON changes for field allowlists, integer text handling, depth limits, gateway pinning, and key parsing.
- Check watch changes for the 3-poll confirmation, registry-gone fast path, mass-omission veto cap, and cancellation behaviour.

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
