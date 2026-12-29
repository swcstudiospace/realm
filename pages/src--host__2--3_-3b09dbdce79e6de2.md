<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"5fe6b9a1c8fd86131f3122e049f5ecd02fbc19502caae62f2a6e989347469ddf","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts","src/host/runtimes.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/host` plans and applies host installs and uninstalls, validates plugin manifests and ownership receipts, tracks live host sessions, and defines the per-host runtime table.

## Interface

`src/host/install.ts` exports `planHostOperation`, `applyHostOperation`, and `runHostOperation` (plan then apply), plus `readHostFile`, `defaultHostReader`, and the types `HostOperationRequest`, `HostPlan`, `HostOperationOutcome`, `ChangeSummary`, `HostEngineContext`, `HostFsReader`, and `ApplyOptions`. `src/host/recipe.ts` exports the pure planner `planRecipe`, `ownedPart`, `recipeTargetPaths`, `receiptDirPaths`, `HostRefusal`, `sha256Text`, `canonicalJson`, `resumeDecision`, `isSshForcedPath`, `mergeDirs`, `dirCleanup`, and path and change helpers. `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `receiptPath`, `readReceipt`, `writeReceipt`, `removeReceipt`, `DEFAULT_READ_TIMEOUT_MS`, and the `Receipt`/`ReceiptEntry`/`ReceiptRead` types. `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`, which builds a manifest and re-parses it. `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, `readAllPresence`, and `PresenceCounts`/`HostPresenceReport`. `src/host/refusal-hint.ts` exports `createRefusalHint`. `src/host/runtimes.ts` exports `HOST_RUNTIMES`, `HOST_ALIASES`, `resolveHostId`, `recipePending`, `resolveHomeSpecs`, `resolveHomes`, and `checkedShadows`. Within the shown code, `runHostOperation` calls `planHostOperation` and `applyHostOperation`; `planHostOperation` calls `planRecipe`; `defaultManifestFor` reads `HOST_RUNTIMES`; `readAllPresence` calls `readPresence` per host.

## Contracts

`planHostOperation` in `src/host/install.ts` writes nothing: it reads the prior receipt, resolves the home with `realpath`, and reads each target through an `lstat` walk that throws `HostRefusal("symlink")` on any symlinked directory or file, `foreign-content` on a non-directory or non-file, and `PATH_ESCAPE` if the joined target escapes the home. Async reads are bounded by `withTimeout` at `ctx.readTimeoutMs`; `defaultHostReader.readFile` opens with `O_NOFOLLOW`, refuses files over the limit (`too-large`), and refuses growth during read (`concurrent-change`). `readHostFile` uses 16 MiB for `.json` targets and `MAX_FILE_BYTES` (1 MiB in `src/host/recipe.ts`) otherwise, and decodes UTF-8 fatally with BOM preserved. `applyHostOperation` writes nothing on a dry run beyond one plan log event, and nothing but receipt settlement for an all-`noop` plan; otherwise it appends an admission audit line before any write (a failed admission means no writes), writes a `pending` receipt for installs, applies changes, writes the final receipt or removes it, then appends a result line. Write-phase failures are classified: `HostRefusal` passes through, `WRITE_NOT_ATOMIC`/`LOCK_CONFLICT` become `concurrent-change`, other `RealmError`s pass through, anything else becomes `WRITE_NOT_ATOMIC`. If an install fails and every change is still untouched on disk, the prior receipt is restored.

`src/host/recipe.ts` touches no file system: identical `PlanState` yields identical plans and hashes. Planners refuse `foreign-content` for unowned differing content and `drifted` when receipt-owned content changed; `resumeDecision` returns `done`, `apply`, or `conflict` by comparing current, before, and after hashes. `HostRefusal` maps each fixed reason to a catalogue `ErrorCode` with fixed message text. `src/host/receipt.ts` and `src/host/manifest.ts` parse strictly: unknown or poison keys (`__proto__`, `constructor`, `prototype` in the manifest), wrong types, out-of-range values, and oversize inputs all throw `SchemaInvalidError` with one fixed message and no echoed input. Manifests are capped at 16 capabilities and 8 launch args, capabilities must pass `isWithinCeiling`, and `extension` requires `entry` while `mcp-config` requires `launch`. Receipts are capped at 300 entries, require lowercase 64-hex hashes, and are written atomically against an expected prior hash; a mismatch is `WRITE_NOT_ATOMIC`. `src/host/presence.ts` examines at most 64 marker names, treats files over 4096 bytes, symlinks, directories, wrong key sets, and pid/filename mismatches as `unreadable`, and never throws for marker content. `src/host/refusal-hint.ts` writes at most one stderr line per process across both `observe` and `observeReport`. `HOST_RUNTIMES` in `src/host/runtimes.ts` is a frozen `Record` over all host ids with deep-frozen recipes; `resolveHomeSpecs` refuses an empty or relative env override/base value and a non-absolute `env.home`.

## Connections

`src/host/install.ts` depends on `recipe.ts` for planning, `receipt.ts` and `host-audit.ts` for persistence and audit, `../fs/atomic-write.js` and `../fs/canonicalize.js` for writes and `lstat` helpers, `../core/timeout.js`, `../core/errors.js`, and `../observe/logger.js`. `src/host/recipe.ts` depends on `receipt.ts` types, `toml-owned.js`, `yaml-owned.js`, and `types.ts`. `src/host/receipt.ts` depends on `recipe.ts` path validators and `../contract/validate.js`. `src/host/manifest.ts` depends on `capabilities.ts`, `runtimes.ts`, and `types.ts`. `src/host/presence.ts` depends on `receipt.ts` for the default timeout, `../session/paths.js`, and `../fs/atomic-write.js`. `src/host/refusal-hint.ts` depends on `../tools/dispatch.js` and `boot-report.ts`. `src/host/runtimes.ts` depends on `recipe.ts` for `isSafeRelPath` and on `types.ts`.

## Review notes

Check that any new recipe kind is handled in `planRecipe`, `ownedPart`, `recipeTargetPaths`, and receipt entry validation in `src/host/receipt.ts`, for both install and uninstall. Check that new receipt or manifest fields are added to the strict key lists, serialised deterministically, and bounded. Check that path changes preserve the symlink, `PATH_ESCAPE`, and expected-prior-hash checks in `src/host/install.ts`, `src/host/receipt.ts`, and `src/host/presence.ts`. Check audit ordering in `applyHostOperation`: admission before writes, result after, and no rollback claim on a failed result append. Check that additions to `HOST_RUNTIMES` keep the `Record<​HostId, …>` complete, keep recipes frozen, and keep `checkedShadows` limits.

<!-- openwiki:generated -->

## Files

- `src/host/install.ts`
- `src/host/manifest.ts`
- `src/host/presence.ts`
- `src/host/receipt.ts`
- `src/host/recipe.ts`
- `src/host/refusal-hint.ts`
- `src/host/runtimes.ts`
