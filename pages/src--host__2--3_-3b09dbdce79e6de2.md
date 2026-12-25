<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"b4b8f608b999b58a8627f8288f4ff62e6fe893a1c6f9773aa6337ae3c02c8622","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts","src/host/runtimes.ts","src/host/toml-owned.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase plans and applies host installs and uninstalls, validates host plugin manifests and ownership receipts, tracks host presence markers, and provides the host runtime table.

## Interface

- `src/host/install.ts` exports `planHostOperation`, `applyHostOperation`, `runHostOperation`, `readHostFile`, `defaultHostReader`, and types `HostOperation`, `HostFsReader`, `HostEngineContext`, `HostOperationRequest`, `HostPlan`, `ChangeSummary`, `HostOperationOutcome`, `ApplyOptions`. Within these sources `runHostOperation` calls `planHostOperation` then `applyHostOperation`.
- `src/host/recipe.ts` exports the pure planner `planRecipe`, plus `recipeTargetPaths`, `receiptDirPaths`, `ownedPart`, `isSshForcedPath`, `HostRefusal`, path and hash helpers (`isSafeRelPath`, `isSafeKeySegment`, `requireRelPath`, `sha256Text`, `canonicalJson`), change constructors, and types `PlanState`, `PlannedChange`, `RecipePlan`, `BundleFile`, `HostOperationKind`. `src/host/install.ts` calls `planRecipe`, `recipeTargetPaths`, `receiptDirPaths`, and `ownedPart`.
- `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `readReceipt`, `writeReceipt`, `removeReceipt`, `receiptPath`, `DEFAULT_READ_TIMEOUT_MS`, and types `Receipt`, `ReceiptEntry`, `ReceiptRead`, `SupersedeRecord`, `WriteReceiptOptions`. `src/host/install.ts` calls the read, write, remove, and serialize functions.
- `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`; `defaultManifestFor` calls `parseHostPluginManifest` on its constructed input.
- `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, `readAllPresence`, and types `PresenceCounts` and `HostPresenceReport`. `readAllPresence` calls `readPresence` per host id.
- `src/host/runtimes.ts` exports `HOST_RUNTIMES`, `HOST_ALIASES`, `checkedShadows`, `resolveHostId`, `recipePending`, `resolveHomeSpecs`, and `resolveHomes`.
- `src/host/toml-owned.ts` exports `planTomlTableInstall`, `planTomlTableUninstall`, and `ownedTomlTablePart`, called from `src/host/recipe.ts`.
- `src/host/refusal-hint.ts` exports `createRefusalHint` and type `RefusalHint` with `observe` and `observeReport` methods.

## Contracts

- `src/host/recipe.ts` planning does no file-system access in the code shown; it consumes `PlanState.files`, `dirs`, `listings`, `receipt`, and `bundle`, and returns `changes` and `entries`. A missing entry in `files` for a queried path raises `SCHEMA_INVALID` via `currentOf`.
- `HostRefusal` maps each reason to a fixed `ErrorCode` and fixed message text; only `symlink` carries an optional `fix` suffix in the shown constructor.
- `src/host/install.ts` reads through `HostFsReader` bounded by `withTimeout` with `TOOL_TIMEOUT`. `readHostFile` lstat-walks each directory segment, refuses symbolic links and non-directories, refuses a non-file target as `foreign-content`, and caps reads at `MAX_FILE_BYTES`, or 16 MiB for paths ending `.json`. `defaultHostReader.readFile` opens with `O_NOFOLLOW`, refuses `ELOOP` as `symlink`, refuses size over the cap as `too-large`, and refuses growth after stat as `concurrent-change`.
- `applyHostOperation` writes nothing on dry run, only logging `host.<​op>.plan`. An all-`noop` plan calls `settleWithoutChange` and logs a plan event, with no admission or result audit call in that path. Otherwise it records an admission audit line before `writeChanges`, and a result line after; a failed admission throws before `writeChanges` runs.
- Installs write a `pending` receipt before changes and an `installed` receipt after, both via `writeReceipt` with `expectedPriorSha256`. Uninstall calls `removeReceipt` with the prior hash. `writeReceipt` and `removeReceipt` in `src/host/receipt.ts` compare the expected hash, and `writeReceipt` maps `LOCK_CONFLICT` to `WRITE_NOT_ATOMIC`.
- `parseReceipt` and `parseHostPluginManifest` reject unknown keys and out-of-range values with `SCHEMA_INVALID` and a fixed message; neither echoes input text in the thrown error shown.
- `src/host/presence.ts` examines at most 64 names matching its pid file pattern, treats records over 4096 bytes, wrong key sets, type mismatches, unknown codes, or pid/filename mismatch as `unreadable`, and returns counts rather than throwing for content in `classify`. Symlinked or non-directory `hosts` or per-host paths raise `PATH_ESCAPE` in `readPresence`, `writePresence`, and `removePresence`.

## Connections

- `src/host/install.ts` depends on `../core/errors.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `../observe/logger.js`, `../audit/log.js`, `./host-audit.js`, `./recipe.js`, `./receipt.js`, and `./types.js`.
- `src/host/recipe.ts` depends on `../core/errors.js`, `./receipt.js`, `./toml-owned.js`, `./yaml-owned.js`, and `./types.js`.
- `src/host/receipt.ts` depends on `../core/errors.js`, `../contract/validate.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `./recipe.js`, and `./types.js`.
- `src/host/manifest.ts` depends on `../contract/validate.js`, `./capabilities.js`, `./runtimes.js`, and `./types.js`. `src/host/runtimes.ts` depends on `../contract/validate.js`, `./recipe.js`, and `./types.js`.
- `src/host/presence.ts` depends on `../core/errors.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `../session/paths.js`, `./receipt.js`, and `./types.js`.
- `src/host/refusal-hint.ts` depends on `../tools/dispatch.js`, `./boot-report.js`, and `./types.js`.

## Review notes

- Check any change to refusal reasons keeps `REFUSAL_CODE` and `HOST_REFUSAL_TEXT` in `src/host/recipe.ts` aligned, and that new reasons are handled by callers that read `HostRefusal.refusal`.
- Check size caps, timeout wrapping, and the `O_NOFOLLOW` read path stay consistent between `src/host/install.ts`, `src/host/receipt.ts`, and `src/host/presence.ts`.
- Check receipt entry fields stay in sync across `src/host/receipt.ts` serialization and strict parsing, `src/host/recipe.ts` entry construction, and the supersede handling in `src/host/install.ts`.
- Check that changes to `recipeTargetPaths` still supply every path `planRecipe` queries, since `currentOf` fails on absent map keys.
- Check manifest ceiling, capability, and boot bound changes against both `parseHostPluginManifest` validation and the values `defaultManifestFor` constructs.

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
