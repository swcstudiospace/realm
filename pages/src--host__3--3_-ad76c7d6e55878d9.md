<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"41b40739bedb22658a5fe71ecc3a7e874cbad8bcf5985d9fed9f09d05e49170f","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/host/toml-table.ts","src/host/types.ts","src/host/unknown-outcome.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` defines host-adapter contracts and provides conservative line scanners and planners for locating, installing, and removing single owned TOML and YAML entries in host config files, plus classification of unknown-outcome daemon calls.

## Interface

- `src/host/types.ts` exports only types and the frozen `HOST_IDS` list of 24 host identifiers, from which `HostId` is derived. Key exports are `HostTier`, `IntegrationKind`, `HostEnv`, `HostHomeSpec`, `InstallRecipe` (a six-variant union: `json-merge`, `text-block`, `toml-table`, `yaml-map`, `bundle-copy`, `ssh-forced-command`), `HostRuntimeEntry`, `HostCapability`, `HostPluginManifest`, `BootBounds`, `HostDetection`, `HostOperationOptions`, `HostOperationResult`, `HostLinkStatus`, `HostBootEvent`, `HostBootDeps`, `HostBootHook`, `HostAdapter`, and a re-exported `Policy` type.
- `src/host/toml-table.ts` exports `tomlTableState(outside, path)` returning `"free" | "taken" | "unreadable"` and `locateTomlTable(content, path)` returning an absent, present (with `start`, `end`, `text`), foreign, or unreadable result.
- `src/host/yaml-scan.ts` exports `scanYamlMap(content, path)` returning a `YamlScan` (unreadable, foreign, free with parent location, or present with entry location), plus `YamlEntryValue`, `YamlParent`, and `YamlEntryLocation` types.
- `src/host/yaml-owned.ts` exports `planYamlMapInstall(recipe, state)`, `planYamlMapUninstall(recipe, state)`, and `ownedYamlMapPart(recipe, content)`, all operating on the `yaml-map` variant of `InstallRecipe`.
- `src/host/unknown-outcome.ts` exports `isUnknownOutcome(call, error)` returning a boolean. Within the given source, `locateTomlTable` calls `tomlTableState`, and the `yaml-owned.ts` planners call `scanYamlMap`; external callers are not shown.

## Contracts

- `src/host/toml-table.ts` refuses inputs over 1 MiB as unreadable. A line starting with `[` that does not match its header pattern, or whose opening and closing bracket runs differ in length, is also unreadable. `tomlTableState` tracks the current table context line by line and returns taken when a header path equals or extends the target, or when an assignment's full (context-prefixed) key path equals, extends, is an ancestor of, or shares the target's first segment at top level. `locateTomlTable` only accepts the exact header line `` `[path.join(".")]` `` with no indent or comment; trailing blank and comment lines are excluded from the located range, and any definition outside that range, checked by re-running `tomlTableState` on the remaining text, makes the result foreign or unreadable rather than present.
- `src/host/yaml-scan.ts` returns unreadable for inputs over 1 MiB, forbidden characters (NUL, BOM, and certain Unicode line breaks), mixed or lone carriage returns, tab indentation, unclosed quotes, anchors, aliases, tags, merge keys, complex keys, document markers, directives, a non-column-0 first line, a column-0 line that is not a key line, or child indents over 8 spaces. Duplicate parents or children, a scalar parent, a flow-mapping parent other than `{}`, or a sequence parent produce foreign. Its entry reader accepts only `key: scalar`, `key:` followed by a block sequence of scalars, and `key: [scalar, ...]` forms, with plain, single-quoted, or double-quoted scalars (double quotes allowing only `\"` and `\\`); anything else yields a null entry value.
- `src/host/yaml-owned.ts` validates the recipe in `ownedEntry`: exactly two path segments passing `isSafeKeySegment`, its key pattern, and a typed-word exclusion, plus a bounded flat value map whose strings must be plain scalars that stay strings. Invalid recipes throw `SchemaInvalidError`. Install throws `HostRefusal` with `unparseable` for unreadable scans and `foreign-content` when the entry exists with a value not owned by the prior receipt; it replaces in place only when the existing hash matches the receipt's `ownedSha256`. Uninstall returns an empty plan with no receipt entry, throws `drifted` on path or hash mismatch, and removes lines only when the parsed value hashes to the receipt's hash, restoring `{}` parents, created headers, and added separators by trying candidate texts against the recorded `beforeSha256`. `ownedYamlMapPart` maps unreadable to `parsed: false`, and foreign or null-valued entries to a fixed sentinel hash.
- `src/host/unknown-outcome.ts` returns true only when the error is a `SentRequestError`, the call is a non-null object, and the call mutates: it contains any of `exec`, `run_code`, `write`, `edit`, `rollback`, `heal`, `checkpoint_create`, `checkpoint_restore`, or a `git` key whose `op` is absent or not in `status`, `diff`, `log`, `branch_list`.

## Connections

- `src/host/types.ts` imports types from `src/contract/validate.ts`-adjacent `../contract/validate.js` (`Policy`, `PolicyMode`), `../daemon/client.js` (`DaemonClient`), `../core/errors.js` (`ErrorCode`, `RealmError`), `../core/states.js` (`State`), and `../session/paths.js` (`EnvironmentLike`).
- `src/host/unknown-outcome.ts` imports `SentRequestError` from `../daemon/channel.js`.
- `src/host/yaml-owned.ts` imports `SchemaInvalidError` from `../contract/validate.js`, `ReceiptEntry` from `src/host/receipt.ts`, planning helpers (`canonicalJson`, `currentOf`, `dirCleanup`, `HostRefusal`, `isSafeKeySegment`, `makeEntry`, `sha256Text`, `writeChange`, and others) from `src/host/recipe.ts`, `scanYamlMap` from `src/host/yaml-scan.ts`, and `InstallRecipe` from `src/host/types.ts`.
- `src/host/yaml-scan.ts` imports only the `InstallRecipe` type from `src/host/types.ts`. `src/host/toml-table.ts` has no imports in the given source.

## Review notes

- Check any change to key, header, or assignment patterns in `src/host/toml-table.ts` against dotted, quoted, ancestor, and subtable cases, and confirm malformed-header and size-limit inputs still refuse rather than pass.
- Check offset arithmetic in `locateTomlTable` and `scanYamlMap` (line starts, ends, CRLF handling, tail blank/comment exclusion), since install and uninstall slice files by these offsets.
- Check receipt-ownership logic in `src/host/yaml-owned.ts`: hash comparisons, `createdFile`/`createdParents`/`separatorAdded` restoration, and that foreign or drifted content is refused, not overwritten.
- Check the scalar and key validation in both YAML files together; a string accepted by `plainString` when writing must be read back identically by `readScalar`.
- Check additions to `HOST_IDS` or `InstallRecipe` in `src/host/types.ts` against every dispatch site, and additions to the mutating/read-only lists in `src/host/unknown-outcome.ts` against actual tool payload shapes.

<!-- openwiki:generated -->

## Files

- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/unknown-outcome.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
