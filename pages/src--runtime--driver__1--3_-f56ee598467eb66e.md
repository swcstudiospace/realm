<!-- openwiki:v1 {"module":"src/runtime/driver (1/3)","sourcesHash":"0eb97ecf667dc4d01c4e66cbfddaa0801bd9c7fb4c22404d1fafdae13cfac482","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/runtime/driver/admission.ts","src/runtime/driver/channel.ts","src/runtime/driver/compute-driver-create.ts","src/runtime/driver/compute-driver-output.ts","src/runtime/driver/compute-driver-state.ts","src/runtime/driver/compute-driver.ts","src/runtime/driver/fs-guards.ts","src/runtime/driver/grpc-status.ts","src/runtime/driver/isolation/json.ts","src/runtime/driver/isolation/launch.ts","src/runtime/driver/lifecycle-guards.ts"]} -->
# src/runtime/driver (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the realm's OpenShell ComputeDriver gRPC service and validates, prepares, and cleans up sandbox containers, runtime channels, and launch material on the host.

## Interface (exported names and what calls them)

- `src/runtime/driver/admission.ts` exports `DRIVER_ADMISSION_ACKNOWLEDGEMENT`, returned verbatim as `resource_admission_policy` by `ComputeDriver.getCapabilities`.
- `src/runtime/driver/compute-driver.ts` exports `COMPUTE_DRIVER_SERVICE_NAME`, `isImplementationVersion`, `loadComputeDriverService`, `protoIncludeDirectory`, `ComputeDriver`, `computeDriverImplementation`, and the `ComputeDriverConfig`, `RuntimeHost`, and `ComputeDriverDeps` types. `computeDriverImplementation` binds `GetCapabilities`, `AuthenticateSandbox`, `ValidateSandboxCreate`, `GetSandbox`, `ListSandboxes`, `CreateSandbox`, `StopSandbox`, `StartSandbox`, `DeleteSandbox`, `WatchSandboxes`, `EnsureWorkspace`, and `DeleteWorkspace` to driver methods; `AuthenticateSandbox` always rejects as unimplemented.
- `src/runtime/driver/compute-driver-create.ts` exports `isDesktopImageRef`, `atStage`, `planCreate`, and `runtimeKeysOf`; `ComputeDriver.validateSandboxCreate` and `createSandbox` call `planCreate`.
- `src/runtime/driver/channel.ts` exports `channelPathsOf`, `makeChannelDirectory`, `generateRuntimeTls`, `writeRuntimeFiles`, `fixRootfulChannelOwnership`, `assertSocketPathsFit`, `awaitRuntimeListener`, `removeKeyFile`, and `removeTlsWorkDirectory`, used by the create path.
- `src/runtime/driver/compute-driver-output.ts` exports `sandboxOut` and `holdsWorkspace`; `src/runtime/driver/compute-driver-state.ts` and `src/runtime/driver/fs-guards.ts` export directory, naming, cleanup, recording, and path-containment helpers.
- `src/runtime/driver/isolation/json.ts` exports `JsonNumber`, `integerOf`, and `parseJsonDocument`; `src/runtime/driver/isolation/launch.ts` exports `decodeLaunchAuthentication`, used to validate launch material before channel construction.
- `src/runtime/driver/lifecycle-guards.ts` exports state-directory, binding, overlap, socket, and workspace-tree guards. `src/runtime/driver/grpc-status.ts` exports `DRIVER_STATUS`, `DriverStatusError`, `driverFailureOf`, and `toServerError` for mapping thrown failures to gRPC responses.

## Contracts (invariants and failure behaviour the code enforces)

- `ComputeDriver`'s constructor refuses non-absolute configured roots and supervisor paths, an invalid implementation version or gateway id, a workspace root that is missing, not a directory, a symlink target checked by `lstat`, or not owned by the process uid, and state or secret roots that equal or contain the workspace root or vice versa.
- `planCreate` performs checks without libpod calls or writes. It refuses a missing sandbox or spec, an invalid identity or workspace id, a desktop-proof image, any image other than `config.sandboxImage`, GPU requirements, platform or driver configuration, environment entries, `user_namespaces`, an isolation-backend selection, empty command arguments, and socket paths longer than 107 UTF-8 bytes. Resource requests must parse, have agreeing request and limit values where both are set, and remain within the profile returned by `profileResources`.
- `ValidateSandboxCreate` may omit launch material; `CreateSandbox` refuses when it is absent. Present material must decode for the configured gateway, including strict JSON structure, field allowlists, identifier and token rules, integer ranges, session-id rules, and parseable Ed25519 verification keys.
- A sandbox name is reserved before the first await in `createSandbox`, creates and deletes for one container name are serialized, and a live container holding the workspace refuses another create. Failed creates remove prepared state, secrets, supervisors, and containers as applicable, record cleanup failures, and rethrow the original error with cleanup notes added to a `RealmError`.
- `writePrivateFile` in `src/runtime/driver/channel.ts` opens with `O_CREAT|O_EXCL|O_NOFOLLOW` at mode `0600`, `fchmod`s to `0600`, writes all bytes, and `fsync`s. `awaitRuntimeListener` requires a completed TLS handshake, not merely an existing socket, before `createSandbox` removes the runtime private key.
- `sandboxOut` reports `Ready=True` only for inspect status `running` with `supervisorExited` false. `WatchSandboxes` emits an explicit deletion immediately when the registry entry is gone; otherwise it requires three confirmed omissions, with a bounded veto for snapshots omitting more than half of previously known sandboxes.

## Connections (what it depends on)

- The module depends on `../../core/errors.js` for `RealmError` catalogue codes and `../../core/timeout.js` for polling and timeouts.
- Container operations are injected through `../libpod-client.js` types and `DriverLifecycle`; host runtime and supervisor effects are injected through `RuntimeHost`.
- It uses `../hardening.js` for profile resources, workload ownership, and evidence digests, `../openshell.js` and `../gateway-config.js` for names, labels, and gateway-id validation, and workspace registry functions from `../../session/workspace-registry.js`.
- It loads the vendored `compute_driver.proto` with `@​grpc/proto-loader` and serves it with `@​grpc/grpc-js`. TLS creation shells out only through `execFile("openssl", ...)` with an argument array, and TLS probing uses `node:tls`.

## Review notes (what to check when it changes)

- Check every new refusal keeps a catalogue code, is logged through the refusal scope without values or paths, and is mapped in `DRIVER_STATUS` or deliberately handled as `NOT_FOUND` or `UNIMPLEMENTED`.
- Check changes to `planCreate` against ordering: desktop-image refusal precedes exact-image comparison, socket-path checks precede writes, and launch decoding precedes channel creation.
- Check path changes with real-path, `lstat`, symlink, ownership, and containment cases, including equal paths, sibling prefixes, `..` segments, missing ancestors, and foreign-device workspace directories.
- Check cleanup changes for all create stages, `SANDBOX_NAME_IN_USE`, unconfirmed container removal, supervisor stop failure, and stale-directory reclaim preconditions.
- Check `WatchSandboxes` changes against reappearance resetting miss counts, registry deletion being trusted immediately, suspect snapshots not emitting deletions, and cancellation stopping timers and in-flight writes.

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
