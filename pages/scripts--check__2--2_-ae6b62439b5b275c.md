<!-- openwiki:v1 {"module":"scripts/check (2/2)","sourcesHash":"af713774104b1ea70ae6d51f8e731ecbdd3f95436cb76d008ca150952928ac31","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["scripts/check/live-evidence-gate.mjs","scripts/check/lockfile-integrity.mjs","scripts/check/mcp-smoke.mjs","scripts/check/module-size.mjs","scripts/check/pack-smoke.mjs","scripts/check/realm-harness-gate.mjs","scripts/check/run-gates.mjs","scripts/check/run-tests.mjs","scripts/check/verify-desktop-digests.mjs","scripts/check/verify-image-digests.mjs"]} -->
# scripts/check (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`scripts/check` (2/2) holds standalone Node.js gates and smoke checks that validate live evidence, lockfiles, MCP behaviour, module size, packaging, test execution, and image digests.

## Interface

- `scripts/check/live-evidence-gate.mjs` exports `WAIVERS_FILE`, `RECEIPT_FILENAME`, `CONDITIONS`, `BAD_AUDIT_SUBSTRINGS`, `BAD_VERIFICATION_STATUSES`, `LiveEvidenceError`, `parseFrontmatterStatus`, `isInScopeVerificationPath`, `evaluate`, `parseArgs`, `runGate`, and `main`; `runGate` calls `evaluate`, and the module guard calls `main`.
- `scripts/check/lockfile-integrity.mjs` exports `ALLOWED_REGISTRY_HOST`, `checkLockfile`, `checkPnpmLock`, and `main`; the module guard calls `main`.
- `scripts/check/mcp-smoke.mjs` exports `frameFor`, `parseReplies`, `compareStatus`, `MODERN_VERSION`, `LEGACY_VERSION`, `EXPECTED_ANNOTATIONS`, `checkAnnotations`, `checkEras`, `readMarker`, `describeMarker`, `waitForMarker`, and `describeFailedStatus`; its internal `main` drives a spawned session.
- `scripts/check/module-size.mjs` exports `LINE_LIMIT`, `checkModuleSizes`, `checkCeilingIncreases`, and `countLines`; its internal `main` is called by the module guard.
- `scripts/check/pack-smoke.mjs` exports `ADAPTER_FILES`, `WALKED_DIRECTORIES`, `HOST_MODULE_FILES`, `DRIVER_PROTO_FILES`, `LEGAL_FILES`, `buildPackArgs`, `buildInstallArgs`, `tarballFromPackOutput`, `parseArgs`, several `missing*` helpers, `versionMismatches`, and `runCheck`; the module guard awaits `runCheck`.
- `scripts/check/realm-harness-gate.mjs` exports `HARNESS_SUITES`, `checkHarnessGate`, and `main`.
- `scripts/check/run-gates.mjs` exports `GATES` and `main`; `main` spawns each `${gate}.mjs` in `scripts/check`.
- `scripts/check/run-tests.mjs` exports `reporterFlags`, `notAllRun`, and `main`.
- `scripts/check/verify-desktop-digests.mjs` and `scripts/check/verify-image-digests.mjs` export parsers (`parseExpectedDesktop`, `parseExpected`), comparators, podman runners, error classes, extractors, and argument parsers; each module guard calls its internal `main`.

## Contracts

- `scripts/check/live-evidence-gate.mjs`: `evaluate` collects findings for `live-debt`, `audit-status`, `verification-status`, and `scheduled-receipt`; unmatched findings fail, matched findings are waived, and malformed, expired, duplicate, unknown-field, or stale waivers add waiver failures. `runGate` returns `0` only with no failures and no waiver failures, otherwise `1`; `main` returns `2` for `LiveEvidenceError`. Unknown CLI arguments are errors.
- `scripts/check/lockfile-integrity.mjs`: resolved entries must have a sha512 SRI `integrity` and an `[link removed]` URL; `link` entries and non-registry dependency specs are violations. `checkPnpmLock` requires integrity-only resolutions, the same name@​version/integrity set, only the root importer, and snapshot links resolvable from `package-lock.json`.
- `scripts/check/mcp-smoke.mjs`: `checkEras` requires the pinned legacy/modern versions, identical tool lists in both eras, exact annotation keys/values, and error `-32022` for an unsupported version. `compareStatus` requires MCP/CLI snapshot and display equality, or a `REALM_NOT_ACTIVE` refusal when CLI output is `disconnected`.
- `scripts/check/module-size.mjs`: unlisted files over `LINE_LIMIT` fail, allowlisted files above their ceiling fail, and allowlisted files at/below the limit or absent fail as stale. Raised ceilings without a current, reasoned waiver fail.
- `scripts/check/pack-smoke.mjs`: missing adapter, walked, declared-entry, proto, legal, or host-module files fail; `--expect-version` mismatches fail. `runCheck` returns `0` or `1`.
- `scripts/check/run-tests.mjs`: with `--require-all-run`, TAP showing `SKIP`/`TODO`, an empty test file, or zero tests returns `1`; usage errors return `2`.
- Both digest verifiers return `0` for matches, `1` for missing/mismatched files or labels, and `2` for bad arguments, malformed expected files, or unavailable local images.

## Connections

- `scripts/check/live-evidence-gate.mjs` imports `LiveDebtError`, `runGenerator`, and `utcToday` from `scripts/check/live-debt.mjs`; it reads `release/milestone.json`, `.planning/STATE.md`, milestone audits, verification trees, waiver JSON, and an optional receipt.
- `scripts/check/pack-smoke.mjs` imports `RELEASE_VERSION_FILES` from `scripts/release/sync-version.mjs` and runs `npm pack`, `npm install`, and a consumer probe.
- `scripts/check/mcp-smoke.mjs` spawns `dist/src/cli/main.js` for `mcp` and `status`, reads `package.json`, and writes temporary runtime config/state.
- `scripts/check/module-size.mjs` reads `src/**/*.ts`, allowlist/waiver JSON, and optionally `git show` for `MODULE_SIZE_BASE`.
- Digest verifiers read `sandbox/expected-digests.json` or `sandbox/expected-digests-desktop.json` and invoke `podman` via argument vectors.
- `scripts/check/run-tests.mjs` spawns `node --test` and references `scripts/check/ci-reporter.mjs`; `scripts/check/run-gates.mjs` spawns gate scripts by name.

## Review notes

- Check that pinned literals stay independent: tool annotations and versions in `scripts/check/mcp-smoke.mjs`, file lists in `scripts/check/pack-smoke.mjs`, digest fields/labels/toolchains in both digest verifiers, and suite/gate lists in `scripts/check/realm-harness-gate.mjs` and `scripts/check/run-gates.mjs`.
- Check exit-code changes, argument parsing, and date/version validation in every `main`/`parseArgs`; several parsers reject unknown, repeated, empty, or malformed values.
- For waiver or allowlist changes, verify selector matching, expiry/date validity, duplicate detection, and stale-entry handling rather than only the happy path.
- For filesystem or podman changes, verify missing-file handling, cleanup in `finally` blocks, and that temporary directories are removed after success and failure.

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
- `scripts/check/run-gates.mjs`
- `scripts/check/run-tests.mjs`
- `scripts/check/verify-desktop-digests.mjs`
- `scripts/check/verify-image-digests.mjs`
