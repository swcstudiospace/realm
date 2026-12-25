<!-- openwiki:v1 {"module":"src/omp","sourcesHash":"1f125511b10398b5670766a094d521ac011a471dce408a4a04a6ee002097cd76","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/omp/extension.ts","src/omp/guard.ts","src/omp/host-tools.ts","src/omp/plugin.ts","src/omp/status-render.ts","src/omp/tools.ts"]} -->
# src/omp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the Omp host integration that attaches Omp sessions to the Realm daemon, registers Realm tools and commands, enforces the daemon-reported policy on host tools, and paints session status.

## Interface

- `src/omp/extension.ts` exports default `realmExtension(pi, installed?)`, plus `reattachEnabledOf`, `pluginEnabledOf`, `pluginToolsOf`, and `sandboxOffOf` for parsing its environment and installed-boot inputs. It constructs the daemon attach, boot observer, and plugin via `createRealmPlugin`.
- `src/omp/plugin.ts` exports `createRealmPlugin(pi, options)` and `registerRealmPlugin(pi, options)`, types including `OmpExtensionApi`, `OmpSessionContext`, `DaemonAttach`, `RealmPluginOptions`, `RealmPluginHandle`, `RealmPluginView`, `ActiveSession`, and `SandboxSwitch`, constants `REALM_RETRY_COMMAND`, `PLUGIN_TOGGLE_TARGET`, and `pluginToggleLine(enabled)`. It re-exports `guardHostToolCall`, `GUARDED_HOST_TOOLS`, `REALM_STATUS_KEY`, `REALM_WIDGET_KEY`, `PLUGIN_TOGGLE_WIDGET_KEY`, and `renderRealmStatus`. The host calls its `session_start`, `session_switch`, `session_shutdown`, and `tool_call` handlers; it registers Realm tools and the `realm-retry`, `realm-heal`, `realm-down`, `realm-up`, `realm-off`, and `realm-on` commands.
- `src/omp/guard.ts` exports `guardHostToolCall`, `GUARDED_HOST_TOOLS`, `codeOfError`, `reportLinkLoss`, `armTimer`, `disarmTimer`, `reassertLastMode`, and `readStatus`, used by `src/omp/plugin.ts` for the `tool_call` hook, repaint poll, and tool execution posture checks.
- `src/omp/host-tools.ts` exports `hostToolSetOf`, `modeOf`, `setHostMode`, `HostToolSet`, and `HOST_TOOL_SET_BUDGET_MS`; `src/omp/tools.ts` exports `REALM_TOOL_NAMES`, `REALM_BASH_NAME`, `REALM_WRITE_NAME`, `REALM_EDIT_NAME`, `REALM_ROLLBACK_NAME`, `REALM_CHECKPOINT_CREATE_NAME`, `REALM_CHECKPOINT_RESTORE_NAME`, `PASS_THROUGH_HOST_TOOLS`, `READ_ONLY_HOST_TOOLS`, `DEFAULT_PLUGIN_TOOL_PATTERNS`, `isPluginToolAllowed`, `failClosedToolNames`, `sameToolNames`, `planHostTools`, and `realmToolDefinitions`.
- `src/omp/status-render.ts` exports `bucketOfPaint`, `renderRealmStatus`, `paint`, `paintError`, `paintRefusal`, `paintStatusRead`, `paintSandboxOff`, `notifyPaintTransition`, `shownBySession`, `nowIso`, and the widget-key constants.

## Contracts

- In `src/omp/extension.ts`, unset/`0`/`1` handling is strict for `REALM_OMP_REATTACH` and `REALM_OMP_ENABLED`, `off`/`on` for `REALM_OMP_SANDBOX`, and `all`/`listed` for `REALM_OMP_MCP_TOOLS`; other values throw `SCHEMA_INVALID` via `makeRealmError`. A bare `*` in `REALM_OMP_ALLOW_TOOLS` also throws. `pluginToolsOf` otherwise returns `DEFAULT_PLUGIN_TOOL_PATTERNS` plus trimmed extras, or only extras when `listed`.
- When `bounds.enabled` is false, `createRealmPlugin` returns an inert handle whose `view()` is `{state:"unbound",mode:null,link:"off"}` without registering handlers, and `realmExtension` writes one stderr notice and registers only a `session_start` notifier.
- `guardHostToolCall` returns `{block:true}` for non-string tool names via the backstop, for guarded `edit` with no session, and for unknown tools in fail-closed mode; allowed plugin tools and, when `session.sandboxOff` is true, all host tools return `undefined` without a status read. Daemon-decided tools return `undefined` after a successful status read so the daemon decides them. If the status read fails, guarded and daemon-decided tools are blocked with the error code, other tools with `POLICY_DENIED`, except daemon-decided tools in non-advisory mode return `undefined`; if `session.client` changed during any await, the verdict is `REALM_NOT_ACTIVE`.
- `readStatus` rejects with `REALM_NOT_ACTIVE` when there is no client or the session ends, and with `TOOL_TIMEOUT` after `bounds.guardStatusBudgetMs`. `modeOf` throws `POLICY_DENIED` for any mode other than `advisory` or `fail-closed`.
- `setHostMode` rejects with `POLICY_DENIED` when two changes are already in flight, serialises changes on `tools.queue`, bounds each setter by `HOST_TOOL_SET_BUDGET_MS` (5000), re-reads `getActiveTools()` after settling, and throws `POLICY_DENIED` on persistent mismatch ignoring only `resolve`, `reject`, `propose`, `report_issue` asymmetries.
- `isPluginToolAllowed` never matches `bash`, `edit`, or any `REALM_TOOL_NAMES` entry. In `src/omp/tools.ts`, `definitionOf` refuses `write`/`bash` with `POLICY_DENIED` when no native `invokeTool` exists, converts conditional native writes with `ifMatchSha256` to `SCHEMA_INVALID`, and `resultOf` refuses a successful read whose content is neither a `Uint8Array` nor a valid Buffer JSON shape with `SCHEMA_INVALID`.
- Attach outcomes in `src/omp/plugin.ts` never reject from `attach`; superseded or ended attempts close late clients and report nothing to `onAttach`. `endSession` clears all armed timers, the poll, and the client without calling `bringDown`.

## Connections

- `src/omp/extension.ts` depends on `src/daemon/launch.ts`, `src/daemon/client.ts`, `src/daemon/channel.ts`, `src/host/attach.ts`, `src/host/boot.ts`, `src/host/boot-observer.ts`, `src/host/manifest.ts`, `src/host/host-lease.ts`, `src/capability/host-identity.ts`, `src/runtime/host-paths.ts`, `src/session/paths.ts`, `src/core/errors.ts`, `src/core/package-version.ts`, and `src/observe/*`.
- `src/omp/plugin.ts`, `src/omp/guard.ts`, and `src/omp/host-tools.ts` depend on `src/host/boot.ts`, `src/core/errors.ts`, `src/core/state-machine.ts`, `src/core/policy.ts`, `src/core/lifecycle-contract.ts`, `src/daemon/client.ts`, `src/contract/validate.ts`, and `src/core/timeout.ts`; `src/omp/tools.ts` also depends on `src/tools/dispatch.ts`. Within the module, `extension.ts` wires `plugin.ts`, which composes `guard.ts`, `host-tools.ts`, `tools.ts`, and `status-render.ts`.

## Review notes

- Check any change to `deferStart`, `attempt`/`live` currency checks, or `releaseClient` for leaked or double-closed clients on superseded attaches, retries, and shutdown.
- Check guard changes against all branches: sandbox-off, allowed plugin tools, unreadable status in both modes, and client movement during awaits, since each returns a different verdict.
- Check `planHostTools` and `applyHostMode` together: owed-tool readback, gated-tool entitlement via `GATED_REALM_TOOLS`, and the Omp-managed tool exemption must stay consistent, or tools can be stranded removed or wrongly restored.
- Check new tool specs in `SPECS` for `hostName` collisions, `defaultInactive` gating, `toNative` posture handling, and that `callOf` still emits exactly one frozen key.
- Check status paints go only through `paint`/`writeWidget` via `setWidget`, that identical text stays suppressed by `lastPainted`, and that `notifyPaintTransition` still notifies only on bucket change after the first baseline.

<!-- openwiki:generated -->

## Files

- `src/omp/extension.ts`
- `src/omp/guard.ts`
- `src/omp/host-tools.ts`
- `src/omp/plugin.ts`
- `src/omp/status-render.ts`
- `src/omp/tools.ts`
