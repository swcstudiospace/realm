<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"c805bad4562b79befc0b9557fcf958a3a018db126dbbd3e9171cc0087e05d081","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts","src/host/runtimes.ts","src/host/toml-owned.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` plans and applies host installs and uninstalls, and owns the manifests, receipts, presence markers, and runtime table used to decide what Realm may write.

## Interface

- `src/host/install.ts` exports `planHostOperation`, `applyHostOperation`, and `runHostOperation` for `HostOperationRequest`/`HostPlan`/`HostOperationOutcome`, plus `readHostFile`, `defaultHostReader`, and the `HostFsReader`, `HostEngineContext`, `ChangeSummary`, and `HostFileInfo` types. `runHostOperation` calls the planner then the applier; `planHostOperation` calls `planRecipe`, `recipeTargetPaths`, and `receiptDirPaths` from `src/host/recipe.ts`.
- `src/host/recipe.ts` exports the pure planner `planRecipe`, `ownedPart`, `recipeTargetPaths`, `receiptDirPaths`, `dirCleanup`, path and entry helpers (`isSafeRelPath`, `isSafeKeySegment`, `requireRelPath`, `missingDirsFor`, `canonicalJson`, `sha256Text`, `priorEntry`, `noopChange`, `writeChange`, `removeFileChange`, `entryFlags`, `makeEntry`, `currentOf`, `resumeDecision`, `detectEol`, `isSshForcedPath`), `HostRefusal`, and the `PlanState`, `PlannedChange`, `RecipePlan`, and `BundleFile` types.
- `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `receiptPath`, `readReceipt`, `writeReceipt`, `removeReceipt`, and the `Receipt`, `ReceiptEntry`, `ReceiptRead`, `SupersedeRecord`, and `SettingsSupersede` types; `src/host/install.ts` and `src/host/presence.ts` import from it.
- `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`. `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, `readAllPresence`, `PresenceCounts`, and `HostPresenceReport`. `src/host/refusal-hint.ts` exports `createRefusalHint` and `RefusalHint`.
- `src/host/runtimes.ts` exports `HOST_RUNTIMES`, `HOST_ALIASES`, `checkedShadows`, `resolveHostId`, `recipePending`, `resolveHomeSpecs`, and `resolveHomes`. `src/host/toml-owned.ts` exports `planTomlTableInstall`, `planTomlTableUninstall`, and `ownedTomlTablePart`, called by `src/host/recipe.ts`.

## Contracts

- Planning in `src/host/install.ts` reads the prior receipt first, returns an empty plan for uninstall with no receipt, throws `HostRefusal("recipe-pending")` when a needed recipe is null, and throws `drifted` when the receipt kind differs from the recipe kind. It resolves the home with `realpath`, walks path components with `lstat`, throws `symlink` for any symlinked component or leaf, throws `foreign-content` for a non-directory component or non-file leaf, and throws `PATH_ESCAPE` when a target does not start with the home prefix. `defaultHostReader.readFile` opens with `O_NOFOLLOW`, requires a regular file, and throws `unparseable` above `maxBytes`; UTF-8 decoding is fatal and throws `unparseable` on failure.
- Applying in `src/host/install.ts`: a dry run logs one `host.<​op>.plan` event and returns `planned` with no writes. An all-`noop` plan calls `settleWithoutChange` and returns `noop`; that path deletes a stale uninstall receipt or promotes a pending or home-changed install receipt, and records no audit line. A changing plan records an admission audit line before any write, writes a `pending` receipt for installs, applies each non-`noop` change, then writes the `installed` receipt or removes the receipt, then records the result line. A failed admission throws before `writeChanges` runs; a failed result append after a successful write throws `AUDIT_WRITE_FAILED` without rollback. `classify` maps `WRITE_NOT_ATOMIC` and `LOCK_CONFLICT` from the write phase to `HostRefusal("concurrent-change")`.
- `src/host/recipe.ts` is pure: it reads only `PlanState` and returns `RecipePlan`. Paths must satisfy `isSafeRelPath`; key segments reject `__proto__`, `constructor`, and `prototype`. Unowned differing content throws `foreign-content`; receipt-owned content whose hash no longer matches throws `drifted`; malformed JSON, lossy numbers, broken marker blocks, and duplicate bundle targets throw `unparseable` or `SCHEMA_INVALID`. `resumeDecision` returns `done`, `apply`, or `conflict` by comparing current, before, and after hashes.
- `src/host/receipt.ts` rejects unknown keys, non-absolute `configHome`, bad hashes, more than 300 entries, and entry paths failing `isSafeRelPath`, all as `SCHEMA_INVALID` with one fixed message. `serializeReceipt` emits fixed key order with two-space indent and a trailing newline. `writeReceipt` requires the hosts directory to be a real directory, maps `LOCK_CONFLICT` to `WRITE_NOT_ATOMIC`, and returns the hash of the written text; `removeReceipt` throws `WRITE_NOT_ATOMIC` when the on-disk hash differs from the caller's.
- `src/host/manifest.ts` rejects unknown or poison keys, capabilities outside `HOST_CAPABILITIES` or the integration ceiling, duplicate capability/scope pairs, bad versions, and mismatched `launch`/`entry` shapes, all as `SCHEMA_INVALID` with one fixed message. `src/host/presence.ts` counts at most 64 marker names, treats files over 4096 bytes, wrong key sets, pid/filename mismatches, and unknown codes as `unreadable`, and throws `PATH_ESCAPE` for a symlinked hosts or per-host directory. `src/host/refusal-hint.ts` writes at most one line per process across both `observe` and `observeReport`.

## Connections

- `src/host/install.ts` depends on `src/core/errors.js`, `src/core/timeout.js`, `src/fs/atomic-write.js`, `src/fs/canonicalize.js`, `src/observe/logger.js`, `src/audit/log.js`, and `src/host/host-audit.js`, plus `src/host/recipe.ts`, `src/host/receipt.ts`, and `src/host/types.js`.
- `src/host/recipe.ts` depends on `src/host/toml-owned.js`, `src/host/yaml-owned.js`, `src/host/receipt.ts`, and `src/host/types.ts`; `src/host/toml-owned.ts` in turn imports `locateTomlTable` from `src/host/toml-table.ts`, whose source was not given.
- `src/host/manifest.ts` depends on `src/contract/validate.js`, `src/host/capabilities.ts`, `src/host/runtimes.ts`, and `src/host/types.ts`. `src/host/runtimes.ts` depends on `src/contract/validate.js`, `src/host/recipe.ts`, and `src/host/types.ts`, and deep-freezes cloned recipes in `HOST_RUNTIMES`. `src/host/presence.ts` depends on `src/core/errors.js`, `src/core/timeout.js`, `src/fs/atomic-write.js`, `src/fs/canonicalize.js`, `src/session/paths.js`, and `DEFAULT_READ_TIMEOUT_MS` from `src/host/receipt.ts`.

## Review notes

- Check that any new read in `src/host/install.ts` goes through `HostFsReader` and `bounded`, and that new write paths keep the `home` prefix check, `realParentOrRefuse` symlink handling, and expected-hash arguments to `atomicWriteFile` and receipt writes.
- Check that planner changes in `src/host/recipe.ts` and `src/host/toml-owned.ts` handle install, uninstall, absent file, already-applied, and third-party-changed cases, and that new receipt fields are added to both `parseReceipt` strict key lists and `serializeReceipt` ordering in `src/host/receipt.ts`.
- Check legacy and supersede paths: `isSshForcedPath` aliasing, the legacy-home supersede in `planHostOperation`, and the settings supersede in `settingsSupersedeFor`, each of which can silently reclassify a `drifted` refusal.
- Check bounds and ceilings when limits change: `MAX_FILE_BYTES`, `MAX_BUNDLE_FILES`, manifest capability and argument caps, presence entry and record caps, and `isWithinCeiling` integration checks.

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
