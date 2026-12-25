<!-- openwiki:v1 {"module":"src/runtime/driver (2/3)","sourcesHash":"6f8aab6719e795bfdbf2b00eda65e7d5b1d45a8f2fb0cc054c28c1b1dc9be150","sourceSha":"b845c37beed783e9de8020f24a32017270168346","sources":["src/runtime/driver/lifecycle.ts","src/runtime/driver/main.ts","src/runtime/driver/refusal.ts","src/runtime/driver/registry-rebuild.ts","src/runtime/driver/runtime-channel.ts","src/runtime/driver/sandbox-binding.ts","src/runtime/driver/sandbox-serial.ts","src/runtime/driver/seccomp-delivery.ts","src/runtime/driver/seccomp-profile.ts","src/runtime/driver/secret-store.ts","src/runtime/driver/server.ts"]} -->
# src/runtime/driver (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the compute driver's container lifecycle, startup, registry rebuild, runtime-channel construction, secret storage, socket server, and seccomp delivery.

Interface

- `src/runtime/driver/lifecycle.ts` exports `DriverLifecycle` with `create`, `adoptSurvivors`, `delete`, `stop`, `restartAdopted`, and `requireSwept`, plus `HardeningRefusal`, `ADOPTION_CAUSES`, `LifecycleLibpod`, `BeforeStart`, `DriverLifecycleOptions`, `AdoptionRoots`, `DriverAdoption`, and `LifecycleProperty`. `src/runtime/driver/main.ts` constructs it inside `startDriver`.
- `src/runtime/driver/main.ts` exports `DRIVER_ENV`, `DriverProcessConfig`, `DriverStartSeams`, `loadDriverProcessConfig`, `readPackageVersion`, `runtimeHostOf`, `startDriver`, and `main`. `startDriver` wires the lifecycle, `ComputeDriver`, socket server, adoption, and registry rebuild.
- `src/runtime/driver/registry-rebuild.ts` exports `rebuildRegistry`, `AdoptedSurvivor`, and `RegistryRebuildDeps`; `startDriver` calls it after adoption.
- `src/runtime/driver/refusal.ts` exports `refusalScope`, `refusal`, `logStageRefusal`, `logAdoptionKept`, `logAdoptionRemoved`, and supervisor log functions. `src/runtime/driver/main.ts` calls the adoption log functions; `src/runtime/driver/registry-rebuild.ts` calls `refusalScope`.
- `src/runtime/driver/runtime-channel.ts` exports `buildRuntimeChannel`, `assertRuntimeFilesAgree`, `runtimeServerName`, `supervisorArguments`, `supervisorEnvironment`, `serializeJson`, `CONTAINER_CONTROL_SOCKET`, and related types. `src/runtime/driver/sandbox-binding.ts` exports `sandboxBindingOf`, `SandboxRoots`, and `SandboxBinding`, used by the lifecycle.
- `src/runtime/driver/sandbox-serial.ts` exports `SandboxSerial.run`. `src/runtime/driver/seccomp-delivery.ts` exports `installSeccompProfile` and `SECCOMP_DIRECTORY_NAME`, called by `startDriver`. `src/runtime/driver/seccomp-profile.ts` exports `SECCOMP_PROFILE`, `SECCOMP_PROFILE_TEXT`, `SECCOMP_PROFILE_SHA256`, `SECCOMP_PROFILE_FILE_NAME`, and upstream digest constants.
- `src/runtime/driver/secret-store.ts` exports secret file and directory names, `secretDirOf`, `secretDirExists`, `writeLaunchMaterial`, `presentSecretEntries`, `presentTeardownEntries`, `removeSecretEntries`, `removeSecretDirIfEmpty`, `removeSandboxSecrets`, and `secretDirsUnder`. `src/runtime/driver/server.ts` exports `startSocketServer`, `accountUid`, `prepareParent`, `SHUTDOWN_GRACE_MS`, `BoundService`, and `SocketServer`.

Contracts

- `DriverLifecycle.requireSwept` throws `REALM_NOT_ACTIVE` until `adoptSurvivors` resolves; `create`, `delete`, and `stop` call it first. Adopted names refuse `create` until `delete` clears the record.
- `create` validates the spec, realm name, session, binding, state directory, overlaps, workspace sockets, name reuse, and scratch-volume reuse before container creation. Non-`409` creation, before-start, start, or verification failures discard the created container or volume and rethrow; `SANDBOX_NAME_IN_USE` failures do not discard by that path.
- Post-start verification runs `verifyInspect`, `liveCapabilityFailures`, workspace mount-option checks requiring `noexec`, `nosuid`, and `nodev`, and a `Tty === false` check. Any failure, missing inspect, or thrown check removes the container and throws `HardeningRefusal` or `OPENSHELL_START_FAILED`.
- `adoptSurvivors` lists, inspects, and reads retained artifacts before removals. Unproven container or volume removals throw `REALM_STOPPING`. Survivors need a matching name, rebuilt binding, launch material, workspace inside the ceiling, and the same post-start checks.
- `delete` only stops and removes containers carrying both managed labels and matching inspected name, then removes the scratch volume, state directory, secret entries, and empty secret directory.
- `src/runtime/driver/secret-store.ts` and `src/runtime/driver/server.ts` reject symlinks and wrong entry kinds, require private directory modes, write launch material through staging and rename, bind sockets under umask `0177`, and refuse live sockets with `LOCK_CONFLICT` while removing stale owned sockets.
- `src/runtime/driver/seccomp-delivery.ts` refuses a same-named profile file whose observed SHA-256 differs from `SECCOMP_PROFILE_SHA256`. `SandboxSerial.run` rejects waiting operations with `LOCK_CONFLICT` after `waitMs` and isolates rejections per key.

Connections

- The lifecycle depends on the libpod client subset in `LifecycleLibpod`, `verifyInspect` and channel checks from `src/runtime/hardening.ts`, evidence attachment from `src/runtime/create-evidence.ts`, kernel-capability and OCI readers, workspace-registry functions, sweep listing, and guards in `src/runtime/driver/lifecycle-guards.ts`, `src/runtime/driver/fs-guards.ts`, and `src/runtime/driver/sandbox-binding.ts`.
- `src/runtime/driver/main.ts` depends on runtime config and host-path helpers, `LibpodClient`, `ComputeDriver`, channel listener waiting, supervisor spawning, seccomp installation, and the socket server.
- `src/runtime/driver/registry-rebuild.ts` depends on launch decoding, channel and TLS helpers, runtime-channel builders, secret-store functions, supervisor launching, and `ComputeDriver.adoptSandbox`.
- `src/runtime/driver/refusal.ts` depends only on catalogue errors and `ADOPTION_CAUSES` in the shown imports.

Review notes

- Check ordering in `startDriver`: seccomp installation, socket claim, adoption, registry rebuild, and `rebuilt` gating must remain before requests act.
- Check every new lifecycle failure path for discard behaviour, proof-by-listing, survivor reporting, and whether foreign containers or volumes can be removed.
- Check label, name, root-containment, symlink, ownership, and mode checks before any filesystem or libpod mutation.
- Check refusal and supervisor log additions against the closed RPC, check, cause, and identifier patterns; they must not interpolate paths or values.
- Check `SECCOMP_PROFILE` changes for duplicate syscall names, rule order, architecture conditions, digest-derived filename, and exact serialized text.
- Check `SandboxSerial` tail replacement and cleanup so failed operations do not block or delete newer queued work.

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
