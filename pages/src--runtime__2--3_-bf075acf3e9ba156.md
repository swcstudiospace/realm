<!-- openwiki:v1 {"module":"src/runtime (2/3)","sourcesHash":"e0299457b4035b8191fb7f42bd4f16669021e3a8ed64e234d2e2b3014c7bdc8c","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/runtime/hardening.ts","src/runtime/host-paths.ts","src/runtime/kernel-caps.ts","src/runtime/libpod-client.ts","src/runtime/libpod-routes.ts","src/runtime/openshell.ts","src/runtime/phase-scope.ts","src/runtime/podman-probe.ts","src/runtime/podman-version.ts","src/runtime/seccomp-evidence.ts"]} -->
# src/runtime (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase creates session containers through Podman and OpenShell, verifies their hardening before use, and enforces per-phase confinement scopes.

## Interface

- `src/runtime/hardening.ts` exports `HARDENING_PROFILE`, `HARDENING_PROPERTIES`, `verifyInspect`, `channelOptionFailures`, `hardeningEvidenceDigest`, `maxConcurrentSessions`, `MAX_CONCURRENT_SESSIONS`, `tmpfsOptionsOf`, `tmpfsSizeBytes`, `scratchVolumeNameOf`, `scratchVolumeLabelsOf`, `profileResources`, `resourcesWithinProfile`, `encodeResources`, `isDesktopImageRef`, `RUNTIME_ARGV`, `CHANNEL_MOUNT_OPTIONS`, `SUPERVISOR_CA_TMPFS_OPTIONS`, and types `HardeningBinding`, `HardeningProperty`, `ChannelProperty`, `ContainerResources`.
- `src/runtime/libpod-client.ts` exports `LibpodClient` with `info`, `listContainersByLabel`, `inspectContainer`, `stopContainer`, `removeContainer`, `createContainer`, `startContainer`, `createVolume`, `inspectVolume`, `listVolumesByLabel`, `removeVolume`, plus `validateContainerSpec` and types `ContainerSpec`, `LibpodInspect`, `LibpodInfo`, `LibpodContainerSummary`, `LibpodClientOptions`.
- `src/runtime/libpod-routes.ts` exports `LIBPOD_ROUTES`, `checkRouteId`, `routeTarget`, `matchLibpodRoute`, ID/version patterns and provisional response-field paths.
- `src/runtime/kernel-caps.ts` exports `attachKernelCaps`, `liveCapabilityFailures`, `kernelStatusOf`, `readHostProcStatus`, `KERNEL_STATUS_FIELD`, `LIVE_PROPERTIES`; `src/runtime/seccomp-evidence.ts` exports `attachSeccompEvidence`, `keyringEvidenceHolds`, `keyringSyscallsDenied`, `isolationSyscallsDenied`, `cloneRuleConfined`, `defaultErrnoIsEnosys`, `readHostOciConfig`, `SECCOMP_EVIDENCE_FIELD`, `MAX_OCI_CONFIG_BYTES`.
- `src/runtime/openshell.ts` exports argv builders `buildCreateArgv`, `buildExecArgv`, `buildAgentOsSandboxArgv`, `buildGitBrokerRelayArgv`, `buildSandboxDeleteArgv`, `buildSandboxNamesArgv`, `buildGatewayStatusArgv`, `gatewayStatusJsonCommand`, plus `runOpenShellCreate`, `deleteSandbox`, `buildPolicyDocument`, `writePolicyDocument`, `realmSandboxName`, `isRealmSandboxName`, `sessionOfRealmSandbox` and `OpenShellRunnerError`.
- `src/runtime/host-paths.ts` exports `resolveConfigPath`, `readHostRuntime`, `podmanSocketPath`, `defaultPolicyPath`, `isDirectEntry`; `src/runtime/podman-probe.ts` exports `probePodman`; `src/runtime/podman-version.ts` exports `parsePodmanVersion`, `podmanSkipReason`, `OPENSHELL_MIN_PODMAN_MAJOR`.
- `src/runtime/phase-scope.ts` exports `scopeOfPhase`, `admitPhaseBroker`, `admitPhasePath` and type `PhaseScope`.

## Contracts

- `verifyInspect` in `src/runtime/hardening.ts` returns failed property names in `HARDENING_PROPERTIES` order; each check reads inspect fields individually and missing, mistyped or absent evidence yields failure, including `KernelStatus`, OCI-config fields projected as `OCI_RUNTIME_FIELD`, and seccomp evidence.
- Resource limits must equal the value encoded in the container's resources label when present, or `HARDENING_PROFILE` otherwise; decoded label values outside the profile are treated as absent expected values so limit checks fail. A binding `resourceCeiling` additionally caps each limit.
- Mount checks require exactly four mounts: workspace bind read-write, state bind read-only, channel bind read-write, and exactly one non-bind scratch volume mount whose type, name prefix, session, destination, read-write flag and options each have separate properties.
- `isDesktopImageRef` causes the `image-digest` property to fail before digest comparison when the binding image equals `DESKTOP_PROOF_IMAGE` or its lowercased value contains `realm-desktop` or `desktop-proof`.
- `LibpodClient` builds create bodies only from `ContainerSpec` and `HARDENING_PROFILE`; it refuses creates without a seccomp profile path, validates spec, timeouts and IDs as `SCHEMA_INVALID`, maps 409 on create/volume-create to `SANDBOX_NAME_IN_USE`, a non-2xx engine refusal on create to `OPENSHELL_START_FAILED`, and transport failures/timeouts to `PODMAN_MACHINE_DOWN` by destroying the request socket.
- `attachKernelCaps` and `attachSeccompEvidence` first delete any inbound `KernelCaps`/`KernelStatus` or `SeccompKeyringDenied` fields and attach replacements only from host reads; unreadable, malformed, oversize or misplaced evidence leaves the field absent.
- In `src/runtime/phase-scope.ts`, a present scope list admits only its entries (empty admits none) while an absent member leaves that dimension unscoped; path admission compares the canonicalised target against real directories and throws `POLICY_DENIED` outside all of them.

## Connections

- `src/runtime/hardening.ts` depends on `src/core/errors.ts`, `src/runtime/create-evidence.ts`, `src/runtime/desktop-attach.ts`, `src/runtime/kernel-caps.ts`, `src/runtime/seccomp-evidence.ts` and `src/runtime/driver/seccomp-profile.ts`.
- `src/runtime/libpod-client.ts` depends on `src/runtime/hardening.ts`, `src/runtime/libpod-routes.ts`, `src/runtime/openshell.ts` (label and naming helpers) and `src/runtime/driver/seccomp-profile.ts`; `src/runtime/openshell.ts` depends on `src/runtime/libpod-client.ts` types, `src/runtime/egress.ts`, `src/contract/validate.ts`, `src/fs/atomic-write.ts`, `src/fs/root.ts` and `src/session/paths.ts`.
- `src/runtime/host-paths.ts` depends on `src/runtime/config.ts` and `src/runtime/config-file.ts`; `src/runtime/phase-scope.ts` depends on `src/contract/validate.ts`, `src/core/confinement-graph.ts`, `src/fs/canonicalize.ts` and `src/fs/root.ts`.

## Review notes

- Check any `HARDENING_PROFILE` change against both `containerCreateBody` in `src/runtime/libpod-client.ts` and the matching `CHECKS` entry in `src/runtime/hardening.ts`, plus `hardeningEvidenceDigest`.
- Check argv builders in `src/runtime/openshell.ts` still emit fixed flag sets, validate session IDs via `recordFileName`, and reject empty argv elements.
- Check timeout changes in `src/runtime/libpod-client.ts` preserve per-request sockets, the separate info/start bounds, info-cache sharing of one pending request, and no reuse of failed info replies.
- Check evidence attachers still strip inbound evidence before reading host files, and seccomp rules still reject argument-gated denials and non-confined `clone` rules.

<!-- openwiki:generated -->

## Files

- `src/runtime/hardening.ts`
- `src/runtime/host-paths.ts`
- `src/runtime/kernel-caps.ts`
- `src/runtime/libpod-client.ts`
- `src/runtime/libpod-routes.ts`
- `src/runtime/openshell.ts`
- `src/runtime/phase-scope.ts`
- `src/runtime/podman-probe.ts`
- `src/runtime/podman-version.ts`
- `src/runtime/seccomp-evidence.ts`
