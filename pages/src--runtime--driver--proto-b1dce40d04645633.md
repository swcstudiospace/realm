<!-- openwiki:v1 {"module":"src/runtime/driver/proto","sourcesHash":"eb09ce5a9c60d1791cf36feda1d058de008371bc7c1a5c9d46f757d24ea5f512","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/runtime/driver/proto/compute_driver.proto","src/runtime/driver/proto/datamodel.proto","src/runtime/driver/proto/extension.proto","src/runtime/driver/proto/options.proto","src/runtime/driver/proto/sandbox.proto"]} -->
# src/runtime/driver/proto

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module defines the protobuf contracts between the gateway, compute drivers, sandbox supervisors, and shared data-model types.

## Interface

`src/runtime/driver/proto/compute_driver.proto` declares package `openshell.compute.v1` and service `ComputeDriver` with RPCs `GetCapabilities`, `AuthenticateSandbox`, `ValidateSandboxCreate`, `GetSandbox`, `ListSandboxes`, `CreateSandbox`, `StopSandbox`, `StartSandbox`, `DeleteSandbox`, `WatchSandboxes` (server-streaming `WatchSandboxesEvent`), `EnsureWorkspace`, and `DeleteWorkspace`. Its principal messages are `DriverSandbox`, `DriverSandboxSpec`, `DriverSandboxTemplate`, `DriverSandboxStatus`, `GetCapabilitiesResponse`, `ResourceCapabilities`, `ResourceRequirements`, `WorkloadIdentityRequest`, `ResolvedWorkloadIdentity`, `DriverFenceEvidence`, and `IsolationBackendRegistration`. No caller implementations are shown in the provided sources.

`src/runtime/driver/proto/sandbox.proto` declares package `openshell.sandbox.v1` with `SandboxPolicy` and its `FilesystemPolicy`, `LandlockPolicy`, `ProcessPolicy`, `NetworkPolicyRule`, `NetworkEndpoint`, `L7Rule`, `L7Allow`, `L7DenyRule`, and `McpOptions`, plus config types `GetSandboxConfigRequest`, `GetSandboxConfigResponse`, `SandboxConfigSnapshot`, `SettingValue`, `EffectiveSetting`, and `SupervisorMiddlewareService`. No service is declared in the shown portion.

`src/runtime/driver/proto/datamodel.proto` declares package `openshell.datamodel.v1` with `WorkspaceSelector`, `ObjectMeta`, `Workspace`, `Provider`, and `CredentialHandle`. `src/runtime/driver/proto/extension.proto` declares package `openshell.extension.v1` with `ProtocolVersion` and `PeerMetadata`. `src/runtime/driver/proto/options.proto` declares package `openshell.options.v1` with `AuthorizationRule` and custom options extending `google.protobuf.MethodOptions` and `google.protobuf.FieldOptions`.

## Contracts

Field numbers and `reserved` numbers and names are part of the wire contract in all five files; for example `GetCapabilitiesResponse` reserves 4, 5, `supports_gpu`, and `gpu_count`, and `DriverSandboxSpec` reserves 10 and `gpu_device`. `oneof` groups constrain a message to one variant: `WorkspaceSelector.selection`, `IsolationBackendRegistration.endpoint`, `WatchSandboxesEvent.payload`, and `SettingValue.value`. `optional` presence is explicit on `GpuResourceRequirements.count`, `DriverSandboxTemplate.user_namespaces`, and fields of `McpOptions`.

Fields annotated with `(openshell.options.v1.secret) = true` include `AuthenticateSandboxRequest.credential`, `DriverSandboxSpec.sandbox_token` and `launch_authentication`, `StartSandboxRequest.launch_authentication`, and `Provider.credentials`. Enum zero values are named `*_UNSPECIFIED` in `WorkspacePhase`, `NetworkTlsMode`, `NetworkEnforcementMode`, `NetworkAccessPreset`, `SettingScope`, and `PolicySource`. Deprecated values appear only in `NetworkTlsMode` (`NETWORK_TLS_MODE_TERMINATE`, `NETWORK_TLS_MODE_PASSTHROUGH`). Beyond message structure, types, presence, and annotations, the provided `.proto` sources contain no executable validation or failure-handling code.

## Connections

`src/runtime/driver/proto/compute_driver.proto` imports `google/protobuf/struct.proto`, `google/protobuf/timestamp.proto`, `extension.proto`, `options.proto`, and `sandbox.proto`; it uses `openshell.extension.v1.PeerMetadata`, `openshell.sandbox.v1.SandboxPolicy`, and the `secret` field option. `src/runtime/driver/proto/sandbox.proto` imports `google/protobuf/struct.proto`, `google/protobuf/duration.proto`, and `datamodel.proto`, and uses `openshell.datamodel.v1.WorkspaceSelector`. `src/runtime/driver/proto/datamodel.proto` imports `options.proto` and `google/protobuf/timestamp.proto`. `src/runtime/driver/proto/options.proto` imports `google/protobuf/descriptor.proto`. `src/runtime/driver/proto/extension.proto` imports no project files in the shown source.

## Review notes

Check that changed or removed fields reserve their numbers and names, that new fields do not reuse reserved ranges, and that `oneof` and `optional` changes are intentional wire changes. Check that any new credential-bearing field carries the `secret` option and that existing annotated fields retain it. Check cross-file references when renaming packages, messages, or fields in `extension.proto`, `sandbox.proto`, or `datamodel.proto`, since `compute_driver.proto` and `sandbox.proto` depend on them. Check enum additions against the existing `*_UNSPECIFIED` zero value and deprecated entries.

<!-- openwiki:generated -->

## Files

- `src/runtime/driver/proto/compute_driver.proto`
- `src/runtime/driver/proto/datamodel.proto`
- `src/runtime/driver/proto/extension.proto`
- `src/runtime/driver/proto/options.proto`
- `src/runtime/driver/proto/sandbox.proto`
