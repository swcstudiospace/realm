<!-- openwiki:v1 {"module":"src/runtime (2/3)","sourcesHash":"7948108f20beb5b2131a1c0c6688920b8365630d29510d00dcaa990c575811ce","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/runtime/gateway-config.ts","src/runtime/hardening.ts","src/runtime/host-paths.ts","src/runtime/kernel-caps.ts","src/runtime/libpod-client.ts","src/runtime/libpod-routes.ts","src/runtime/openshell.ts","src/runtime/phase-scope.ts","src/runtime/podman-probe.ts","src/runtime/podman-version.ts","src/runtime/scratch-record.ts","src/runtime/seccomp-evidence.ts"]} -->
# src/runtime (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase configures, creates, and verifies the Podman/OpenShell sandbox runtime, including gateway configuration, container hardening, libpod access, and prerequisite probes.

## Interface

- `src/runtime/gateway-config.ts` exports `RealmGatewayPkiPaths`, `RealmGatewayInput`, `BUILTIN_ISOLATION_BACKEND`, `GATEWAY_ID_PATTERN`, `realmGatewayPkiPaths`, and `renderRealmGatewayConfig`.
- `src/runtime/hardening.ts` exports `HARDENING_PROFILE`, `HARDENING_PROPERTIES`, `HardeningBinding`, `verifyInspect`, `channelOptionFailures`, `hardeningEvidenceDigest`, `maxConcurrentSessions`, `MAX_CONCURRENT_SESSIONS`, `tmpfsOptionsOf`, `tmpfsSizeBytes`, `digestOf`, `isDesktopImageRef`, `scratchVolumeNameOf`, `scratchVolumeLabelsOf`, `profileResources`, `resourcesWithinProfile`, `encodeResources`, and runtime, channel, scratch, and resource-label constants.
- `src/runtime/host-paths.ts` exports `resolveConfigPath`, `readHostRuntime`, `podmanSocketPath`, `withRuntimeDirFallback`, `defaultPolicyPath`, and `isDirectEntry`.
- `src/runtime/kernel-caps.ts` exports `LIVE_PROPERTIES`, `KERNEL_STATUS_FIELD`, `attachKernelCaps`, `liveCapabilityFailures`, `kernelStatusOf`, and `readHostProcStatus`.
- `src/runtime/libpod-client.ts` exports `LibpodClient` with `info`, container list/inspect/stop/remove/create/start, and volume create/inspect/list/remove methods, plus `ContainerSpec`, `LibpodInspect`, timeout constants, and `validateContainerSpec`.
- `src/runtime/libpod-routes.ts` exports `LIBPOD_ROUTES`, ID/version patterns, `checkRouteId`, `routeTarget`, and `matchLibpodRoute`.
- `src/runtime/openshell.ts` exports sandbox-name helpers, argv builders for create/exec/delete/list/status/policy-set, `runOpenShellCreate`, `deleteSandbox`, `buildPolicyDocument`, `writePolicyDocument`, `policyDocumentChanged`, and `holdsEgressBeyond`.
- `src/runtime/phase-scope.ts` exports `PhaseScope`, `scopeOfPhase`, `admitPhaseBroker`, and `admitPhasePath`.
- `src/runtime/podman-probe.ts` exports `probePodman` and injected `RunCommand`/`ConnectSocket` types; `src/runtime/podman-version.ts` exports `OPENSHELL_MIN_PODMAN_MAJOR`, `parsePodmanVersion`, and `podmanSkipReason`.
- `src/runtime/scratch-record.ts` exports `recordScratchDir` and `readScratchDir`; `src/runtime/seccomp-evidence.ts` exports `attachSeccompEvidence`, `keyringEvidenceHolds`, syscall-verdict functions, and `readHostOciConfig`.

Internal calls shown include `LibpodClient` using routes, hardening values, and scratch naming; `verifyInspect` using kernel, seccomp, and OCI evidence fields; and `runOpenShellCreate` using `LibpodClient` label listing.

## Contracts

- Invalid gateway tokens, bind addresses, ports, and paths throw `SCHEMA_INVALID`; accepted values are interpolated without escaping. `realmGatewayPkiPaths` returns a frozen object.
- `verifyInspect` returns failed property names in `HARDENING_PROPERTIES` order; missing, mistyped, or absent evidence fields produce failures. `channelOptionFailures` similarly returns ordered channel failures.
- `maxConcurrentSessions` and `tmpfsOptionsOf` throw `SCHEMA_INVALID` for non-positive, non-integer, undersized, or unknown inputs. Resource values must be positive integers at or below `HARDENING_PROFILE`.
- `LibpodClient` constructor and methods validate socket, timeouts, seccomp path, IDs, labels, volume names, and `ContainerSpec`. Timeouts and transport failures map to `PODMAN_MACHINE_DOWN`, unexpected 5xx to `PODMAN_REQUEST_FAILED`, malformed or unexpected replies to `SCHEMA_INVALID`, and create conflicts to `SANDBOX_NAME_IN_USE`.
- `attachKernelCaps` and `attachSeccompEvidence` first delete inbound evidence fields and attach nothing when host evidence cannot be read or validated.
- OpenShell builders throw `SCHEMA_INVALID` for invalid session, path, CPU, memory, image, or argv inputs. `runOpenShellCreate` maps deadline, create, and non-transient lookup failures to `OPENSHELL_START_FAILED`, and multiple matches to `OPENSHELL_LABEL_AMBIGUOUS`.
- Phase broker/path denials throw `POLICY_DENIED`. `probePodman` returns structured `PODMAN_MISSING`, `PODMAN_UNSUPPORTED_VERSION`, or `PODMAN_MACHINE_DOWN` failures rather than throwing for those checks.

## Connections

- These files import Node `node:path`, `node:net`, `node:fs`, `node:http`, `node:crypto`, `node:url`, and `node:perf_hooks` APIs.
- Shared internal imports include `../core/errors.js`, `../core/timeout.js`, `../core/confinement-graph.js`, `../contract/validate.js`, `../fs/atomic-write.js`, `../fs/root.js`, `../fs/canonicalize.js`, and `../session/paths.js`.
- Runtime-internal dependencies include `./config.js`, `./config-file.js`, `./create-evidence.js`, `./desktop-attach.js`, `./driver/sandbox-binding.js`, `./driver/seccomp-profile.js`, `./egress.js`, and the files listed above.

## Review notes

- Check that any `HARDENING_PROFILE` change is reflected in both `containerCreateBody` and the corresponding `verifyInspect` or `channelOptionFailures` check.
- Check gateway pattern, path, port, and rendering changes together; refused input must remain refused rather than escaped.
- Check route, timeout, status-code, and response-field changes across `src/runtime/libpod-routes.ts`, `src/runtime/libpod-client.ts`, and inspect consumers.
- Check evidence producers and consumers together: `KERNEL_STATUS_FIELD`, `SECCOMP_EVIDENCE_FIELD`, OCI fields, resource labels, scratch labels, and mount counts.
- Check OpenShell argv changes for added flags, empty elements, session-name derivation, and policy-document rendering.

<!-- openwiki:generated -->

## Files

- `src/runtime/gateway-config.ts`
- `src/runtime/hardening.ts`
- `src/runtime/host-paths.ts`
- `src/runtime/kernel-caps.ts`
- `src/runtime/libpod-client.ts`
- `src/runtime/libpod-routes.ts`
- `src/runtime/openshell.ts`
- `src/runtime/phase-scope.ts`
- `src/runtime/podman-probe.ts`
- `src/runtime/podman-version.ts`
- `src/runtime/scratch-record.ts`
- `src/runtime/seccomp-evidence.ts`
