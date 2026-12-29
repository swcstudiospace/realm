<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"b100d4795f731414a59c048d4b403c2408e6d7a3d9d5c48498796f50f51d0c2f","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts","src/host/runtimes.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This codebase section plans and applies host installs and uninstalls, validates host manifests and receipts, tracks host presence markers, and defines the per-host runtime table.

## Interface

- `src/host/install.ts` exports `planHostOperation`, `readHostFile`, `applyHostOperation`, and `runHostOperation` (which runs plan then apply), plus `defaultHostReader` and the types `HostFsReader`, `HostEngineContext`, `HostOperationRequest`, `HostPlan`, `HostOperationOutcome`, and `ChangeSummary`.
- `src/host/recipe.ts` exports the pure planner `planRecipe`, `recipeTargetPaths`, `receiptDirPaths`, `ownedPart`, `isSshForcedPath`, `mergeDirs`, `sha256Text`, path validators, `HostRefusal`, and `MAX_FILE_BYTES`; `install.ts` is its shown caller.
- `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `receiptPath`, `readReceipt`, `writeReceipt`, `removeReceipt`, and `Receipt`/`ReceiptEntry`/`ReceiptRead`; `install.ts` reads and writes receipts through these.
- `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`, the latter building a manifest and re-parsing it before returning.
- `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, and `readAllPresence` with `PresenceCounts`/`HostPresenceReport`.
- `src/host/runtimes.ts` exports `HOST_RUNTIMES`, `HOST_ALIASES`, `resolveHostId`, `recipePending`, `resolveHomeSpecs`, `resolveHomes`, and `checkedShadows`; `manifest.ts` reads `HOST_RUNTIMES` for integration and launch shape.
- `src/host/refusal-hint.ts` exports `createRefusalHint`, returning `observe` and `observeReport` callbacks that share one write-once flag.

## Contracts

- Planning writes nothing in `install.ts`: `planHostOperation` resolves the home with `realpath`, walks targets with `lstat`, rejects a symlink at any directory segment or at the final file, rejects non-regular files, and bounds each async read with `withTimeout` (`TOOL_TIMEOUT`). File reads use `O_NOFOLLOW`; sizes above `MAX_FILE_BYTES` (1 MiB), or 16 MiB for `.json` targets, are refused, and a file that grows past its stat size is a concurrent-change refusal.
- `applyHostOperation` returns `planned` with no writes on a dry run, settles bookkeeping with no audit line when every change is a `noop`, and otherwise writes an admission audit line before any change; a failed admission means no host write follows. Writes are synchronous through `atomicWriteFile` with the planned prior hash; receipt transitions go `pending` then `installed`, and an uninstall removes the receipt only at its read hash.
- `recipe.ts` is pure: it consumes a `PlanState` map and never touches the file system. Across all six recipe kinds it changes only what a receipt entry owns; differing unowned content is `foreign-content`, owned content whose hash no longer matches is `drifted`, and both map to `POLICY_DENIED` via `HostRefusal`, whose messages are fixed strings per reason.
- `receipt.ts` and `manifest.ts` are strict hand-written validators: unknown keys, wrong types, oversized inputs, and out-of-range values all reject with `SCHEMA_INVALID` and a single fixed message. Receipts cap entries at 300, require absolute `configHome`, and allow `priorEntries` only in `pending` state.
- `presence.ts` examines at most 64 marker names, rejects records over 4096 bytes, requires the record `pid` to equal the filename pid, and counts anything else `unreadable` rather than throwing for content; `readAllPresence` reports a per-host `RealmError` code and still returns other hosts.

## Connections

- `src/host/install.ts` depends on `../core/errors.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `../audit/log.js`, and `./host-audit.js`, `./recipe.js`, `./receipt.js`, `./types.js`.
- `src/host/recipe.ts` depends on `../core/errors.js`, `./receipt.js`, `./toml-owned.js`, `./yaml-owned.js`, and `./types.js`.
- `src/host/receipt.ts`, `src/host/presence.ts`, and `src/host/manifest.ts` depend on `../contract/validate.js`, `../core/errors.js`, `../fs/atomic-write.js`, and host-local modules (`./recipe.js`, `./capabilities.js`, `./runtimes.js`); `presence.ts` also uses `../session/paths.js`.
- `src/host/runtimes.ts` is data and pure functions over `node:path`, `./recipe.js`, and `./types.js`; `refusal-hint.ts` depends only on `../tools/dispatch.js`, `./boot-report.js`, and `./types.js`.

## Review notes

- Check any change to audit ordering in `applyHostOperation`: admission precedes writes, the result line follows, and the result-audit failure path throws `AUDIT_WRITE_FAILED` without rolling back landed changes.
- Check supersede and resume logic (`ownedOnDisk`, legacy `.ssh` home handling in `planHostOperation`, `isSshForcedPath`) against receipts holding both recorded and `priorEntries`.
- Check that new keys or fields are added consistently to the strict allowlists and serializers in `receipt.ts` and `manifest.ts`, and that caps (`MAX_ENTRIES`, byte limits, pattern bounds) are updated in both parse and write paths.
- Check `runtimes.ts` entries for `HOST_IDS` completeness, since `HOST_RUNTIMES` is typed as a full `Record<​HostId, …>`, and confirm frozen recipes and validated `shadows` are preserved.

<!-- openwiki:generated -->

## Files

- `src/host/install.ts`
- `src/host/manifest.ts`
- `src/host/presence.ts`
- `src/host/receipt.ts`
- `src/host/recipe.ts`
- `src/host/refusal-hint.ts`
- `src/host/runtimes.ts`
