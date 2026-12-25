<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"6ce561b094e2f20cc0ede20cb26f61654bd73d052b3ddb902af3ac85e88b8528","sourceSha":"b845c37beed783e9de8020f24a32017270168346","sources":["src/host/toml-table.ts","src/host/types.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the host layer defines host contracts and the conservative scanners and planners that locate, install, and remove one owned TOML table or YAML entry without claiming to parse the whole file.

## Interface

`src/host/types.ts` exports types only, plus the frozen 23-element `HOST_IDS` and `HostId`. It defines `HostEnv`, `HostHomeSpec`, the `InstallRecipe` union (`json-merge`, `text-block`, `toml-table`, `yaml-map`, `bundle-copy`, `ssh-forced-command`), `HostRuntimeEntry`, `HostPluginManifest`, `HostAdapter`, `HostBootHook`, `HostBootDeps`, `HostBootEvent`, boot, status, detection, operation, and capability types, and re-exports `Policy`.

`src/host/toml-table.ts` exports `tomlTableState(outside, path)`, returning `"free" | "taken" | "unreadable"`, and `locateTomlTable(content, path)`, returning an unexported `TomlTableLocation`: `absent`, `present` with `start`/`end`/`text`, `foreign`, or `unreadable`.

`src/host/yaml-scan.ts` exports `scanYamlMap(content, path)`, returning `YamlScan`, and the `YamlParent`, `YamlEntryLocation`, and `YamlEntryValue` types.

`src/host/yaml-owned.ts` exports `planYamlMapInstall(recipe, state)`, `planYamlMapUninstall(recipe, state)`, both returning `RecipePlan`, and `ownedYamlMapPart(recipe, content)`, returning `{ parsed, sha256 }`. Within the shown sources, `yaml-owned.ts` calls `scanYamlMap`; no external callers are shown.

## Contracts

`src/host/toml-table.ts` returns `unreadable` over 1 MiB or for a `[`-starting line that fails its header pattern or has mismatched bracket-run lengths. It returns `taken` when a header path has `path` as a prefix, or an assignment's context-joined full path equals, extends, is a prefix of, or — with no context — shares the first segment with `path`. `locateTomlTable` accepts only the exact line `[${path.join(".")}]`; if absent it maps `free`→`absent`, `taken`→`foreign`, `unreadable`→`unreadable`. If present, the table ends before the next `[`-starting line, excluding trailing blank and comment lines, and the concatenated text outside that span must scan `free`, otherwise the result is `foreign` or `unreadable`.

`src/host/yaml-scan.ts` returns `unreadable` over 1 MiB, on forbidden characters, mixed or lone-CR line endings, and for the line classifications its code rejects, including tab indentation, document markers or directives, unclosed quotes, and unclassifiable column-0 or child lines. It returns `foreign` for duplicate parents or children, a parent that is not an empty block or `{}`, or a parent sequence. `readEntry` yields `value: null` for unsupported forms, including duplicate entry keys and non-scalar values.

`src/host/yaml-owned.ts` validates the recipe through `ownedEntry`, throwing `SchemaInvalidError` when the path is not two acceptable key segments or the value keys or plain strings violate its checks. Install throws `HostRefusal("unparseable")` for `unreadable` scans and `HostRefusal("foreign-content")` for `foreign` scans, an unowned equal-value mismatch, or an existing value not owned by the prior receipt entry. Uninstall returns an empty plan with no receipt entry, throws `HostRefusal("drifted")` for path/hash mismatches or a changed entry, and removes lines only when the parsed value hashes to the receipt's `ownedSha256`. `ownedYamlMapPart` hashes a `foreign` or null-valued entry to a fixed sentinel text, so it cannot match a real receipt hash.

## Connections

`src/host/types.ts` imports from `src/contract/validate.js`, `src/daemon/client.js`, `src/core/errors.js`, `src/core/states.js`, and `src/session/paths.js`. `src/host/yaml-owned.ts` imports `SchemaInvalidError`, `ReceiptEntry`, helpers and `PlanState`/`RecipePlan` from `src/host/recipe.js`, and `scanYamlMap` from `src/host/yaml-scan.ts`. `src/host/yaml-scan.ts` depends only on `InstallRecipe` from `src/host/types.ts` for `YamlEntryValue`. `src/host/toml-table.ts` has no imports in the shown source.

## Review notes

Check segment equality and prefix direction in `startsWith` uses, the exact-header requirement and outside-span check in `locateTomlTable`, and carriage-return and offset handling when line splitting changes. In `src/host/yaml-scan.ts`, review every new `unreadable` versus `foreign` classification and any `readEntry` acceptance widening, since `yaml-owned.ts` turns those states into refusals, replacements, or removals. In `src/host/yaml-owned.ts`, check receipt-ownership checks before replace and remove, `removed` candidate selection against `beforeSha256`, and preservation of file line ending, `createdFile`, `createdDirs`, `createdParents`, and `separatorAdded`. In `src/host/types.ts`, check that additions to `HOST_IDS` or `InstallRecipe` still type-check at their shown use sites in `yaml-scan.ts` and `yaml-owned.ts`.

<!-- openwiki:generated -->

## Files

- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
