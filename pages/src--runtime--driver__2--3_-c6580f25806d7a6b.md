<!-- openwiki:v1 {"module":"src/runtime/driver (2/3)","sourcesHash":"fc4acce3ce1e084de0bb22c7d7b12fedb94ae0eb40e79ee37789c214a814be5b","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/runtime/driver/lifecycle.ts","src/runtime/driver/main.ts","src/runtime/driver/refusal.ts","src/runtime/driver/registry-rebuild.ts","src/runtime/driver/runtime-channel.ts","src/runtime/driver/sandbox-binding.ts","src/runtime/driver/sandbox-serial.ts","src/runtime/driver/seccomp-delivery.ts","src/runtime/driver/seccomp-profile.ts","src/runtime/driver/secret-store.ts"]} -->
# src/runtime/driver (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the compute driver’s container lifecycle, process entry point, startup registry rebuild, runtime channel construction, and supporting secret, seccomp, binding, and serialisation code.

## Interface

- `src/runtime/driver/lifecycle.ts` exports `DriverLifecycle` with `adoptSurvivors`, `create`, `delete`, `stop`, `restartAdopted`, and `requireSwept`, plus `HardeningRefusal`, `ADOPTION_CAUSES`, `LifecycleLibpod`, `BeforeStart`, `DriverLifecycleOptions`, `AdoptionRoots`, `DriverAdoption`, `LifecycleProperty`, `AdoptionCause`, `Adoption`, `Removal`, `VolumePlan`, and `SecretPlan`. `startDriver` in `src/runtime/driver/main.ts` constructs it and passes it to `ComputeDriver`; `rebuildRegistry` uses its `delete` and `restartAdopted`.
- `src/runtime/driver/main.ts` exports `DRIVER_ENV`, `DriverProcessConfig`, `loadDriverProcessConfig`, `readPackageVersion`, `runtimeHostOf`, `DriverStartSeams`, `startDriver`, and `main`. `main` runs only when `isDirectEntry` matches.
- `src/runtime/driver/registry-rebuild.ts` exports `AdoptedSurvivor`, `RegistryRebuildDeps`, and `rebuildRegistry`, called by `startDriver` after adoption.
- `src/runtime/driver/refusal.ts` exports `refusalScope`, `refusal`, `logStageRefusal`, `logAdoptionKept`, `logAdoptionRemoved`, supervisor log functions, and the `DriverRpc`, `RefusalCheck`, `RefusalLog`, and `RefusalScope` types. `startDriver` calls the adoption log functions; `registry-rebuild.ts` calls `refusalScope`.
- `src/runtime/driver/runtime-channel.ts` exports `buildRuntimeChannel`, `assertRuntimeFilesAgree`, `runtimeServerName`, `supervisorArguments`, `supervisorEnvironment`, `serializeJson`, `CONTAINER_CONTROL_SOCKET`, and channel-related types. `registry-rebuild.ts` calls the first three named functions.
- `src/runtime/driver/sandbox-binding.ts` exports `sandboxBindingOf` and its root/binding types, called by `DriverLifecycle.create` and `rebuildBinding`.
- `src/runtime/driver/sandbox-serial.ts` exports `SandboxSerial.run`; no caller appears in the given sources.
- `src/runtime/driver/seccomp-delivery.ts` exports `installSeccompProfile` and `SECCOMP_DIRECTORY_NAME`; `startDriver` calls the former. `src/runtime/driver/seccomp-profile.ts` exports the frozen `SECCOMP_PROFILE`, its serialised text, digest, file name, upstream digest, and profile types.
- `src/runtime/driver/secret-store.ts` exports secret/channel file-name constants and `secretDirOf`, `secretDirExists`, `writeLaunchMaterial`, `presentSecretEntries`, `presentTeardownEntries`, `removeSecretEntries`, `removeSecretDirIfEmpty`, `removeSandboxSecrets`, and `secretDirsUnder`; lifecycle and registry-rebuild code call several of these.

## Contracts

- `DriverLifecycle` constructor rejects a non-absolute `sandboxStateRoot` with `SCHEMA_INVALID` and validates `secretRoot` through `assertSecretRoot`. `create`, `delete`, `stop`, and `restartAdopted` call `requireSwept`, which throws `REALM_NOT_ACTIVE` until `adoptSurvivors` resolves; `adoptSurvivors` resets `swept` at entry.
- `create` validates the spec, realm sandbox name, session derivation, binding, state directory, overlaps, clear state, and workspace sockets before `libpod.info`, name/volume existence checks, volume creation, container creation, `checkBeforeStart`, optional `beforeStart`, and `startAndVerify`. Name or volume collisions throw `SANDBOX_NAME_IN_USE`; non-collision creation failures attempt owned-container or volume discard and rethrow the original error.
- `HardeningRefusal` is a `RealmError` with code `OPENSHELL_START_FAILED`; its `property` is the first failed property and its message lists all failed properties in order. `startAndVerify` and `checkBeforeStart` discard the container by id before refusing.
- `adoptSurvivors` lists and inspects containers and reads secret directories before removals. Removal is unproven if a later container listing still contains a removed id, or a later volume listing still contains a planned volume; both cases throw `REALM_STOPPING`. It clears `adopted` and `unprovenAdopted` only after listing, info, and inspection awaits.
- A stopped survivor’s live failures may be waived only when both raw and attached inspects are explicitly stopped and identity-matching, and the failure is not evidenced by kernel status or capability data; such sandboxes are added to `unprovenAdopted`. `create` and `stop` reject unproven adopted names with `REALM_NOT_ACTIVE`; `delete` does not apply that gate. `restartAdopted` clears `unprovenAdopted` only after successful `startAndVerify`, or after that step discards the container.
- `delete` checks state and secret directories before touching containers, stops and force-removes only label- and name-matching containers, removes the scratch volume with listing proof before removing state or secrets, and deletes adopted/unproven records before volume removal.
- `rebuildRegistry` respawns all supervisors before registering any record. On a respawn failure it stops already-started supervisors, deletes that survivor, and throws the original `RealmError` or `OPENSHELL_START_FAILED` unless deletion itself returns a `RealmError`.
- `installSeccompProfile` throws `SCHEMA_INVALID` for a non-absolute socket path, symlink/non-directory/wrong-owner/group-or-world-writable seccomp directory, unsuitable existing profile file, or an existing file whose observed SHA-256 differs from `SECCOMP_PROFILE_SHA256`.
- `secretDirOf` throws `SCHEMA_INVALID` unless the name passes both realm-name and container-id-pattern checks. `writeLaunchMaterial` refuses an existing sandbox directory, writes through an exclusive staging file, and on failure attempts cleanup. `removeSecretEntries` validates that every path is a direct child before removing any.

## Connections

- `src/runtime/driver/lifecycle.ts` depends on the closed `LibpodClient` shape through `LifecycleLibpod`, `verifyInspect`, `channelOptionFailures`, `attachRuntimeEvidence`, `liveCapabilityFailures`, workspace-registry functions, `listRealmContainers`, openshell naming helpers, `secret-store.ts`, `fs-guards.ts`, `lifecycle-guards.ts`, `sandbox-binding.ts`, and helpers imported from `lifecycle-helpers.ts` at the end of the file.
- `src/runtime/driver/main.ts` depends on runtime config and host paths, `LibpodClient`, `ComputeDriver`, socket server, seccomp delivery, lifecycle, registry rebuild, refusal logging, and supervisor helpers.
- `src/runtime/driver/registry-rebuild.ts` depends on channel/TLS file builders, launch authentication decoding, runtime-channel construction, secret-store entries, lifecycle restart/delete, and supervisor launch.
- `src/runtime/driver/runtime-channel.ts` depends only on hashing, realm errors, hardening profile values, gateway-config backend name, JSON number handling, and secret-store file names in the given source.

## Review notes

- Check ordering changes in `adoptSurvivors`, `create`, `delete`, and `startDriver`: several guarantees rely on reads and validations occurring before the first removal or libpod mutation.
- Check any change to the stopped-container waiver in `verificationFailure`, especially explicitly-stopped detection, container identity matching, and evidenced versus unevidenced capability/status handling.
- Check that new log lines in `src/runtime/driver/refusal.ts` use only closed-set RPC, check, cause, and validated container-id values; out-of-set values throw `SCHEMA_INVALID`.
- Check path derivation changes against `secretDirOf`, `sandboxBindingOf`, `assertStrictlyInside`, and secret-entry kind checks, particularly symlink and direct-child handling.
- Check seccomp changes as data plus delivery together: profile text, digest, file name, and existing-file comparison must remain consistent.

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
