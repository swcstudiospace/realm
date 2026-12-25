<!-- openwiki:v1 {"module":"src/runtime/driver (2/3)","sourcesHash":"896929d3a4727c301b584e97d8c2446f86026cb77eb2cf5a38042d22f435ebc7","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/runtime/driver/lifecycle.ts","src/runtime/driver/main.ts","src/runtime/driver/refusal.ts","src/runtime/driver/registry-rebuild.ts","src/runtime/driver/runtime-channel.ts","src/runtime/driver/sandbox-binding.ts","src/runtime/driver/sandbox-serial.ts","src/runtime/driver/seccomp-delivery.ts","src/runtime/driver/seccomp-profile.ts","src/runtime/driver/secret-store.ts","src/runtime/driver/server.ts"]} -->
# src/runtime/driver (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the compute driver’s process entry point, hardened container lifecycle, startup adoption and rebuild, and the host-side files and sockets those operations depend on.

## Interface

- `src/runtime/driver/main.ts` exports `DRIVER_ENV`, `DriverProcessConfig`, `DriverStartSeams`, `loadDriverProcessConfig`, `readPackageVersion`, `runtimeHostOf`, `startDriver`, and `main`. `startDriver` is called by `main`; it constructs `DriverLifecycle`, `ComputeDriver`, and the socket server, then calls `adoptSurvivors` and `rebuildRegistry`.
- `src/runtime/driver/lifecycle.ts` exports `DriverLifecycle`, `HardeningRefusal`, `ADOPTION_CAUSES`, `LifecycleLibpod`, `BeforeStart`, `DriverLifecycleOptions`, `AdoptionRoots`, `DriverAdoption`, and `LifecycleProperty`. Its public operations are `adoptSurvivors`, `create`, `delete`, `stop`, `restartAdopted`, and `requireSwept`. `src/runtime/driver/registry-rebuild.ts` calls `delete` and `restartAdopted` through a narrowed lifecycle type.
- `src/runtime/driver/registry-rebuild.ts` exports `rebuildRegistry`, `AdoptedSurvivor`, and `RegistryRebuildDeps`; it registers survivors through `ComputeDriver.adoptSandbox`.
- `src/runtime/driver/refusal.ts` exports `refusalScope`, `refusal`, `logStageRefusal`, `logAdoptionKept`, `logAdoptionRemoved`, supervisor logging functions, `RefusalLog`, `RefusalScope`, `DriverRpc`, and `RefusalCheck`. `src/runtime/driver/registry-rebuild.ts` uses `refusalScope`; `src/runtime/driver/main.ts` uses the adoption loggers.
- `src/runtime/driver/runtime-channel.ts` exports `buildRuntimeChannel`, `assertRuntimeFilesAgree`, `supervisorArguments`, `supervisorEnvironment`, `serializeJson`, `runtimeServerName`, `CONTAINER_CONTROL_SOCKET`, and related JSON and identity types. `src/runtime/driver/registry-rebuild.ts` calls the builders and agreement check.
- `src/runtime/driver/sandbox-binding.ts` exports `sandboxBindingOf`, `SandboxRoots`, and `SandboxBinding`; `src/runtime/driver/lifecycle.ts` calls `sandboxBindingOf` in create, adoption, and restart paths.
- `src/runtime/driver/sandbox-serial.ts` exports `SandboxSerial` with `run(key, waitMs, operation)`. No caller is shown in the provided sources.
- `src/runtime/driver/seccomp-delivery.ts` exports `installSeccompProfile` and `SECCOMP_DIRECTORY_NAME`; `src/runtime/driver/main.ts` calls it before creating the libpod client. `src/runtime/driver/seccomp-profile.ts` exports the profile object, its text, digests, and file name.
- `src/runtime/driver/secret-store.ts` exports directory and entry helpers including `secretDirOf`, `writeLaunchMaterial`, `presentSecretEntries`, `presentTeardownEntries`, `removeSecretEntries`, `removeSecretDirIfEmpty`, `removeSandboxSecrets`, and `secretDirsUnder`, plus file-name constants. `src/runtime/driver/lifecycle.ts` and `src/runtime/driver/registry-rebuild.ts` call several of these.
- `src/runtime/driver/server.ts` exports `startSocketServer`, `accountUid`, `prepareParent`, `BoundService`, `SocketServer`, `SocketServerOptions`, and `SHUTDOWN_GRACE_MS`. `src/runtime/driver/main.ts` calls `startSocketServer`; `src/runtime/driver/seccomp-delivery.ts` calls `accountUid` and `prepareParent`.

## Contracts

- `DriverLifecycle` rejects non-absolute state roots and secret roots that are inside the state root or are symlinks. `create`, `delete`, and `stop` call `requireSwept`, which throws `REALM_NOT_ACTIVE` until `adoptSurvivors` resolves.
- `adoptSurvivors` reads container listings, engine info, inspects, secret directories, and volumes before removing containers. A removal is accepted only if a later listing no longer contains the container or volume; otherwise it throws `REALM_STOPPING`. It clears `swept` on entry and sets it only on success.
- `create` validates the spec, realm sandbox name, session, binding, state directory, overlaps, workspace sockets, name availability, adopted-name state, and scratch-volume availability before container creation. Failure after volume or container creation triggers discard attempts; a `SANDBOX_NAME_IN_USE` error from create is rethrown without removing the named object.
- Verification after start combines `verifyInspect`, `liveCapabilityFailures`, and local checks for workspace mount options `noexec,nosuid,nodev` and `Config.Tty === false`. `checkBeforeStart` applies `channelOptionFailures`. Failures call `refuse`, which discards the container and throws `HardeningRefusal` or `OPENSHELL_START_FAILED`.
- `delete` checks state and secret paths strictly inside their roots, stops and force-removes only containers whose labels and inspected name match the sandbox, removes the scratch volume with listing proof before deleting state or secrets, and deletes the adopted-name record before volume removal.
- `src/runtime/driver/secret-store.ts` requires realm sandbox names matching `CONTAINER_ID_PATTERN`, creates private directories at `0700` and launch files at `0600`, rejects symlinks and wrong entry kinds in `presentEntries`, and requires removal paths to be direct children of the given directory.
- `src/runtime/driver/server.ts` requires absolute socket paths, creates or adjusts the parent to `0700` owned by the process uid, removes only an owned non-listening socket, binds with umask `0177`, verifies socket mode `0600`, and makes `close()` idempotent.
- `src/runtime/driver/seccomp-delivery.ts` writes the profile only when absent; an existing file whose observed SHA-256 differs from `SECCOMP_PROFILE_SHA256` throws `SCHEMA_INVALID`. The profile in `src/runtime/driver/seccomp-profile.ts` is deep-frozen, and its file name embeds the first 16 hex digits of its SHA-256.
- Refusal and adoption logging in `src/runtime/driver/refusal.ts` validates RPC, check, cause, and container-id values against closed sets or patterns before writing; invalid values throw `SCHEMA_INVALID`.
- `SandboxSerial.run` chains operations per key, bounds waiting on the previous operation with `LOCK_CONFLICT`, and stores a non-rejecting tail so one failure does not reject the next queued operation.

## Connections

- `src/runtime/driver/lifecycle.ts` depends on `../../core/errors.js`, `../../core/timeout.js`, `../../fs/root.js`, `../../session/workspace-registry.js`, `../create-evidence.js`, `../kernel-caps.js`, `../seccomp-evidence.js`, `../hardening.js`, `../libpod-client.js`, `../libpod-routes.js`, `../openshell.js`, `../sweep.js`, and local `secret-store.ts`, `fs-guards.ts`, `lifecycle-guards.ts`, and `sandbox-binding.ts`.
- `src/runtime/driver/main.ts` depends on host paths, runtime config, `LibpodClient`, `ComputeDriver`, channel listener helpers, seccomp delivery, lifecycle, supervisor, registry rebuild, server, and refusal logging.
- `src/runtime/driver/registry-rebuild.ts` depends on channel file helpers, compute-driver types and state notes, launch decoding, lifecycle types, refusal scope, runtime-channel builders, secret-store helpers, and supervisor launch.
- `src/runtime/driver/runtime-channel.ts` depends on Node crypto, core errors, hardening profile, gateway config, isolation JSON types, and secret-store file names.
- `src/runtime/driver/server.ts` depends on `@​grpc/grpc-js`, Node filesystem and network modules, core errors, and cleanup-note helpers.

## Review notes

- Check changes to adoption ordering, listing-proof, and `swept`/`adopted` state transitions, especially failures before the first removal and retries after `REALM_STOPPING`.
- Check that any new lifecycle property is added consistently to `LIFECYCLE_OWN_PROPERTIES`, `ADOPTION_CAUSES`, verification paths, and refusal logging constraints.
- Check path derivation changes in `sandbox-binding.ts`, `secret-store.ts`, and lifecycle guards together, because create, adoption rebuild, restart, and delete must derive the same state, channel, and secret paths.
- Check error-code preservation: several paths deliberately rethrow `SANDBOX_NAME_IN_USE`, convert non-`RealmError` failures through helpers, or append cleanup notes without replacing the original error.
- Check seccomp changes against both the embedded profile text and its computed digest, since delivery, file naming, and verification all derive from those values.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/lifecycle.ts`
- `src/runtime/driver/main.ts`
- `src/runtime/driver/refusal.ts`
- `src/runtime/driver/registry-rebuild.ts`
- `src/runtime/driver/runtime-channel.ts`
- `src/runtime/driver/sandbox-binding.ts`
- `src/runtime/driver/sandbox-serial.ts`
- `src/runtime/driver/seccomp-delivery.ts`
- `src/runtime/driver/seccomp-profile.ts`
- `src/runtime/driver/secret-store.ts`
- `src/runtime/driver/server.ts`
