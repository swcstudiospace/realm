<!-- openwiki:v1 {"module":"scripts/check (2/2)","sourcesHash":"3fae92e8ffab620030a616739557a0900ce2aa1c3bed236852276481234df3c4","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["scripts/check/live-evidence-gate.mjs","scripts/check/lockfile-integrity.mjs","scripts/check/mcp-smoke.mjs","scripts/check/module-size.mjs","scripts/check/pack-smoke.mjs","scripts/check/realm-harness-gate.mjs","scripts/check/verify-desktop-digests.mjs","scripts/check/verify-image-digests.mjs"]} -->
# scripts/check (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase contains standalone Node.js check scripts in `scripts/check` that gate built artefacts, packages, lockfiles, module sizes, MCP behaviour, live-evidence records, quality suites, and image digests.

## Interface

- `scripts/check/live-evidence-gate.mjs` exports `WAIVERS_FILE`, `RECEIPT_FILENAME`, `CONDITIONS`, `BAD_AUDIT_SUBSTRINGS`, `BAD_VERIFICATION_STATUSES`, `LiveEvidenceError`, `parseFrontmatterStatus`, `isInScopeVerificationPath`, `evaluate`, `parseArgs`, `runGate`, and `main`; its file-execution guard calls `main`.
- `scripts/check/lockfile-integrity.mjs` exports `ALLOWED_REGISTRY_HOST`, `checkLockfile`, and `main`; its guard calls `main(process.argv[2])`.
- `scripts/check/mcp-smoke.mjs` exports `frameFor`, `parseReplies`, `compareStatus`, `MODERN_VERSION`, `LEGACY_VERSION`, `EXPECTED_ANNOTATIONS`, `checkAnnotations`, `checkEras`, `readMarker`, `describeMarker`, `waitForMarker`, and `describeFailedStatus`; its guard invokes its local `main`.
- `scripts/check/module-size.mjs` exports `LINE_LIMIT`, `checkModuleSizes`, and `countLines`; its guard invokes its local `main`.
- `scripts/check/pack-smoke.mjs` exports `ADAPTER_FILES`, `WALKED_DIRECTORIES`, `HOST_MODULE_FILES`, `DRIVER_PROTO_FILES`, `LEGAL_FILES`, builders and parsers for npm arguments, `missing*` file-list helpers, `versionMismatches`, and `runCheck`; its guard assigns `await runCheck(...)` to `process.exitCode`.
- `scripts/check/realm-harness-gate.mjs` exports `HARNESS_SUITES`, `checkHarnessGate`, and `main`; its guard calls `main`.
- `scripts/check/verify-desktop-digests.mjs` exports `LABEL_CHECKS`, digest parsers and comparators, `createDesktopPodmanRunner`, `DesktopImageNotFoundError`, `DesktopImageReadError`, manifest/label extraction and verification, and `parseDesktopArgs`.
- `scripts/check/verify-image-digests.mjs` exports `FILE_ENTRIES`, `LABEL_CHECKS`, `TOOLCHAINS`, parsers and comparators, `createPodmanRunner`, `ImageNotFoundError`, `ImageReadError`, extraction and verification functions, and `parseArgs`. No other caller is shown in the given source.

## Contracts

- `scripts/check/live-evidence-gate.mjs`: `evaluate` collects findings for `live-debt`, `audit-status`, `verification-status`, and `scheduled-receipt`; `runGate` returns exit `0` only when unwaived findings and waiver failures are both zero, otherwise `1`; `LiveEvidenceError` from `main` returns `2`. Waivers require valid fields and dates, a known condition, and at least one selector; expired, malformed, duplicate-id, unknown-field, and unused waivers produce failures, except unused `audit-status` waivers when `auditSkipped` is true.
- `scripts/check/lockfile-integrity.mjs`: `checkLockfile` reports a violation when resolved entries lack a matching `sha512-` SRI value, resolve outside `[link removed]`, are links, or declare non-registry dependency specs; missing `packages` is one root violation.
- `scripts/check/mcp-smoke.mjs`: `checkEras` requires the pinned legacy/modern protocol versions, identical tool lists across eras, exactly the tools in `EXPECTED_ANNOTATIONS` once each, matching titles/hints, and code `-32022` for the unsupported-version request; marker helpers require the observed marker shape before the branch logic proceeds.
- `scripts/check/module-size.mjs`: `checkModuleSizes` emits `over-limit`, `grew`, or `stale-allowlist`, including allowlisted files absent from the file list.
- `scripts/check/pack-smoke.mjs`: `runCheck` returns `1` on any parse, missing-file, version, command, or probe failure; it rejects unknown, repeated, missing, and malformed option values.
- `scripts/check/realm-harness-gate.mjs`: missing built suites or a non-zero suite run returns `ok: false`; `main` returns `2` for arguments, `1` for failure, `0` for success.
- `scripts/check/verify-desktop-digests.mjs` and `scripts/check/verify-image-digests.mjs`: findings return `1`; argument, parse, absent-image, and copy/read errors return `2`; labels and digests must match exactly, and parsed expected files must satisfy their schema, pattern, uniqueness, and path checks.

## Connections

- All shown files import only Node builtins, except `scripts/check/live-evidence-gate.mjs` imports `LiveDebtError`, `runGenerator`, and `utcToday` from `scripts/check/live-debt.mjs`, and `scripts/check/pack-smoke.mjs` imports `RELEASE_VERSION_FILES` from `scripts/release/sync-version.mjs`; their contents are not shown.
- Filesystem inputs include `package-lock.json`, `package.json`, `release/milestone.json`, `.planning/STATE.md`, milestone audits, verification files, waivers, receipts, `sandbox/expected-digests.json`, and `sandbox/expected-digests-desktop.json`.
- External processes are invoked for npm in `scripts/check/pack-smoke.mjs`, Node test suites in `scripts/check/realm-harness-gate.mjs`, the built CLI at `dist/src/cli/main.js` in `scripts/check/mcp-smoke.mjs`, and `podman` in both digest verifiers.

## Review notes

- Check pinned literals when tools, hosts, registries, versions, labels, toolchains, digest formats, suite paths, or the `1000`-line limit change.
- Check frontmatter parsing, path normalisation, verification-tree scope, and waiver matching together; a change to one affects findings and stale-waiver behaviour.
- Preserve exit-code separation between findings (`1`) and unreadable, malformed, missing-image, or usage failures (`2`) where the code defines it.
- For process-spawning checks, review timeout handling, temporary-directory cleanup, marker/container removal, and arguments passed as vectors rather than shells.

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
