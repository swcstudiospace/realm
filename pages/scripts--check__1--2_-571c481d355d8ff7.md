<!-- openwiki:v1 {"module":"scripts/check (1/2)","sourcesHash":"e3db173d963ba641fbedaf3fee9df5224376939179511f9df5e25b152ddb00d2","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["scripts/check/agents-sync.mjs","scripts/check/attach-matrix.mjs","scripts/check/attach-timing-gate.mjs","scripts/check/breaking-change-guard.mjs","scripts/check/ci-reporter.mjs","scripts/check/coverage.mjs","scripts/check/default-mode.mjs","scripts/check/desktop-attach-receipt.mjs","scripts/check/desktop-screenshot.mjs","scripts/check/export-usage-gate.mjs","scripts/check/export-usage.mjs","scripts/check/gate-closure.mjs","scripts/check/host-paths.mjs","scripts/check/live-debt.mjs"]} -->
# scripts/check (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory holds standalone Node.js check, gate, and reporter scripts, most usable both as CLIs and as importable functions.

## Interface

- `scripts/check/agents-sync.mjs`: exports `checkAgentsSync({root})`, returning problem strings for `AGENTS.md`/`CLAUDE.md`.
- `scripts/check/attach-matrix.mjs`: exports `RECEIPT_VERSION`, `RECEIPT_KIND`, `NOT_MEASURED`, `COLUMNS`, `ROWS`, `isLatencyBaseline`, `parseBaseline`, `buildMatrix`, `missingCells`, `buildReceipt`, `parseArgs`, and injectable `main(argv, io)`.
- `scripts/check/attach-timing-gate.mjs`: exports `HERMETIC_TIMING_SUITES`, `LIVE_SUITE_NAME`, `hermeticOnlyViolation`, `checkTimingGate(repoDir, spawn)`, and `main`.
- `scripts/check/breaking-change-guard.mjs`: exports `HEADER_PATTERN`, `parseHeader`, `hasBreakingFooter`, `isDeclared`, `classifyCommit`, `evaluate`, `formatReport`, `collectCommits`, `readPullRequest`, and `runGuard`.
- `scripts/check/ci-reporter.mjs`: default-exports async generator `annotate(source)`, yielding GitHub Actions `::error` lines.
- `scripts/check/coverage.mjs`: exports `METRICS`, `SUITE_FLAGS`, `aggregateLcov`, `percent`, `validateConfig`, `compareToFloors`, `isTypeOnlyModule`, `classifyFiles`, `raiseFloors`, and injectable `runCheck(argv, overrides)`.
- `scripts/check/default-mode.mjs`: exports `SCANNED_FILES`, `SCANNED_DIRECTORIES`, `EXCLUDED_DIRECTORIES`, `ASSERTION_PATTERNS`, `NEGATED_CLAIM`, `BEFORE_EXEMPTION`, `AFTER_EXEMPTION`, `normalizeText`, `splitParagraphs`, `isExempt`, `scanDocument`, `formatFinding`, `collectFiles`, `findDefaultModeClaims`, and `runCheck`.
- `scripts/check/desktop-attach-receipt.mjs`: exports `ATTACH_RECEIPT_GATE`, `isUnderRepo`, `parseAttachReceiptArgs`, `gateAttachReceipt`, `buildAttachRecord`, `writeSidecar`, and `utcDay`.
- `scripts/check/desktop-screenshot.mjs`: exports `SCREENSHOT_GATE`, `encodePng`, `decodePng`, `decodeXwd`, `gateStats`, `gateFrame`, `isUnderRepo`, `parseScreenshotArgs`, `writeSidecar`, and `utcDay`.
- `scripts/check/export-usage-gate.mjs`: exports `ALLOWLIST_FILE`, `FAILING_CLASSES`, `evaluate(files, allowlist)`, and `runGate`.
- `scripts/check/export-usage.mjs`: exports `CLASSES`, `collectExports`, `isExcluded`, `resolveSpecifier`, `analyze`, `countEntries`, `parseArgs`, `filterEntries`, `formatList`, `listTypeScript`, and `runCheck`.
- `scripts/check/gate-closure.mjs`: exports `GATE_ENTRIES`, `FORBIDDEN_MODULES`, `specifiersOf`, `gateClosure`, `importChain`, `gateViolations`, and `formatViolation`.
- `scripts/check/host-paths.mjs`: exports only `findHostPaths({root, files})`.
- `scripts/check/live-debt.mjs`: exports `SCOPED_PHASES`, `LANE`, `REGISTER_VERSION`, `LiveDebtError`, `utcToday`, `parseAudit`, `parseSummary`, `parseArgs`, `buildRegister`, `renderMarkdown`, and `runGenerator`.

CLI behaviour runs only when the entrypoint guard comparing `process.argv[1]` to the module path succeeds.

## Contracts

`scripts/check/agents-sync.mjs` requires each required heading exactly once in `AGENTS.md`, requires `@​AGENTS.md` in `CLAUDE.md`, and forbids `## Commands` there; missing files are problems, non-`ENOENT` read errors throw. `scripts/check/attach-matrix.mjs` accepts only version-1 baselines with string `recordedAt`/`realmVersion` and finite non-negative `cold`/`warm` summaries; absent or zero-count cells become `NOT_MEASURED` without latency values. Exit codes vary by file: for example `scripts/check/attach-matrix.mjs` returns 2 for argument, unreadable, malformed, or missing-cell cases; `scripts/check/attach-timing-gate.mjs` returns 2 for arguments, 1 for missing suites, live-suite violations, or failing suites; `scripts/check/breaking-change-guard.mjs` returns 2 for input errors and 1 only in enforce mode for violations/unproven results; `scripts/check/desktop-attach-receipt.mjs` and `scripts/check/desktop-screenshot.mjs` return 2 for bad arguments or repository-internal outputs, 1 for gate refusals while still writing a sidecar, and 0 on pass. `scripts/check/coverage.mjs` validates floors, waivers, and excluded files, lets a non-zero suite exit code take precedence, and uses 2 for usage/configuration/lcov errors. `scripts/check/live-debt.mjs` throws `LiveDebtError` with named codes for missing, unparseable, empty, or date-invalid inputs and maps those to exit 2 in `main`.

## Connections

Most files depend only on Node built-ins such as `node:fs`, `node:path`, `node:child_process`, `node:crypto`, and `node:zlib`. `scripts/check/export-usage.mjs` and `scripts/check/gate-closure.mjs` import `typescript`; `scripts/check/coverage.mjs` imports `reporterFlags` from `scripts/check/run-tests.mjs`; `scripts/check/export-usage-gate.mjs` imports `analyze` and `listTypeScript` from `scripts/check/export-usage.mjs`. Inputs read from the tree include `AGENTS.md`, `CLAUDE.md`, compiled `dist/test/**` files, coverage floors and lcov data, Markdown under `docs/`, and `.planning/` audit/summary files in `scripts/check/live-debt.mjs`.

## Review notes

Check entrypoint guards, injected seams (`spawn`, `readFile`, readers, suite runners), and exit-code precedence when changing any `main`/`runCheck`. Check path normalisation, repository-containment tests, allowlist/floor staleness, waiver expiry, and classification order in `scripts/check/export-usage.mjs` before altering thresholds or patterns. For parsers, verify malformed, truncated, missing, and boundary inputs still produce the named failure rather than a pass.

<!-- openwiki:generated -->

## Used by

- `scripts/image/build-desktop-image.mjs`
- `scripts/image/build-image.mjs`
- `scripts/image/determinism-manifest.mjs`

## Files

- `scripts/check/agents-sync.mjs`
- `scripts/check/attach-matrix.mjs`
- `scripts/check/attach-timing-gate.mjs`
- `scripts/check/breaking-change-guard.mjs`
- `scripts/check/ci-reporter.mjs`
- `scripts/check/coverage.mjs`
- `scripts/check/default-mode.mjs`
- `scripts/check/desktop-attach-receipt.mjs`
- `scripts/check/desktop-screenshot.mjs`
- `scripts/check/export-usage-gate.mjs`
- `scripts/check/export-usage.mjs`
- `scripts/check/gate-closure.mjs`
- `scripts/check/host-paths.mjs`
- `scripts/check/live-debt.mjs`
