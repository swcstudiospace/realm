<!-- openwiki:v1 {"module":"src/omp","sourcesHash":"ce4c0e78f11e7be46b584960ec8aa8c66dd609a76e633522f85c62d810fd8d81","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/omp/extension.ts","src/omp/guard.ts","src/omp/host-tools.ts","src/omp/plugin.ts","src/omp/status-render.ts","src/omp/tools.ts"]} -->
# src/omp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the Omp host integration that registers Realm tools and commands, attaches Omp sessions to the daemon, and applies daemon-reported policy to host tool calls.

## Interface

- `src/omp/extension.ts` default-exports `realmExtension(pi, installed?)`, the entry point that builds bounds, attach, observer, and plugin options and calls `createRealmPlugin`; it also exports `reattachEnabledOf`, `pluginEnabledOf`, `pluginToolsOf`, and `sandboxOffOf` for parsing operator switches.
- `src/omp/plugin.ts` exports `createRealmPlugin(pi, options)` and `registerRealmPlugin(pi, options)`, plus types `OmpExtensionApi`, `OmpSessionContext`, `OmpStatusUi`, `DaemonAttach`, `RealmPluginOptions`, `ActiveSession`, `RealmPluginView`, and `RealmPluginHandle`; it re-exports `guardHostToolCall` and `GUARDED_HOST_TOOLS` from `src/omp/guard.ts` and status keys from `src/omp/status-render.ts`. It registers `session_start`, `session_switch`, `session_shutdown`, and `tool_call` handlers, Realm tools via `pi.registerTool`, and commands `realm-retry`, `realm-heal`, `realm-down`, `realm-up`, `realm-off`, and `realm-on`.
- `src/omp/guard.ts` exports `GUARDED_HOST_TOOLS` (`["edit"]`), `guardHostToolCall`, `readStatus`, `reassertLastMode`, `reportLinkLoss`, `codeOfError`, `armTimer`, and `disarmTimer`, used by `src/omp/plugin.ts`.
- `src/omp/host-tools.ts` exports `hostToolSetOf`, `setHostMode`, `modeOf`, `HostToolSet`, and `HOST_TOOL_SET_BUDGET_MS`, used by the plugin and guard to change Omp's active tool list.
- `src/omp/tools.ts` exports `REALM_TOOL_NAMES`, `REALM_BASH_NAME`, name constants for write/edit/rollback/checkpoint tools, `PASS_THROUGH_HOST_TOOLS`, `DEFAULT_PLUGIN_TOOL_PATTERNS`, `isPluginToolAllowed`, `failClosedToolNames`, `sameToolNames`, `planHostTools`, and `realmToolDefinitions`, which the plugin registers.
- `src/omp/status-render.ts` exports `renderRealmStatus`, `paint`, `paintError`, `paintRefusal`, `paintStatusRead`, `paintSandboxOff`, `notifyPaintTransition`, `bucketOfPaint`, `shownBySession`, `nowIso`, and the widget key constants whose literal values are redacted in the given source.

## Contracts

- In `src/omp/extension.ts`, switch parsers accept only enumerated values and throw `SCHEMA_INVALID` otherwise: re-attach is unset/`0`/`1`, plugin enable is `1`/`0`/unset, sandbox is `off`/`on`/unset, and `pluginToolsOf` rejects a bare `*` pattern or an `mcpTools` value other than unset, `all`, or `listed`.
- When `bounds.enabled` is false, `createRealmPlugin` returns a handle whose `view()` is `{state: "unbound", mode: null, link: "off"}` without registering tools, commands, or handlers; `realmExtension` additionally writes a disabled notice to stderr and registers a `session_start` handler that calls `ctx.ui.notify` when available.
- `guardHostToolCall` returns `undefined` for allowed plugin tools, pass-through tools not in its daemon-decided set, sandbox-off sessions, and daemon-decided tools after a status read; a non-string tool name goes to `backstopVerdict`; a null session blocks `edit` with reason `realm not started`; if the session's client changed during an await it blocks with `REALM_NOT_ACTIVE`; unreadable status blocks guarded or daemon-decided tools via `unreadableVerdict` or `POLICY_DENIED` paths shown in the code; in non-advisory mode non-allowed tools are blocked with `POLICY_DENIED`, while advisory mode lets them pass.
- `setHostMode` in `src/omp/host-tools.ts` serializes changes through a queue, rejects with `POLICY_DENIED` when two changes are already unsettled, times out a setter at `HOST_TOOL_SET_BUDGET_MS` (5000) with `TOOL_TIMEOUT`, re-reads the active set after settling, and throws `POLICY_DENIED` on a persistent wanted/reported mismatch; `modeOf` throws `POLICY_DENIED` for any status mode other than `advisory` or `fail-closed`.
- In `src/omp/plugin.ts`, `attach` never rejects to its callers: failures become `{outcome: "failed", code, causeCode}`, a startup timer rejects the race with `STARTUP_BUDGET_EXCEEDED`, and a superseded or ended attempt closes any late-arriving client and returns `{outcome: "superseded"}`; `endSession` clears all armed timers and the poll, closes the client, and does not send `down`.
- In `src/omp/tools.ts`, each definition sends a single-key `ToolCall` via `callOf`; `inWorkspace` rewrites only absolute `path` values under the workspace root (or `/workspace` alias when applicable); a native write delegation with `ifMatchSha256` present throws `SCHEMA_INVALID`; a successful read whose content is neither a `Uint8Array` nor a valid Buffer-shaped object becomes a `SCHEMA_INVALID` refusal; non-`RealmError` failures in `refusalOf` and `codeOfError` map to `REALM_NOT_ACTIVE`.
- In `src/omp/status-render.ts`, `writeWidget` returns false and does not update its `WeakMap` cache when `ui.setWidget` is not a function, deduplicates identical text per UI object, and `notifyPaintTransition` records the first bucket as a baseline and notifies only on a later bucket change.

## Connections

- `src/omp/extension.ts` depends on `src/daemon/launch.ts`, `src/daemon/client.ts`, `src/daemon/channel.ts`, `src/runtime/host-paths.ts`, `src/session/paths.ts`, `src/host/attach.ts`, `src/host/boot.ts`, `src/host/boot-observer.ts`, `src/host/manifest.ts`, `src/host/host-lease.ts`, `src/capability/host-identity.ts`, `src/core/errors.ts`, `src/core/package-version.ts`, and `src/observe/*`, and is the only file in this set that reads `process.env`.
- `src/omp/plugin.ts` depends on `src/core/errors.ts`, `src/daemon/client.ts` types, `src/host/boot.ts`, `src/host/unknown-outcome.ts`, `src/core/lifecycle-contract.ts`, and the sibling `guard.ts`, `host-tools.ts`, `tools.ts`, and `status-render.ts` modules.
- `src/omp/guard.ts` depends on `src/host/boot.ts` for verdicts and link-lost codes, `src/core/policy.ts` and `src/contract/validate.ts` types, and sibling `host-tools.ts`, `tools.ts`, and `status-render.ts`.
- `src/omp/tools.ts` depends on `src/contract/validate.ts` for `ToolCall`/`ToolName`, `src/core/errors.ts`, and `src/tools/dispatch.ts` for `ToolOutcome`; `src/omp/status-render.ts` depends on `src/core/status.ts`, `src/core/state-machine.ts`, and `src/core/lifecycle-contract.ts`.

## Review notes

- Check any change to switch parsing in `src/omp/extension.ts` against the throw-on-invalid behaviour and the unset fallbacks to installed boot settings and the sandbox-off marker file.
- Check guard changes for the moved-client checks after each await, the daemon-decided list in `src/omp/guard.ts`, and the advisory versus fail-closed branches, since several paths return `undefined` to let a call proceed.
- Check `src/omp/host-tools.ts` changes for queue accounting (`inFlight` increment/decrement), read-back of `tools.removed`, and the settle-then-recheck path before the `POLICY_DENIED` throw.
- Check plugin changes for timer ownership in `ActiveSession.timers`, poll clearing in `endSession` and `settleOff`, and the sandbox switch shared through `SandboxSwitch.operator` across registrations.
- Check `src/omp/tools.ts` changes for gated-tool entitlement in `planHostTools`, the `isPluginToolAllowed` exclusions for `bash`, `edit`, and Realm tool names, and native delegation in `definitionOf` for read, write, and bash.

<!-- openwiki:generated -->

## Files

- `src/omp/extension.ts`
- `src/omp/guard.ts`
- `src/omp/host-tools.ts`
- `src/omp/plugin.ts`
- `src/omp/status-render.ts`
- `src/omp/tools.ts`
