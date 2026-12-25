<!-- openwiki:v1 {"module":"src/omp","sourcesHash":"9159929af502dcd8c5e5aa8005fe3761ff8e812a30f8cb7c20d9e63e45c54803","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/omp/extension.ts","src/omp/guard.ts","src/omp/host-tools.ts","src/omp/plugin.ts","src/omp/status-render.ts","src/omp/tools.ts"]} -->
# src/omp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module wires the Realm daemon into the Omp host, gating host tools, registering Realm tools, painting status, and handling attach, re-attach, and sandbox on/off lifecycle.

## Interface

- `src/omp/extension.ts` default-exports `realmExtension(pi, installed?)`, the entry point invoked by Omp; it also exports pure parsers `reattachEnabledOf`, `pluginEnabledOf`, `sandboxOffOf`, and `pluginToolsOf` for direct testing.
- `src/omp/plugin.ts` exports `createRealmPlugin(pi, options)` returning a `RealmPluginHandle` (`tools`, `view()`), `registerRealmPlugin` returning only the `HostToolSet`, `pluginToggleLine`, `PLUGIN_TOGGLE_TARGET`, `REALM_RETRY_COMMAND`, and types `OmpExtensionApi`, `OmpSessionContext`, `DaemonAttach`, `RealmPluginOptions`, `ActiveSession`, `RealmPluginView`, `PluginAttachOutcome`, `SandboxSwitch`; it re-exports `guardHostToolCall` and `GUARDED_HOST_TOOLS` from `src/omp/guard.ts`, and status constants from `src/omp/status-render.ts`. The plugin registers `session_start`, `session_switch`, `session_shutdown`, and `tool_call` handlers, Realm tools via `registerTool`, and commands `realm-retry`, `realm-heal`, `realm-down`, `realm-up`, `realm-off`, `realm-on`.
- `src/omp/guard.ts` exports `guardHostToolCall`, `readStatus`, `reassertLastMode`, `reportLinkLoss`, `codeOfError`, `armTimer`, `disarmTimer`, and `GUARDED_HOST_TOOLS` (`["edit"]`), called by the plugin's `tool_call` handler and poll path.
- `src/omp/host-tools.ts` exports `hostToolSetOf`, `setHostMode`, `modeOf`, `HOST_TOOL_SET_BUDGET_MS`, and `HostToolSet`, called from the guard, plugin attach, repaint, and sandbox-off paths.
- `src/omp/tools.ts` exports `realmToolDefinitions`, `planHostTools`, `failClosedToolNames`, `isPluginToolAllowed`, `sameToolNames`, `REALM_TOOL_NAMES`, `REALM_BASH_NAME`, `REALM_WRITE_NAME`, `REALM_EDIT_NAME`, `REALM_ROLLBACK_NAME`, `REALM_CHECKPOINT_CREATE_NAME`, `REALM_CHECKPOINT_RESTORE_NAME`, `PASS_THROUGH_HOST_TOOLS`, `READ_ONLY_HOST_TOOLS`, and `DEFAULT_PLUGIN_TOOL_PATTERNS` (`["mcp__*"]`).
- `src/omp/status-render.ts` exports `renderRealmStatus`, `paint`, `paintError`, `paintRefusal`, `paintStatusRead`, `paintSandboxOff`, `bucketOfPaint`, `notifyPaintTransition`, `shownBySession`, `nowIso`, and widget key constants (values redacted in the source given).

## Contracts

- Invalid `REALM_OMP_REATTACH`, `REALM_OMP_ENABLED`, `REALM_OMP_SANDBOX`, `REALM_OMP_ALLOW_TOOLS` (bare `*`), or `REALM_OMP_MCP_TOOLS` values in `src/omp/extension.ts` throw `SCHEMA_INVALID` before registration; an invalid installed boot block does the same via manifest parsing.
- When `bounds.enabled` is false, `createRealmPlugin` returns without registering tools, commands, or handlers, and the extension writes one stderr notice and registers only a `session_start` notify handler.
- The guard blocks non-string tool names and unclassifiable calls via the backstop, passes allowlisted plugin tools without a daemon read, passes all host tools when `sandboxOff` is set, and otherwise reads daemon status under `guardStatusBudgetMs`; on unreadable status it blocks guarded and daemon-decided tools, re-asserts the last mode, and can report link loss. A session whose `client` changed during the await returns `REALM_NOT_ACTIVE`.
- `setHostMode` in `src/omp/host-tools.ts` rejects with `POLICY_DENIED` when two changes are already in flight, times out a setter after 5,000 ms, re-reads the active set after settling, and throws `POLICY_DENIED` on persistent readback mismatch; `modeOf` rejects any status mode other than `advisory` or `fail-closed`.
- Attach in `src/omp/plugin.ts` races the daemon attach and first status read against `startupBudgetMs`; superseded or ended attempts close late clients and paint nothing. `session.mode` is published only after `setHostMode` succeeds. Re-attach is bounded by `bounds.reattach.retryCap` and jittered delays; illegal link transitions notify and change nothing.
- In `src/omp/tools.ts`, `isPluginToolAllowed` never matches `bash`, `edit`, or any Realm tool name; a conditional native write with `ifMatchSha256` throws `SCHEMA_INVALID`; malformed read bytes produce a `SCHEMA_INVALID` refusal; non-`RealmError` daemon failures map to `REALM_NOT_ACTIVE`.

## Connections

- `src/omp/extension.ts` depends on `../daemon/launch.js`, `../daemon/client.js`, `../daemon/channel.js`, `../host/attach.js`, `../host/boot.js`, `../host/boot-observer.js`, `../host/manifest.js`, `../host/host-lease.js`, `../capability/host-identity.js`, `../runtime/host-paths.js`, `../session/paths.js`, `../core/errors.js`, `../core/package-version.js`, and `../observe/*`; it is the only file in this set that reads `process.env` directly.
- `src/omp/plugin.ts` depends on `../core/errors.js`, `../core/lifecycle-contract.js`, `../core/state-machine.js` (types), `../daemon/client.js` (types), `../daemon/channel.js`, `../contract/validate.js` (types), and `../host/boot.js`.
- `src/omp/guard.ts` and `src/omp/host-tools.ts` depend on `../core/errors.js`, `../core/policy.js` (types), `../core/timeout.js`, `../host/boot.js`, and sibling `src/omp/*` modules.
- `src/omp/tools.ts` depends on `../contract/validate.js`, `../core/errors.js`, and `../tools/dispatch.js` (types); `src/omp/status-render.ts` depends on `../core/status.js` and `../core/lifecycle-contract.js`.

## Review notes

- Check any change to env parsing in `src/omp/extension.ts` against all three switches together: the module-level `sandboxSwitches` map is shared per `stateDir` across repeated factory calls, and precedence between env values, the installed boot block, and the `omp-sandbox-off` marker file must stay explicit.
- Check guard changes for the `moved()`/`isCurrent()` re-checks after every await, the unreadable-status branches per tool class, and that `session.mode` is not published before `setHostMode` resolves.
- Check `planHostTools` changes for the owed/entitled logic: gated Realm tools require a held gating built-in, owed tools no longer registered drop out, and the `off` plan drops gated tools while restoring owed ones.
- Check status changes for deduplication via the `lastPainted` `WeakMap` and the bucket-transition baseline in `notifyPaintTransition`, which must not notify on the first paint.
- Check tool definition changes for name collisions: `realm_edit` deliberately differs from built-in `edit`, while `read`, `write`, and `bash` intentionally share built-in names and route through `posture` and `invokeTool`.

<!-- openwiki:generated -->

## Files

- `src/omp/extension.ts`
- `src/omp/guard.ts`
- `src/omp/host-tools.ts`
- `src/omp/plugin.ts`
- `src/omp/status-render.ts`
- `src/omp/tools.ts`
