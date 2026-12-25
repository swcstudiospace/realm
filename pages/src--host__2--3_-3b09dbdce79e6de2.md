<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"c67aad25136e8a263f833da726cf6bfc424e2684f8a22e2796f3aab553d37c1f","sourceSha":"b845c37beed783e9de8020f24a32017270168346","sources":["src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts","src/host/runtimes.ts","src/host/toml-owned.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase plans, applies, records, and reports Realm's installation into external host tools.

## Interface

- `src/host/install.ts` exports `planHostOperation`, `applyHostOperation`, `runHostOperation`, and `readHostFile`, plus `HostFsReader`, `defaultHostReader`, `HostEngineContext`, `HostOperationRequest`, `HostPlan`, `ChangeSummary`, and `HostOperationOutcome`; `runHostOperation` calls `planHostOperation` then `applyHostOperation`.
- `src/host/recipe.ts` exports the pure planner `planRecipe`, `recipeTargetPaths`, `receiptDirPaths`, `ownedPart`, `isSshForcedPath`, `HostRefusal`, path and hashing helpers including `isSafeRelPath`, `sha256Text`, and `canonicalJson`, and constants `MAX_FILE_BYTES` and `MAX_BUNDLE_FILES`; `src/host/install.ts` calls it after reading files.
- `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `receiptPath`, `readReceipt`, `writeReceipt`, `removeReceipt`, `Receipt`, `ReceiptEntry`, `ReceiptRead`, and `DEFAULT_READ_TIMEOUT_MS`.
- `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`; the latter builds its result through the former.
- `src/host/runtimes.ts` exports `HOST_RUNTIMES`, `HOST_ALIASES`, `resolveHostId`, `recipePending`, `checkedShadows`, `resolveHomeSpecs`, and `resolveHomes`.
- `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, `readAllPresence`, `PresenceCounts`, and `HostPresenceReport`.
- `src/host/refusal-hint.ts` exports `createRefusalHint` and `RefusalHint`, with `observe` and `observeReport` methods.
- `src/host/toml-owned.ts` exports `planTomlTableInstall`, `planTomlTableUninstall`, and `ownedTomlTablePart`, called from `src/host/recipe.ts`.

## Contracts

- `src/host/recipe.ts` receives file contents, directories, listings, receipt entries, and bundle files in `PlanState` and returns changes and receipt entries; it throws `HostRefusal` with reasons mapped to fixed `ErrorCode` values, `SCHEMA_INVALID` via `makeRealmError`, and refuses differing unowned content as `foreign-content` and changed owned content as `drifted`.
- `src/host/install.ts` bounds asynchronous reads with `withTimeout` and `ctx.readTimeoutMs`; `readHostFile` walks ancestors with `lstat`, throws `HostRefusal` for symlinks and non-directories or non-files, checks the target stays under the home, and rejects undecodable UTF-8 as `unparseable`; `defaultHostReader.readFile` opens with `O_NOFOLLOW`, requires a regular file, and rejects content over the supplied byte limit.
- `src/host/install.ts` `applyHostOperation` writes nothing and returns `planned` for a dry run, settles without host writes or audit for an all-`noop` plan, otherwise records an admission audit line before `writeChanges`; admission failure prevents writes, a failure after changes are applied is classified and a result line is attempted, and result-audit failure after success throws `AUDIT_WRITE_FAILED`.
- `src/host/receipt.ts` accepts only listed keys, `schemaVersion` 1, known host and recipe kinds, absolute `configHome`, bounded entries and hashes matching its patterns; `writeReceipt` and `removeReceipt` compare `expectedPriorSha256` or the supplied hash and surface lock conflicts as `WRITE_NOT_ATOMIC`.
- `src/host/manifest.ts` accepts only listed keys, rejects prototype keys, bounds capabilities, arguments, scope and entry length, requires version and command patterns, enforces capability ceilings, and requires `launch` without `entry` for `mcp-config` and `entry` without `launch` for `extension`; all failures throw `SchemaInvalidError` with one fixed message.
- `src/host/presence.ts` validates pid, timestamp, session id, attach value, and error code against file name and exact key order; `readPresence` examines at most 64 matching names and records over 4096 bytes are counted `unreadable`; `readAllPresence` returns per-host errors instead of throwing for a single host.
- `src/host/runtimes.ts` freezes table entries and recipes, rejects invalid `envBase` and shadow definitions, and `resolveHomeSpecs` rejects a non-absolute home or empty or relative override values.
- `src/host/refusal-hint.ts` writes at most one line per created hint, shared between `observe` for a refused `POLICY_DENIED` outcome and `observeReport`.

## Connections

- `src/host/install.ts` depends on `src/host/recipe.ts`, `src/host/receipt.ts`, and `src/host/host-audit.ts`, and on core errors and timeout, atomic file writes, path canonicalisation helpers, and logger and audit types.
- `src/host/recipe.ts` depends on `src/host/toml-owned.ts`, `src/host/yaml-owned.ts`, `src/host/receipt.ts` types, core errors, and Node hashing and path modules; `src/host/toml-owned.ts` depends on helpers from `src/host/recipe.ts` and `locateTomlTable` from `src/host/toml-table.ts`.
- `src/host/manifest.ts` depends on `src/host/capabilities.ts`, `src/host/runtimes.ts`, host types, and contract validation; `src/host/runtimes.ts` depends on `isSafeRelPath` from `src/host/recipe.ts` and host types.
- `src/host/presence.ts` depends on atomic writes, canonicalisation helpers, session path validation, core timeout and errors, and `DEFAULT_READ_TIMEOUT_MS` from `src/host/receipt.ts`.
- `src/host/refusal-hint.ts` depends on tool outcome types and `museSshDesignatedHint` from `src/host/boot-report.ts`.

## Review notes

- Check that any new recipe kind is handled in `planRecipe`, `recipeTargetPaths`, receipt kind lists, and `ownedPart`, and that install and uninstall stay symmetric in `src/host/recipe.ts` and its owned-format modules.
- Check that new filesystem reads in `src/host/install.ts` go through `HostFsReader` and `bounded`, and that synchronous writes in `applyChange` still verify prior hashes and path containment.
- Check that receipt, manifest, and presence parsers keep strict key sets, size and count bounds, and fixed error messages when fields are added.
- Check that changes to audit ordering in `applyHostOperation` preserve admission-before-write and that receipt state transitions between `pending` and `installed` remain hash-chained.
- Check that new hosts in `src/host/runtimes.ts` keep `HOST_RUNTIMES` exhaustive over `HostId`, with integration derived from the host id and recipes deeply frozen.

<!-- openwiki:generated -->

## Files

- `src/host/install.ts`
- `src/host/manifest.ts`
- `src/host/presence.ts`
- `src/host/receipt.ts`
- `src/host/recipe.ts`
- `src/host/refusal-hint.ts`
- `src/host/runtimes.ts`
- `src/host/toml-owned.ts`
