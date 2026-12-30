<!-- openwiki:v1 {"module":"src/host (3/3)","sourcesHash":"65df8310cfbfea8107b47e7df44cc5f3714b0804217f91c9c10feaead3f7376a","sourceSha":"8cac11f56b4b69ff1d3d11f561d71f103fa944f3","sources":["src/host/runtimes.ts","src/host/toml-owned.ts","src/host/toml-table.ts","src/host/types.ts","src/host/unknown-outcome.ts","src/host/yaml-owned.ts","src/host/yaml-scan.ts"]} -->
# src/host (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` defines the host catalogue and shared host contracts, plus receipt-gated planners and conservative scanners for TOML and YAML owned entries and daemon-call outcome classification.

## Interface

- `src/host/types.ts` exports `HOST_IDS` (24 frozen ids), `HostId`, `HostTier`, `IntegrationKind`, `HostEnv`, `HostHomeSpec`, `InstallRecipe`, `HostShadow`, `HostRuntimeEntry`, manifest/capability types, `HostAdapter`, `HostBootHook`, `HostBootDeps`, `HostOperationOptions`, `HostOperationResult`, detection/status types, and re-exports `Policy`. No external call sites are shown in the given source.
- `src/host/runtimes.ts` exports `HOST_RUNTIMES` as a frozen `Record<​HostId, HostRuntimeEntry>`, `HOST_ALIASES`, `resolveHostId`, `recipePending`, `resolveHomeSpecs`, `resolveHomes`, and `checkedShadows`. Internal `entry()` builds each row, `buildAliases()` derives aliases from rows, and `resolveHomes()` filters `resolveHomeSpecs()`.
- `src/host/toml-owned.ts` exports `planTomlTableInstall`, `planTomlTableUninstall`, and `ownedTomlTablePart`; they call `locateTomlTable` from `src/host/toml-table.ts` and helpers from `src/host/recipe.ts`.
- `src/host/toml-table.ts` exports `tomlTableState` (`free`/`taken`/`unreadable`) and `locateTomlTable` (`absent`/`present`/`foreign`/`unreadable`, with `start`/`end`/`text` when present).
- `src/host/yaml-owned.ts` exports `planYamlMapInstall`, `planYamlMapUninstall`, and `ownedYamlMapPart`; they call `scanYamlMap` from `src/host/yaml-scan.ts`.
- `src/host/yaml-scan.ts` exports `scanYamlMap`, `YamlScan`, `YamlParent`, `YamlEntryLocation`, and `YamlEntryValue`.
- `src/host/unknown-outcome.ts` exports `isCallLinkLost` and `isUnknownOutcome`.

## Contracts

- `entry()` in `src/host/runtimes.ts` throws `SchemaInvalidError` when `envBase` is combined with `envOverride`, has an empty name, or has a `sub` containing `/` or failing `isSafeRelPath`. It derives `integration` as `extension` only for `omp`, otherwise `mcp-config`; defaults `homeVerified` to `true`, `envOverride` to `null`, and `recipe` to `null`. Rows, homes, aliases, binaries, conflicts, and `envBase` are frozen; a recipe is `structuredClone`d then deep-frozen.
- `checkedShadows` throws `SchemaInvalidError` for more than 4 shadows or any shadow whose `rel` fails `isSafeRelPath` or whose `base` is not `home` or `config`; returned shadows are frozen copies.
- `resolveHostId` is an exact `Object.hasOwn` match on `HOST_RUNTIMES`, then `HOST_ALIASES`; anything else returns `undefined`. `recipePending` is exactly `recipe === null`.
- `resolveHomeSpecs` throws `SchemaInvalidError` when `env.home` is not absolute, or when a set `envOverride`/`envBase` value is empty or not absolute. An override replaces `config` and `mcp` homes only; an `envBase` value replaces only `config` homes with `join(value, sub)`; unset variables leave `join(env.home, rel)`. `resolveHomes` drops `mcp` specs and deduplicates paths, first occurrence winning.
- `src/host/toml-owned.ts` validates a `toml-table` recipe as 1–6 table segments, at most 200 text lines, an exact `[table.path]` header, and no blank, carriage-return, comment, or bracket-starting key lines; violations throw `SCHEMA_INVALID`. Install throws `HostRefusal("unparseable")` for unreadable scans and `HostRefusal("foreign-content")` for foreign definitions or a present table whose text hash does not match the prior receipt. A receipt-owned different text is replaced; equal text is a no-op returning the prior entry. Uninstall returns an empty plan with no receipt entry, throws `HostRefusal("drifted")` on path/hash mismatch or changed table, and deletes the file only when a created file becomes empty.
- `src/host/yaml-owned.ts` validates a `yaml-map` recipe as exactly two path segments and a flat value of plain strings or arrays of plain strings, bounded by the constants in that file; violations throw `SchemaInvalidError`. Install throws `HostRefusal("unparseable")` or `HostRefusal("foreign-content")` from scan state, claims an equal entry only when the prior receipt hash matches, and replaces only a receipt-owned value. Uninstall throws `HostRefusal("drifted")` when the parsed value hash differs from the receipt.
- `src/host/toml-table.ts` and `src/host/yaml-scan.ts` return `unreadable` for input over 1 MiB; the YAML scanner also rejects listed forbidden characters, mixed line endings, lone carriage returns, tab indentation, and other constructs enumerated in its classification code.
- `isUnknownOutcome` in `src/host/unknown-outcome.ts` requires a `SentRequestError`, a non-null object call, and a mutating shape: any `git` call except ops `status`, `diff`, `log`, `branch_list`, or presence of `exec`, `run_code`, `write`, `edit`, `rollback`, `heal`, `checkpoint_create`, or `checkpoint_restore`. `isCallLinkLost` requires `isLinkLostCode(code)` and, for `TOOL_TIMEOUT`, a `SentRequestError`.

## Connections

- `src/host/runtimes.ts` depends on `node:path`, `SchemaInvalidError` from `src/contract/validate.ts`, `isSafeRelPath` from `src/host/recipe.ts`, and types plus `HOST_IDS` from `src/host/types.ts`.
- `src/host/types.ts` imports types from `src/contract/validate.ts`, `src/daemon/client.ts`, `src/core/errors.ts`, `src/core/states.ts`, and `src/session/paths.ts`.
- `src/host/toml-owned.ts` depends on `src/core/errors.ts`, `src/host/receipt.ts` types, `src/host/recipe.ts`, and `src/host/toml-table.ts`. `src/host/yaml-owned.ts` depends on `src/contract/validate.ts`, `src/host/receipt.ts` types, `src/host/recipe.ts`, and `src/host/yaml-scan.ts`.
- `src/host/unknown-outcome.ts` depends on `SentRequestError` from `src/daemon/channel.ts` and `isLinkLostCode` from `src/host/boot.ts`.

## Review notes

- When adding or editing a host, check `HOST_IDS` and `HOST_RUNTIMES` together, flag/alias uniqueness in effect (aliases are written into one table in `HOST_IDS` order), `envOverride` versus `envBase` exclusivity, home roles, and whether `recipe: null` is intended.
- For TOML/YAML recipe changes, check the recipe text or value against what the planner validates and hashes, the receipt-hash gate before replace/remove, separator/created-file/created-dirs flags carried into entries, and line-ending handling (`detectEol` for TOML, scan `eol` for YAML).
- For scanner changes, check the 1 MiB bound, exact-header or key matching, duplicate/foreign detection outside the located entry, and that `present` spans exclude trailing blank/comment lines as coded.
- For `src/host/unknown-outcome.ts`, check key-presence semantics (`in` checks), the `git` branch taking precedence over tool-name checks, and the read-only git op list before changing mutation classification.

<!-- openwiki:generated -->

## Files

- `src/host/runtimes.ts`
- `src/host/toml-owned.ts`
- `src/host/toml-table.ts`
- `src/host/types.ts`
- `src/host/unknown-outcome.ts`
- `src/host/yaml-owned.ts`
- `src/host/yaml-scan.ts`
