<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"bcf2fc6bc751ae3b8006d8ed20ec2bf9f9ee5615a3dae6806e3593670a90291a","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/host/toml-table.ts","src/host/types.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part defines host plugin contracts and conservative scanners and planners for owned TOML and YAML configuration entries.

## Interface

`src/host/types.ts` exports `HOST_IDS` and types including `HostId`, `HostTier`, `IntegrationKind`, `HostEnv`, `HostHomeSpec`, `InstallRecipe`, `HostRuntimeEntry`, `HostPluginManifest`, `HostAdapter`, `HostBootHook`, `HostBootDeps`, `HostBootEvent`, `HostTimers`, and `HostStatusSink`, and re-exports `Policy`. Within the shown sources, `src/host/yaml-owned.ts` consumes `InstallRecipe`; external callers of these types are not shown.

`src/host/toml-table.ts` exports `tomlTableState(outside, path)`, returning `"free" | "taken" | "unreadable"`, and `locateTomlTable(content, path)`, returning an absent, present, foreign, or unreadable location. `locateTomlTable` calls `tomlTableState`; other callers are not shown.

`src/host/yaml-scan.ts` exports `scanYamlMap(content, path)` and types `YamlScan`, `YamlParent`, `YamlEntryLocation`, and `YamlEntryValue`. `src/host/yaml-owned.ts` exports `planYamlMapInstall`, `planYamlMapUninstall`, and `ownedYamlMapPart`; all three call helpers in that file, and the planners and status function call `scanYamlMap`.

## Contracts

`tomlTableState` returns `"unreadable"` for input over 1 MiB or for a line starting with `[` that does not match its header pattern or whose opening and closing bracket lengths differ. It returns `"taken"` when a header path has the target as a prefix, or when an assignment's context-qualified key either is a prefix of the target, has the target as a prefix, or, without context, shares the target's first segment. Lines that are blank, comments, or non-assignments are otherwise skipped.

`locateTomlTable` finds only a line exactly equal to `[` plus `path.join(".")` plus `]`, after removing a trailing carriage return. A located table ends at its last non-blank, non-comment line before another line whose trimmed start begins with `[`. It returns `"present"` only if `tomlTableState` on the text outside that range returns `"free"`; otherwise it maps `"free"` to absent, `"taken"` to foreign, and `"unreadable"` to unreadable. Present `text` joins the located lines with `"\n"` and appends a final `"\n"`.

`scanYamlMap` returns `"unreadable"` for input over 1 MiB, forbidden characters, mixed line endings, a lone carriage return, or classification failures in `classify`. It returns `"foreign"` for duplicate parents or children, a non-block parent, a flow parent other than `{}`, or a sequence parent. `"free"` means the child is absent; `"present"` supplies offsets, child indent, and a parsed value or `null` when `readEntry` rejects the entry form.

In `src/host/yaml-owned.ts`, `ownedEntry` throws `SchemaInvalidError` unless the recipe path has exactly two acceptable segments and every value is an acceptable plain string or an array of at most 16 such strings, each at most 256 characters. Install throws `HostRefusal("unparseable")` for unreadable scans and `HostRefusal("foreign-content")` for foreign scans or unowned differing values. Uninstall throws `HostRefusal("drifted")` when the receipt entry mismatches the file or hash, or when the present value does not hash to the receipt's `ownedSha256`.

## Connections

`src/host/types.ts` imports types from `../contract/validate.js`, `../daemon/client.js`, `../core/errors.js`, `../core/states.js`, and `../session/paths.js`. `src/host/yaml-owned.ts` imports from `../contract/validate.js`, `./receipt.js`, `./recipe.js`, `./yaml-scan.js`, and `./types.js`. `src/host/yaml-scan.ts` imports only the `InstallRecipe` type from `./types.js`. `src/host/toml-table.ts` has no imports in the shown source.

## Review notes

Check prefix-direction changes in `startsWith` calls, exact-header matching in `locateTomlTable` against quoted or dotted path segments, and offset and line-ending handling when table boundaries move. For YAML, check receipt ownership before any no-op, replacement, or removal; `createdFile`, `createdParents`, `createdDirs`, and `separatorAdded` affect uninstall reconstruction. Verify that `ownedYamlMapPart` still maps foreign or unparsable-value entries to the fixed foreign hash and unreadable files to `parsed: false`.

<!-- openwiki:generated -->

## Files

- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
