<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"f115a82debe44a757b0f993719e81b22ac61de3a61498cf104233c53e73ab7dd","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/host/toml-table.ts","src/host/types.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines host-neutral contracts and conservative planners/scanners for locating, installing, and removing owned entries in host configuration files.

## Interface

- `src/host/types.ts` exports `HOST_IDS` (24 frozen host identifiers), `HostId`, `HostTier`, `IntegrationKind`, `HostEnv`, `HostHomeSpec`, `InstallRecipe`, `HostShadow`, `HostRuntimeEntry`, `HostCapability`, `HostCapabilityRequest`, `BootBounds`, `HostLaunch`, `HostPluginManifest`, `HostStatus`, `HostDetection`, `HostOperationOptions`, `HostOperationResult`, `HostLinkStatus`, `HostGuardVerdict`, `HostTimers`, `HostStatusSink`, `HostBootEvent`, `HostBootDeps`, `HostBootHook`, `HostBootHookFactory`, `HostAdapter`, and re-exports `Policy`. No external callers are shown in the given source.
- `src/host/toml-table.ts` exports `tomlTableState(outside, path)` returning `"free" | "taken" | "unreadable"`, and `locateTomlTable(content, path)` returning an absent/present/foreign/unreadable location. `locateTomlTable` calls `tomlTableState` on the text outside a located table.
- `src/host/yaml-scan.ts` exports `scanYamlMap(content, path)`, plus types `YamlEntryValue`, `YamlParent`, `YamlEntryLocation`, and `YamlScan`.
- `src/host/yaml-owned.ts` exports `planYamlMapInstall(recipe, state)`, `planYamlMapUninstall(recipe, state)`, and `ownedYamlMapPart(recipe, content)`. These call `scanYamlMap` from `src/host/yaml-scan.ts`.

## Contracts

- `src/host/toml-table.ts`: input over 1 MiB returns `"unreadable"`; a line starting with `[` that does not match the header pattern, or whose opening/closing bracket lengths differ, also returns `"unreadable"`. A header whose segments start with `path`, or an assignment whose full contextual key overlaps `path` in either direction (or, with no context, shares its first segment), returns `"taken"`. `locateTomlTable` only locates the exact line `` `[${path.join(".")}]` ``; the table ends before the next line whose trimmed text starts with `[`, excluding trailing blank/comment lines, and any non-`"free"` state outside that span yields foreign or unreadable.
- `src/host/yaml-scan.ts`: input over 1 MiB or containing NUL, BOM, U+0085, U+2028, or U+2029 returns `unreadable`; mixed CRLF/LF endings, lone CR, tab indentation, unclosed quotes, document markers/directives, and unclassifiable column-0 lines also yield `unreadable` via the classifier. Duplicate parents or children, a scalar/flow/sequence parent other than `{}`, yield `foreign`. `present` includes parsed entry value or `null` when `readEntry` rejects its constructs.
- `src/host/yaml-owned.ts`: `ownedEntry` throws `SchemaInvalidError` unless the path has exactly two safe segments, value keys match its pattern, strings pass `plainString` (non-empty, ≤256 chars, no typed-word/number-start forms), and arrays have ≤16 plain strings. Install throws `HostRefusal("unparseable")` on unreadable scans and `HostRefusal("foreign-content")` on foreign scans or unowned values; an equal-value entry is a no-op only claimed when the prior receipt hash matches. Uninstall returns no changes without a receipt entry, throws `HostRefusal("drifted")` on path/hash/value mismatch, and removes the file only when it was receipt-created and removal empties it. `ownedYamlMapPart` maps unreadable to `{parsed: false, sha256: null}`, absent to `null`, and foreign/null-valued entries to a fixed hash.

## Connections

- `src/host/types.ts` imports types from `src/contract/validate.ts`, `src/daemon/client.ts`, `src/core/errors.ts`, `src/core/states.ts`, and `src/session/paths.ts`.
- `src/host/yaml-owned.ts` imports `SchemaInvalidError`, `ReceiptEntry`, helpers and types from `src/host/recipe.ts`, `scanYamlMap` and types from `src/host/yaml-scan.ts`, and `InstallRecipe` from `src/host/types.ts`.
- `src/host/yaml-scan.ts` imports only the `InstallRecipe` type from `src/host/types.ts`; `src/host/toml-table.ts` has no imports in the given source.

## Review notes

- Check segment comparison and exact-header matching in `src/host/toml-table.ts` against dotted, quoted, nested, and sub-table definitions.
- Check that `src/host/yaml-scan.ts` classification, block-scalar skipping, duplicate detection, and `readEntry` acceptance stay consistent with what `src/host/yaml-owned.ts` hashes and rewrites.
- Check receipt flags (`createdFile`, `createdDirs`, `createdParents`, `separatorAdded`) propagation, line-ending preservation, and `removed` hash-candidate selection on uninstall.
- Check any new `InstallRecipe` kind or `HOST_IDS` entry against `HostRuntimeEntry`, `HostAdapter`, and the recipe planners that consume them.

<!-- openwiki:generated -->

## Files

- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
