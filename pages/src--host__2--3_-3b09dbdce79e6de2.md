<!-- openwiki:v1 {"module":"src/host (2/3)","sourcesHash":"f4a889c6c2e0d76565741b47ddc8d89daaa683bac80b24a7cc06ea5b7c1662ec","sourceSha":"8cac11f56b4b69ff1d3d11f561d71f103fa944f3","sources":["src/host/host-lease.ts","src/host/install.ts","src/host/manifest.ts","src/host/presence.ts","src/host/receipt.ts","src/host/recipe.ts","src/host/refusal-hint.ts"]} -->
# src/host (2/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase integrates Realm with host processes by managing session leases, host installation and uninstallation, plugin manifests, presence markers, ownership receipts, and install planning.

## Interface

- `src/host/host-lease.ts` exports `leasedClient`, `isLeasedClient`, `leaseHolderOf`, `HostLeaseOptions`, `SessionLease`, `SharedLeases`, and `LeasedClient`. `leasedClient` wraps a `DaemonClient`; no caller is shown in the given sources.
- `src/host/install.ts` exports `planHostOperation`, `applyHostOperation`, `runHostOperation`, `readHostFile`, `defaultHostReader`, and related plan, outcome, context, and filesystem types. `runHostOperation` calls `planHostOperation` and then `applyHostOperation`.
- `src/host/recipe.ts` exports `planRecipe`, `ownedPart`, `recipeTargetPaths`, `receiptDirPaths`, `HostRefusal`, path and hash helpers, and planning types. `planHostOperation` in `src/host/install.ts` calls `planRecipe`, `recipeTargetPaths`, `receiptDirPaths`, and `ownedPart`.
- `src/host/receipt.ts` exports `parseReceipt`, `serializeReceipt`, `receiptPath`, `readReceipt`, `writeReceipt`, `removeReceipt`, and receipt types. `src/host/install.ts` calls the read, write, remove, and serialize functions.
- `src/host/manifest.ts` exports `parseHostPluginManifest` and `defaultManifestFor`; the latter calls the former.
- `src/host/presence.ts` exports `writePresence`, `removePresence`, `readPresence`, and `readAllPresence`; `readAllPresence` calls `readPresence` for each host id.
- `src/host/refusal-hint.ts` exports `createRefusalHint`, returning `observe` and `observeReport` methods; no caller is shown in the given sources.

## Contracts

- In `src/host/host-lease.ts`, `leasedClient` first joins the lease before returning. `call` adds the current token as `fence` unless the caller already supplied one. On `LEASE_STALE_TOKEN`, it refreshes the lease and replays the call once only if a different token is then available. `rollbackExecute` applies the same fallback to `fence`, while `status`, `up`, `rollbackPlan`, and `metrics` delegate unchanged. Methods reject with `REALM_NOT_ACTIVE` after `close`; `end` is idempotent per wrapped client. Shared leases keep members in a set, and the last `leave` closes the lease and runs release. Release races the daemon request against a 2,000 ms timer. Heartbeat and acquire steps are coalesced through one in-flight promise. When policy status lacks `hostAcquire`, or returns `POLICY_DENIED` or `SCHEMA_INVALID`, the lease phase becomes `off`.
- In `src/host/install.ts`, `planHostOperation` performs reads and returns a plan without calling write functions. `applyHostOperation` returns `planned` for a dry run without writes, handles all-`noop` plans through `settleWithoutChange`, and otherwise records an admission audit entry before writing and a result entry afterwards. Installs write a `pending` receipt before changes and an `installed` receipt after them; uninstalls remove the receipt after changes. If install changes fail and every planned change still matches its prior hash on disk, the prior receipt is restored.
- In `src/host/recipe.ts`, `planRecipe` dispatches by recipe kind and operation to JSON merge, text block, TOML table, YAML map, bundle copy, or SSH forced-command planners. Planners compare current content with receipt-owned hashes and throw `HostRefusal` for cases including `foreign-content` and `drifted`. `HostRefusal` maps each reason to a fixed `RealmError` code and fixed message text.
- In `src/host/manifest.ts`, `parseHostPluginManifest` accepts only listed keys, rejects prototype keys, requires `schemaVersion` 1 and `pluginName` `realm`, validates host id, integration, version, launch, entry, capabilities, and boot bounds, and throws `SchemaInvalidError` with one fixed message on failure.
- In `src/host/receipt.ts`, `parseReceipt` enforces key allowlists, hash and timestamp patterns, entry limits, recipe kinds, states, and absolute `configHome`; failures throw `SchemaInvalidError` with one fixed message. `serializeReceipt` emits fixed key order, two-space indentation, and a trailing newline. `writeReceipt` and `removeReceipt` check the expected prior hash.
- In `src/host/presence.ts`, `writePresence` validates the record, serializes it with `JSON.stringify`, enforces a 4,096-byte limit, writes through `atomicWriteFile`, and prunes dead markers. `readPresence` examines at most 64 matching file names, treats oversized or malformed records as `unreadable`, and returns zero counts for absent directories.
- In `src/host/refusal-hint.ts`, `createRefusalHint` writes at most one diagnostic across both `observe` and `observeReport`: the first `POLICY_DENIED` refusal, or the first boot report for which `museSshDesignatedHint` returns text.

## Connections

- `src/host/host-lease.ts` depends on `../core/errors.js`, `../daemon/client.js`, `../core/lease-contract.js`, `../rollback/replay.js`, `../tools/dispatch.js`, and `./types.js` for `HostTimers`.
- `src/host/install.ts` depends on Node filesystem and path APIs, `../core/errors.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `../observe/logger.js`, `../audit/log.js`, `./host-audit.js`, `./recipe.js`, `./receipt.js`, and `./types.js`.
- `src/host/recipe.ts` depends on `node:crypto`, `node:path`, `../core/errors.js`, `./receipt.js`, `./toml-owned.js`, `./yaml-owned.js`, and `./types.js`.
- `src/host/receipt.ts` and `src/host/presence.ts` depend on Node filesystem APIs, `../core/errors.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, and host type or path modules.
- `src/host/manifest.ts` depends on `../contract/validate.js`, `./capabilities.js`, `./runtimes.js`, and `./types.js`.
- `src/host/refusal-hint.ts` depends on `../tools/dispatch.js`, `./boot-report.js`, and `./types.js`.

## Review notes

- Check that any new `DaemonClient` method in `src/host/host-lease.ts` enforces the closed check, propagates or omits `fence` consistently, and participates correctly in shared-lease `leave` and `close`.
- Check stale-token replay remains single-shot and only follows `LEASE_STALE_TOKEN` when a presented token exists.
- Check planner changes in `src/host/recipe.ts` keep receipt ownership hashes, created-directory tracking, and uninstall cleanup aligned with `src/host/install.ts` and `src/host/receipt.ts`.
- Check filesystem changes preserve the `lstat` walks, `O_NOFOLLOW` opens, size limits, expected-hash writes, and audit ordering in `src/host/install.ts`, `src/host/receipt.ts`, and `src/host/presence.ts`.
- Check validator changes keep key allowlists, numeric bounds, duplicate detection, and the single fixed error message in `src/host/manifest.ts` and `src/host/receipt.ts`.

<!-- openwiki:generated -->

## Files

- `src/host/host-lease.ts`
- `src/host/install.ts`
- `src/host/manifest.ts`
- `src/host/presence.ts`
- `src/host/receipt.ts`
- `src/host/recipe.ts`
- `src/host/refusal-hint.ts`
