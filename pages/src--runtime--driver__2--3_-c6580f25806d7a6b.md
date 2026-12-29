<!-- openwiki:v1 {"module":"src/runtime/driver (2/3)","sourcesHash":"2ad0f6b650462fdd2b3183a454e45ae2d3694a3a0232fd6124715a44bca1d430","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/runtime/driver/lifecycle.ts","src/runtime/driver/main.ts","src/runtime/driver/refusal.ts","src/runtime/driver/registry-rebuild.ts","src/runtime/driver/runtime-channel.ts","src/runtime/driver/sandbox-binding.ts","src/runtime/driver/sandbox-serial.ts","src/runtime/driver/seccomp-delivery.ts","src/runtime/driver/seccomp-profile.ts","src/runtime/driver/secret-store.ts"]} -->
# src/runtime/driver (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the compute driver process: hardened container creation, adoption and deletion, startup registry rebuild, runtime channel documents, and per-sandbox secret and seccomp storage.

## Interface

- `src/runtime/driver/lifecycle.ts` exports `DriverLifecycle` with `create`, `delete`, `stop`, `adoptSurvivors`, `restartAdopted`, and `requireSwept`, plus `HardeningRefusal`, `ADOPTION_CAUSES`, `LifecycleLibpod`, `BeforeStart`, `DriverLifecycleOptions`, `AdoptionRoots`, and `DriverAdoption`. `src/runtime/driver/main.ts` constructs it in `startDriver`; `src/runtime/driver/registry-rebuild.ts` calls its `delete` and `restartAdopted`.
- `src/runtime/driver/main.ts` exports `DRIVER_ENV`, `loadDriverProcessConfig`, `readPackageVersion`, `runtimeHostOf`, `startDriver`, `installDriverFailureHandlers`, and `main`. `startDriver` is called by `main`; exported test seams are `DriverStartSeams`.
- `src/runtime/driver/registry-rebuild.ts` exports `rebuildRegistry`, `AdoptedSurvivor`, and `RegistryRebuildDeps`. It is called by `startDriver` and calls `ComputeDriver.adoptSandbox`.
- `src/runtime/driver/refusal.ts` exports `refusalScope`, `refusal`, `logStageRefusal`, `logAdoptionKept`, `logAdoptionRemoved`, `logRespawnFailed`, and supervisor-log functions. `startDriver` uses the adoption log functions; `registry-rebuild.ts` uses `logRespawnFailed` and `refusalScope`.
- `src/runtime/driver/runtime-channel.ts` exports `buildRuntimeChannel`, `assertRuntimeFilesAgree`, `runtimeServerName`, `supervisorArguments`, `supervisorEnvironment`, and `serializeJson`. `registry-rebuild.ts` uses the first three.
- `src/runtime/driver/sandbox-binding.ts` exports `sandboxBindingOf` and `grantDestinationOf`; `src/runtime/driver/sandbox-serial.ts` exports `SandboxSerial.run`; `src/runtime/driver/seccomp-delivery.ts` exports `installSeccompProfile`, used by `startDriver`.
- `src/runtime/driver/seccomp-profile.ts` exports `SECCOMP_PROFILE`, `SECCOMP_PROFILE_TEXT`, `SECCOMP_PROFILE_SHA256`, `SECCOMP_PROFILE_FILE_NAME`, and related types. `src/runtime/driver/secret-store.ts` exports directory-name constants and `secretDirOf`, `secretDirExists`, `writeLaunchMaterial`, `presentSecretEntries`, `presentTeardownEntries`, `removeSecretEntries`, `removeSecretDirIfEmpty`, `removeSandboxSecrets`, and `secretDirsUnder`.

## Contracts

- `DriverLifecycle.requireSwept` throws `REALM_NOT_ACTIVE` until `adoptSurvivors` resolves; `create`, `delete`, and `stop` call it first. Names in `unprovenAdopted` make `create` and `stop` throw `REALM_NOT_ACTIVE`; `delete` does not check that set, and `restartAdopted` clears it only after `startAndVerify` succeeds or discards the container.
- `adoptSurvivors` lists and inspects containers, reads secret directories and volumes, and computes verdicts before removing containers. It throws `REALM_STOPPING` if a post-removal listing still contains a removed container or planned volume. `create` performs spec, binding, state-directory, overlap, grant, and workspace checks before creating the scratch volume and container, and discards its volume or owned container after failures except `SANDBOX_NAME_IN_USE` conflicts. Post-start failure goes through `refuse`, which discards the container and throws `HardeningRefusal` or `OPENSHELL_START_FAILED`.
- `delete` checks both directories with `assertStrictlyInside`, removes only containers passing `isSandboxOwned`, proves scratch-volume removal by listing, and throws `CLEANUP_FAILED` if volume or state-directory removal remains unproven or fails.
- `loadDriverProcessConfig` throws `SCHEMA_INVALID` for missing, non-absolute, unreadable, non-executable, malformed, or out-of-range values, including image, driver-name, gateway-id, supervisor-digest, endpoint, and pids-limit checks. `startDriver` installs the seccomp profile, claims the socket before adoption, and closes the server if adoption or rebuild fails.
- `refusal.ts` throws `SCHEMA_INVALID` when an RPC, check, adoption cause, or adoption container id is outside its frozen patterns or sets. `secret-store.ts` throws `SCHEMA_INVALID` from `secretDirOf` for invalid sandbox names, rejects symbolic links and wrong-kind entries in `presentEntries`, and rejects removal paths that are not direct children.
- `SandboxSerial.run` chains operations per key, bounds waiting on the previous operation with `LOCK_CONFLICT`, and stores a non-rejecting tail. `installSeccompProfile` throws `SCHEMA_INVALID` for a non-absolute socket path, unsuitable directory or file, or an existing profile file whose observed digest differs from `SECCOMP_PROFILE_SHA256`.

## Connections

- `src/runtime/driver/lifecycle.ts` depends on libpod operations through `LifecycleLibpod`, `verifyInspect`, `attachRuntimeEvidence`, live-capability checks, workspace-registry reads, session grants, realm-container listing, and `secret-store.ts`.
- `src/runtime/driver/main.ts` depends on `LibpodClient`, `ComputeDriver`, `startSocketServer`, `installSeccompProfile`, `DriverLifecycle`, and `rebuildRegistry`.
- `src/runtime/driver/registry-rebuild.ts` depends on channel construction, launch-authentication decoding, runtime-file agreement, secret entries, and supervisor launching.
- `src/runtime/driver/seccomp-delivery.ts` depends on `SECCOMP_PROFILE_TEXT`, `SECCOMP_PROFILE_SHA256`, `SECCOMP_PROFILE_FILE_NAME`, atomic file writing, and server parent-directory preparation.

## Review notes

- Check changes to `verificationFailure` against identity matching, explicitly-stopped detection, evidenced versus unevidenced live failures, and `cap-drop` handling from both verification sources.
- Check adoption and create changes for ordering: reads before removals, proof by re-listing, secret and volume handling after container outcomes, and cleanup reporting that preserves the original error.
- Check any new log line against the closed RPC, check, cause, and identifier patterns in `src/runtime/driver/refusal.ts`.
- Check changes to `src/runtime/driver/seccomp-profile.ts` for rule ordering, argument indices, actions, errno values, architecture entries, and the derived text, digest, and file name.
- Check path changes across `sandbox-binding.ts`, `secret-store.ts`, and `lifecycle.ts` for consistent sandbox-name validation, joins, symlink handling, and directory modes.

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
