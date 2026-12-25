<!-- openwiki:v1 {"module":"scripts/check (2/2)","sourcesHash":"9ab85bad6867d4935ebd4efed77330738cc4be6980788da01d381babed6e8097","sourceSha":"89ba8522d43b64ddefbd2de590fdec3e524dc7bb","sources":["scripts/check/live-evidence-gate.mjs","scripts/check/lockfile-integrity.mjs","scripts/check/mcp-smoke.mjs","scripts/check/module-size.mjs","scripts/check/pack-smoke.mjs","scripts/check/realm-harness-gate.mjs","scripts/check/verify-desktop-digests.mjs","scripts/check/verify-image-digests.mjs"]} -->
# scripts/check (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is a set of standalone check scripts under `scripts/check` that verify live evidence, lockfiles, MCP behaviour, module size, packaging, hermetic quality suites, and image digests.

## Interface

- `scripts/check/live-evidence-gate.mjs` exports `WAIVERS_FILE`, `RECEIPT_FILENAME`, `CONDITIONS`, `BAD_AUDIT_SUBSTRINGS`, `BAD_VERIFICATION_STATUSES`, `LiveEvidenceError`, `parseFrontmatterStatus`, `isInScopeVerificationPath`, `evaluate`, `parseArgs`, `runGate`, and `main`; it runs `main()` when executed directly with `--now`, `--milestone`, `--waivers`, or `--receipt`.
- `scripts/check/lockfile-integrity.mjs` exports `ALLOWED_REGISTRY_HOST`, `checkLockfile`, `checkPnpmLock`, and `main`; direct execution passes the optional lockfile path argument to `main`.
- `scripts/check/mcp-smoke.mjs` exports `frameFor`, `parseReplies`, `compareStatus`, `MODERN_VERSION`, `LEGACY_VERSION`, `EXPECTED_ANNOTATIONS`, `checkAnnotations`, `checkEras`, `readMarker`, `describeMarker`, `waitForMarker`, and `describeFailedStatus`; its internal `main()` runs only on direct execution.
- `scripts/check/module-size.mjs` exports `LINE_LIMIT`, `checkModuleSizes`, and `countLines`; its internal `main()` runs only on direct execution.
- `scripts/check/pack-smoke.mjs` exports `ADAPTER_FILES`, `WALKED_DIRECTORIES`, `HOST_MODULE_FILES`, `DRIVER_PROTO_FILES`, `LEGAL_FILES`, `buildPackArgs`, `buildInstallArgs`, `tarballFromPackOutput`, `parseArgs`, `missingAdapterFiles`, `missingWalkedFiles`, `versionMismatches`, `missingDeclaredEntries`, `missingHostModuleFiles`, `missingDriverProtos`, `missingLegalFiles`, and `runCheck`; direct execution awaits `runCheck`.
- `scripts/check/realm-harness-gate.mjs` exports `HARNESS_SUITES`, `checkHarnessGate`, and `main`; direct execution sets the exit code from `main()`.
- `scripts/check/verify-desktop-digests.mjs` exports `LABEL_CHECKS`, `formatDesktopFinding`, `parseExpectedDesktop`, `canonicalManifest`, `sha256OfFile`, `compareManifest`, `compareDesktopLabels`, `createDesktopPodmanRunner`, `DesktopImageNotFoundError`, `DesktopImageReadError`, `extractDesktopManifest`, `readDesktopLabels`, `verifyDesktopImage`, and `parseDesktopArgs`.
- `scripts/check/verify-image-digests.mjs` exports `FILE_ENTRIES`, `LABEL_CHECKS`, `TOOLCHAINS`, `toolchainsLabel`, `parseExpected`, `sha256OfFile`, `compareDirectory`, `compareLabels`, `formatFinding`, `createPodmanRunner`, `ImageNotFoundError`, `ImageReadError`, `extractImageFiles`, `readImageLabels`, `verifyImage`, and `parseArgs`.
- No caller outside these files is shown in the given source, apart from direct-execution guards and injectable parameters such as `evaluate(input)`, `runGate(options)`, `checkHarnessGate(repoDir, spawn)`, and podman runner arguments.

## Contracts

- `scripts/check/live-evidence-gate.mjs` returns exit 0 only when there are no unwaived findings and no waiver failures, 1 otherwise, and 2 for `LiveEvidenceError` usage or input failures; findings cover open live-debt entries, bad milestone-audit substrings, bad verification statuses in scope, and a scheduled receipt with `window_open=false` or `drill_outcome="skipped"`; waivers must be dated, unexpired, have a known condition and at least one of `phase`, `file`, or `status`, and malformed, duplicate-id, unknown-field, expired, or stale waivers produce failures.
- `scripts/check/lockfile-integrity.mjs` flags non-object package entries, `link` entries, resolved entries without a `sha512-` integrity string, resolved URLs that are not `[link removed]`, and dependency specs matching its non-registry pattern; `checkPnpmLock` additionally requires integrity-only resolutions, the same name@​version and integrity set as `package-lock.json`, only the root importer, and snapshot links resolvable through npm-style `node_modules` lookup.
- `scripts/check/mcp-smoke.mjs` throws on non-object newline-delimited replies, requires replies for ids 1–7 in `checkEras`, requires legacy and modern `tools/list` results to contain identical tool objects matching `EXPECTED_ANNOTATIONS`, requires the unsupported-version reply to use code `-32022`, and uses marker shape and `compareStatus`/`describeFailedStatus` outcomes as pass conditions in `main`.
- `scripts/check/module-size.mjs` reports `over-limit`, `grew`, and `stale-allowlist` violations, including allowlisted files that are absent from the scanned `src/**/*.ts` list; `countLines` counts newline bytes only.
- `scripts/check/pack-smoke.mjs` rejects unknown, repeated, missing, or malformed `--tarball`/`--expect-version` arguments, throws when required adapter, walked, declared-entry, driver-proto, legal, or host-module files are missing, and makes `runCheck` return 1 after writing the failure reason.
- `scripts/check/realm-harness-gate.mjs` returns failure when either suite in `HARNESS_SUITES` is missing or exits non-zero under `node --test`; any command-line argument makes `main` return 2.
- `scripts/check/verify-desktop-digests.mjs` and `scripts/check/verify-image-digests.mjs` validate digest-file schemas and fixed digest/version patterns before hashing, emit one finding per missing or mismatched file or label, return 1 for findings, and return 2 for bad arguments, malformed expected files, or image-access errors classified by their exported error types.

## Connections

- All shown files import only Node builtins except `scripts/check/live-evidence-gate.mjs`, which imports `runGenerator`, `LiveDebtError`, and `utcToday` from `scripts/check/live-debt.mjs`, and `scripts/check/pack-smoke.mjs`, which imports `RELEASE_VERSION_FILES` from `scripts/release/sync-version.mjs`.
- `scripts/check/live-evidence-gate.mjs` reads `release/milestone.json`, `.planning/STATE.md`, `.planning/*-MILESTONE-AUDIT.md`, verification trees under `.planning/phases` and `.planning/milestones`, phase summary files, the waivers JSON, and optionally `recovery-drill-receipt.json`.
- `scripts/check/lockfile-integrity.mjs` reads `package-lock.json` by default and, when present beside it, `pnpm-lock.yaml`.
- `scripts/check/mcp-smoke.mjs` spawns `dist/src/cli/main.js` for `realm mcp` and `realm status`, reads `package.json`, and creates a temporary runtime config, state directory, and workspace.
- `scripts/check/pack-smoke.mjs` runs `npm pack` and `npm install` through an injectable runner, installs into a temporary consumer, and runs a generated probe importing `agent-realm/dist/src/contract/validate.js`, `agent-realm/dist/src/host/runtimes.js`, and `agent-realm/dist/src/host/manifest.js`.
- `scripts/check/verify-desktop-digests.mjs` defaults to `sandbox/expected-digests-desktop.json`; `scripts/check/verify-image-digests.mjs` defaults to `sandbox/expected-digests.json`; both invoke `podman` with argument arrays and temporary directories.

## Review notes

- Check changes to pinned literals and counts: `EXPECTED_ANNOTATIONS` and the nineteen-tool checks, the 24-host probe expectation, `ADAPTER_FILES`, `HOST_MODULE_FILES`, `DRIVER_PROTO_FILES`, `LEGAL_FILES`, `HARNESS_SUITES`, `FILE_ENTRIES`, `LABEL_CHECKS`, and `TOOLCHAINS`.
- Check parser boundaries: frontmatter status is only the first top-level `status:` inside the leading `---` block, verification scope is path-prefix plus `-VERIFICATION.md`, pnpm parsing accepts only its implemented YAML subset, and digest patterns require lowercase hex forms.
- Check waiver matching carefully: every present selector must match, expired waivers are excluded before matching, stale detection depends on matched waiver ids, and the `auditSkipped` path only suppresses stale failures for `audit-status` waivers.
- Check exit-code changes separately from finding changes, especially 1 versus 2 in the live-evidence and digest scripts and the stdout-versus-stderr routing in `runGate` consumers.

<!-- openwiki:generated -->

## Used by

- `scripts/image/build-desktop-image.mjs`
- `scripts/image/build-image.mjs`
- `scripts/image/determinism-manifest.mjs`

## Files

- `scripts/check/live-evidence-gate.mjs`
- `scripts/check/lockfile-integrity.mjs`
- `scripts/check/mcp-smoke.mjs`
- `scripts/check/module-size.mjs`
- `scripts/check/pack-smoke.mjs`
- `scripts/check/realm-harness-gate.mjs`
- `scripts/check/verify-desktop-digests.mjs`
- `scripts/check/verify-image-digests.mjs`
