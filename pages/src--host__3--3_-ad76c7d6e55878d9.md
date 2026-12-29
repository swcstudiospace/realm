<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"347f7d3b4608f1df22f8bd29715b532cb3155e26cb36f9a23afd6204b4969188","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/host/toml-owned.ts","src/host/toml-table.ts","src/host/types.ts","src/host/unknown-outcome.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` defines the host plugin contract and plans ownership of a single TOML table or YAML map entry in a host configuration file, plus classification of failed daemon calls.

## Interface

- `src/host/types.ts` exports `HOST_IDS` (a frozen array of 24 host ids) and the `HostId`, `HostTier`, `IntegrationKind`, `HostEnv`, `HostHomeSpec`, `InstallRecipe`, `HostShadow`, `HostRuntimeEntry`, `HostCapability`, `HostCapabilityRequest`, `BootBounds`, `HostLaunch`, `HostPluginManifest`, `HostStatus`, `HostDetection`, `HostOperationOptions`, `HostOperationResult`, `HostLinkStatus`, `HostGuardVerdict`, `HostTimers`, `HostStatusSink`, `HostBootEvent`, `HostBootDeps`, `HostBootHook`, `HostBootHookFactory`, `HostAdapter`, and re-exported `Policy` types; it contains the union of `InstallRecipe` kinds including `toml-table` and `yaml-map`. No callers of these types are shown inside `src/host/types.ts` itself.
- `src/host/toml-owned.ts` exports `planTomlTableInstall`, `planTomlTableUninstall`, and `ownedTomlTablePart`; the install and status functions call `locateTomlTable` from `src/host/toml-table.ts`.
- `src/host/toml-table.ts` exports `tomlTableState` (`"free" | "taken" | "unreadable"`) and `locateTomlTable` (returning `absent`, `present` with `start`/`end`/`text`, `foreign`, or `unreadable`).
- `src/host/yaml-owned.ts` exports `planYamlMapInstall`, `planYamlMapUninstall`, and `ownedYamlMapPart`; these call `scanYamlMap` from `src/host/yaml-scan.ts`.
- `src/host/yaml-scan.ts` exports `scanYamlMap` and the `YamlEntryValue`, `YamlParent`, `YamlEntryLocation`, and `YamlScan` types.
- `src/host/unknown-outcome.ts` exports `isCallLinkLost` and `isUnknownOutcome`. Callers outside these six files are not shown in the given sources.

## Contracts

- In `src/host/toml-owned.ts`, `ownedTable` throws `SCHEMA_INVALID` when the table path has fewer than 1 or more than 6 segments failing its key pattern, the text exceeds 200 lines, the first line is not exactly `[${table.join(".")}]`, or a key line is blank, contains `\r`, or starts with `#` or `[`. `planTomlTableInstall` throws `HostRefusal("unparseable")` on an unreadable location and `HostRefusal("foreign-content")` on a foreign location or on a present table whose text hash does not match the prior receipt; it returns a no-op when the located text equals the owned text, replaces the located range when the receipt owns the prior text, and otherwise appends or creates the file. `planTomlTableUninstall` returns no changes with no receipt, throws `HostRefusal("drifted")` on path mismatch, missing `ownedSha256`, or a present hash differing from the receipt, and removes the file only when `createdFile` is set and the remainder is empty. `ownedTomlTablePart` returns `parsed: false` for `unreadable`, `sha256: null` for `absent`, the text hash for `present`, and a hash of a fixed `FOREIGN_PART` string for `foreign`.
- In `src/host/toml-table.ts`, input over 1 MiB is `unreadable`; a line starting with `[` that fails its header pattern or has mismatched bracket counts is `unreadable`; a header whose path extends the target, or an assignment whose full key path overlaps or shares the target's first segment at top level, is `taken`. `locateTomlTable` only matches the exact header line as a whole line, extends the table to the last non-blank, non-comment line before the next `[`-starting line, and re-checks the remaining text with `tomlTableState`, returning `foreign` or `unreadable` when that check is not `free`.
- In `src/host/yaml-owned.ts`, `ownedEntry` throws `SchemaInvalidError` unless the path has exactly two safe segments, the value has 1 to the file's maximum number of keys, strings pass `plainString` (length, allowed characters, no typed-word or number-like start), and arrays have at most 16 plain strings. `planYamlMapInstall` throws `HostRefusal("unparseable")` or `HostRefusal("foreign-content")` matching the scan state, returns a no-op with the prior entry only when the receipt hash matches, and throws `foreign-content` when a present value is neither the recipe's nor the receipt's. `planYamlMapUninstall` mirrors the TOML uninstall refusal and file-removal rules. `ownedYamlMapPart` hashes the canonical JSON of the parsed value, or the fixed `FOREIGN_PART` string for foreign or unaccepted entries.
- In `src/host/yaml-scan.ts`, `scanYamlMap` returns `unreadable` for input over 1 MiB, forbidden characters, mixed line endings, a lone `\r`, tab indentation, unclosed quotes, anchors, aliases, tags, merge keys, complex keys, document markers, directives, an indented first line, or unclassifiable lines; it returns `foreign` for duplicate parents or children, a scalar parent, a flow parent other than `{}`, or a sequence parent. `readEntry` returns `null` for constructs outside `key: scalar`, `key:` with a block sequence, and `key: [scalar, ...]`, including repeated keys.
- In `src/host/unknown-outcome.ts`, `isUnknownOutcome` is true only for a `SentRequestError` with a mutating call (`exec`, `run_code`, `write`, `edit`, `rollback`, `heal`, `checkpoint_create`, `checkpoint_restore`, or a `git` call whose `op` is not `status`, `diff`, `log`, or `branch_list`); `isCallLinkLost` requires `isLinkLostCode(code)` and, for `TOOL_TIMEOUT`, a `SentRequestError`.

## Connections

- `src/host/toml-owned.ts` depends on `makeRealmError` from `src/core/errors.ts` (shown as `../core/errors.js`), `ReceiptEntry` from `src/host/receipt.ts`, helpers and `PlanState`/`RecipePlan` from `src/host/recipe.ts`, `locateTomlTable` from `src/host/toml-table.ts`, and `InstallRecipe` from `src/host/types.ts`.
- `src/host/yaml-owned.ts` depends on `SchemaInvalidError` from `src/contract/validate.ts`, receipt and recipe helpers as above, and `scanYamlMap` with its types from `src/host/yaml-scan.ts`, which itself imports only `InstallRecipe` from `src/host/types.ts`.
- `src/host/types.ts` imports `Policy`/`PolicyMode`, `DaemonClient`, `ErrorCode`/`RealmError`, `State`, and `EnvironmentLike` types. `src/host/unknown-outcome.ts` imports `SentRequestError` from `src/daemon/channel.ts` and `isLinkLostCode` from `src/host/boot.ts`.

## Review notes

- Check that any change to header matching in `src/host/toml-table.ts` or key scanning in `src/host/yaml-scan.ts` keeps the `foreign` versus `unreadable` distinction, since both planners map those states to different refusals and status results.
- Check receipt handling (`priorEntry`, `entryFlags`, `ownedSha256`, `separatorAdded`, `createdFile`, `createdDirs`, `createdParents`, `beforeSha256`) in both owned files, because install, uninstall, and status all key off hash equality with the receipt rather than recipe text alone.
- Check line-ending and separator restoration in `separatorFor`, `stripLineEndings`, `insertLines`, and `removed`, and the candidate selection against `beforeSha256` on uninstall.
- Check size and line limits, quoted-key handling, and the limited scalar and sequence forms accepted by `readScalar`, `readFlowSequence`, and `readEntry` when touching the scanners.

<!-- openwiki:generated -->

## Files

- `src/host/toml-owned.ts`
- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/unknown-outcome.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
