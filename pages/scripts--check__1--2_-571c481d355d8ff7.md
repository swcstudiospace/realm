<!-- openwiki:v1 {"module":"scripts/check (1/2)","sourcesHash":"9d90e267e169a89b6ce56cb5914ad2543b9805426048ec5781807d85f002ac59","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["scripts/check/agents-sync.mjs","scripts/check/attach-matrix.mjs","scripts/check/attach-timing-gate.mjs","scripts/check/breaking-change-guard.mjs","scripts/check/coverage.mjs","scripts/check/default-mode.mjs","scripts/check/desktop-attach-receipt.mjs","scripts/check/desktop-screenshot.mjs","scripts/check/export-usage-gate.mjs","scripts/check/export-usage.mjs","scripts/check/gate-closure.mjs","scripts/check/host-paths.mjs","scripts/check/live-debt.mjs"]} -->
# scripts/check (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

Standalone Node check scripts that validate repository documents, records, coverage, exports and import graphs and print verdicts or receipts.

## Interface

- `scripts/check/agents-sync.mjs` exports `checkAgentsSync({root})`; `scripts/check/host-paths.mjs` exports `findHostPaths({root, files})`; `scripts/check/default-mode.mjs` exports `SCANNED_FILES`, `SCANNED_DIRECTORIES`, `EXCLUDED_DIRECTORIES`, `ASSERTION_PATTERNS`, `NEGATED_CLAIM`, `BEFORE_EXEMPTION`, `AFTER_EXEMPTION`, `normalizeText`, `splitParagraphs`, `isExempt`, `scanDocument`, `formatFinding`, `collectFiles`, `findDefaultModeClaims` and `runCheck`.
- `scripts/check/attach-matrix.mjs` exports `RECEIPT_VERSION`, `RECEIPT_KIND`, `NOT_MEASURED`, `COLUMNS`, `ROWS`, `isLatencyBaseline`, `parseBaseline`, `buildMatrix`, `missingCells`, `buildReceipt`, `parseArgs` and `main`; `scripts/check/attach-timing-gate.mjs` exports `HERMETIC_TIMING_SUITES`, `LIVE_SUITE_NAME`, `hermeticOnlyViolation`, `checkTimingGate` and `main`.
- `scripts/check/breaking-change-guard.mjs` exports `HEADER_PATTERN`, `parseHeader`, `hasBreakingFooter`, `isDeclared`, `classifyCommit`, `evaluate`, `formatReport`, `collectCommits`, `readPullRequest` and `runGuard`.
- `scripts/check/coverage.mjs` exports `METRICS`, `SUITE_FLAGS`, `aggregateLcov`, `percent`, `validateConfig`, `compareToFloors`, `isTypeOnlyModule`, `classifyFiles`, `raiseFloors` and `runCheck`.
- `scripts/check/desktop-attach-receipt.mjs` exports `ATTACH_RECEIPT_GATE`, `isUnderRepo`, `parseAttachReceiptArgs`, `gateAttachReceipt`, `buildAttachRecord`, `writeSidecar` and `utcDay`; `scripts/check/desktop-screenshot.mjs` exports `SCREENSHOT_GATE`, `encodePng`, `decodePng`, `decodeXwd`, `gateStats`, `gateFrame`, `isUnderRepo`, `parseScreenshotArgs`, `writeSidecar` and `utcDay`.
- `scripts/check/export-usage.mjs` exports `CLASSES`, `collectExports`, `isExcluded`, `resolveSpecifier`, `analyze`, `countEntries`, `parseArgs`, `filterEntries`, `formatList`, `listTypeScript` and `runCheck`; `scripts/check/export-usage-gate.mjs` exports `ALLOWLIST_FILE`, `FAILING_CLASSES`, `evaluate` and `runGate`, and is the only file here that imports another file in this set.
- `scripts/check/gate-closure.mjs` exports `GATE_ENTRIES`, `FORBIDDEN_MODULES`, `specifiersOf`, `gateClosure`, `importChain`, `gateViolations` and `formatViolation`; `scripts/check/live-debt.mjs` exports `SCOPED_PHASES`, `LANE`, `REGISTER_VERSION`, `LiveDebtError`, `utcToday`, `parseAudit`, `parseSummary`, `parseArgs`, `buildRegister`, `renderMarkdown` and `runGenerator`.
- Most files also run a CLI `main`/`runCheck` path when `process.argv[1]` resolves to the module.

## Contracts

- `scripts/check/agents-sync.mjs` returns strings for a missing `AGENTS.md`/`CLAUDE.md`, for each required heading not occurring exactly once after line trimming, and for a `CLAUDE.md` lacking `@​AGENTS.md` or containing `## Commands`; CLI exit is `1` with any problem, else `0`.
- `scripts/check/attach-matrix.mjs` rejects baselines unless `version===1` with string dates and finite non-negative `cold`/`warm` summaries; cells with `count===0` become `NOT_MEASURED` without latency values; `main` always writes a receipt JSON and returns `2` for bad arguments, unreadable/malformed inputs or any missing cell, otherwise `0`.
- `scripts/check/attach-timing-gate.mjs` fails if a pinned suite name matches `LIVE_SUITE_NAME` or a compiled suite file is absent, runs each suite with `node --test`, and returns `2` for arguments, `1` for failure, `0` for pass.
- `scripts/check/breaking-change-guard.mjs` derives `commit-marker`, `commit-footer`, `body-footer` and `declared` signals; with no signal it reports `ok`, a `rangeError` yields `unproven`, and `runGuard` returns `2` for input errors, `1` only in `enforce` mode with a non-`ok` result, else `0`.
- `scripts/check/coverage.mjs` validates the floors file shape, expired waivers and duplicate or out-of-tree exclusions; `runCheck` returns `2` for usage/config/lcov errors, propagates a non-zero suite code over coverage verdicts, returns `1` when enforced checks fail, and `--write` does not lower floors and does not write after a failed suite.
- `scripts/check/default-mode.mjs` scans paragraph-normalized text and table `Default` cells, suppresses matches via the clause-scoped exemption checks, and `runCheck` returns `2` for bad arguments, `1` with findings, else `0`.
- `scripts/check/desktop-attach-receipt.mjs` and `scripts/check/desktop-screenshot.mjs` return `2` for bad arguments, unreadable/undecodable input or output paths under the repository root; gate failures write only a `refused` sidecar and return `1`; passes write receipt plus `pass` sidecar and return `0`.
- `scripts/check/export-usage-gate.mjs` fails on non-allowlisted `self-only`/`test-only` entries under `src/` and on allowlist entries matching no failing export; `scripts/check/export-usage.mjs` returns `2` for usage errors and `1` when the source tree cannot be read.
- `scripts/check/gate-closure.mjs` throws for a missing gate entry and reports forbidden modules, `child_process` imports and unresolved relative imports with an import chain; `scripts/check/live-debt.mjs` throws `LiveDebtError` with named codes for missing/unparseable inputs, invalid dates or an empty register, and its CLI maps those to exit `2`.

## Connections

- All files use Node built-ins only except `scripts/check/export-usage.mjs` and `scripts/check/gate-closure.mjs`, which import `typescript` and use its parser API.
- Filesystem inputs include `AGENTS.md`, `CLAUDE.md`, baseline JSON, `dist/test/**` suites, `scripts/check/coverage-floors.json`, Markdown trees, lcov output, `src/**/*.ts`/`test/**/*.ts`, allowlist JSON and `.planning` audit/summary files; `scripts/check/breaking-change-guard.mjs` also invokes `git` via `execFileSync`, and `scripts/check/coverage.mjs` and `scripts/check/attach-timing-gate.mjs` spawn test processes.

## Review notes

- Check that exit-code changes, stderr/stdout routing and receipt/sidecar writes on refusal stay consistent per file.
- Check heading, pattern, enum and path constants against the documents and schemas they mirror in the same change.
- For `scripts/check/coverage.mjs`, `scripts/check/export-usage.mjs` and `scripts/check/gate-closure.mjs`, check path normalization, excluded-path handling and classification order, since results depend on suffix matching and set membership.
- For any new export or allowlist entry, check both the analysis classification and the stale-entry behaviour in `scripts/check/export-usage-gate.mjs`.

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
- `scripts/check/coverage.mjs`
- `scripts/check/default-mode.mjs`
- `scripts/check/desktop-attach-receipt.mjs`
- `scripts/check/desktop-screenshot.mjs`
- `scripts/check/export-usage-gate.mjs`
- `scripts/check/export-usage.mjs`
- `scripts/check/gate-closure.mjs`
- `scripts/check/host-paths.mjs`
- `scripts/check/live-debt.mjs`
