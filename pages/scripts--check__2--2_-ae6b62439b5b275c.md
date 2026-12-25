<!-- openwiki:v1 {"module":"scripts/check (2/2)","sourcesHash":"0473528bc85e8d82e4a89bf89c5c066c94d0845fada0592d5abd1872bd874918","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["scripts/check/live-evidence-gate.mjs","scripts/check/lockfile-integrity.mjs","scripts/check/mcp-smoke.mjs","scripts/check/module-size.mjs","scripts/check/pack-smoke.mjs","scripts/check/realm-harness-gate.mjs","scripts/check/verify-desktop-digests.mjs","scripts/check/verify-image-digests.mjs"]} -->
# scripts/check (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module contains standalone Node check scripts that validate planning evidence, supply-chain metadata, built runtime behaviour, package contents, and image digests before a change is accepted.

## Interface

- `scripts/check/live-evidence-gate.mjs` exports `WAIVERS_FILE`, `RECEIPT_FILENAME`, `CONDITIONS`, `BAD_AUDIT_SUBSTRINGS`, `BAD_VERIFICATION_STATUSES`, `LiveEvidenceError`, `parseFrontmatterStatus`, `isInScopeVerificationPath`, `evaluate`, `parseArgs`, `runGate`, and `main`; its CLI accepts `--now`, `--milestone`, `--waivers`, and `--receipt`.
- `scripts/check/lockfile-integrity.mjs` exports `ALLOWED_REGISTRY_HOST`, `checkLockfile`, and `main`; invoked as a script it checks `package-lock.json` or the path in `process.argv[2]`.
- `scripts/check/mcp-smoke.mjs` exports `frameFor`, `parseReplies`, `compareStatus`, `MODERN_VERSION`, `LEGACY_VERSION`, `EXPECTED_ANNOTATIONS`, `checkAnnotations`, `checkEras`, `readMarker`, `describeMarker`, `waitForMarker`, and `describeFailedStatus`; its script entry runs an internal `main`.
- `scripts/check/module-size.mjs` exports `LINE_LIMIT`, `checkModuleSizes`, and `countLines`; its script entry runs an internal `main` over `src/**/*.ts`.
- `scripts/check/pack-smoke.mjs` exports `ADAPTER_FILES`, `WALKED_DIRECTORIES`, `HOST_MODULE_FILES`, `DRIVER_PROTO_FILES`, `LEGAL_FILES`, `buildPackArgs`, `buildInstallArgs`, `tarballFromPackOutput`, `parseArgs`, `missingAdapterFiles`, `missingWalkedFiles`, `versionMismatches`, `missingDeclaredEntries`, `missingHostModuleFiles`, `missingDriverProtos`, `missingLegalFiles`, and `runCheck`; its CLI accepts `--tarball` and `--expect-version`.
- `scripts/check/realm-harness-gate.mjs` exports `HARNESS_SUITES`, `checkHarnessGate`, and `main`; its CLI accepts no arguments.
- `scripts/check/verify-desktop-digests.mjs` exports `LABEL_CHECKS`, `formatDesktopFinding`, `parseExpectedDesktop`, `canonicalManifest`, `sha256OfFile`, `compareManifest`, `compareDesktopLabels`, `createDesktopPodmanRunner`, `DesktopImageNotFoundError`, `DesktopImageReadError`, `extractDesktopManifest`, `readDesktopLabels`, `verifyDesktopImage`, and `parseDesktopArgs`; its CLI requires exactly one of `--dir` or `--image`, plus optional `--expected`.
- `scripts/check/verify-image-digests.mjs` exports `FILE_ENTRIES`, `LABEL_CHECKS`, `TOOLCHAINS`, `toolchainsLabel`, `parseExpected`, `sha256OfFile`, `compareDirectory`, `compareLabels`, `formatFinding`, `createPodmanRunner`, `ImageNotFoundError`, `ImageReadError`, `extractImageFiles`, `readImageLabels`, `verifyImage`, and `parseArgs`; its CLI requires exactly one of `--dir` or `--image`, plus optional `--expected`.

## Contracts

`live-evidence-gate.mjs` returns exit 0 only with no unwaived findings and no waiver failures, 1 otherwise, and 2 for usage or unreadable/unparseable input via `LiveEvidenceError` codes. Findings come from register entries whose status is not `closed-by-receipt`, audit status containing `accepted_limitations` or `incomplete`, verification status `gaps_found` or `human_needed` under `.planning/phases` or `.planning/milestones`, and a receipt with `window_open=false` or `drill_outcome=skipped`. Unknown CLI arguments throw `LIVE_EVIDENCE_ARGS`. Waivers require `id`, `owner`, `reason`, valid `granted`/`expires` dates with `expires >= granted` and `granted <​= now`, a known `condition`, and at least one of `phase`, `file`, or `status`; unknown fields, duplicate ids, malformed or expired waivers fail, and a valid waiver matching no finding is stale unless `auditSkipped` is true and its condition is `audit-status`.

`lockfile-integrity.mjs` counts only `packages` entries with a string `resolved`; each such entry needs a `sha512-` SRI `integrity` matching 86 base64 characters plus `==` and an `[link removed]` URL. `link:true` entries and dependency specs matching `file:`, `link:`, `git+`, `git:`, `git@​`, `github:`, `gitlab:`, `bitbucket:`, `gist:` or any `scheme:​//` in `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies` are violations. Missing or invalid `packages` yields one root violation; `main` returns 1 on unreadable JSON or any violation, else 0.

`mcp-smoke.mjs` uses `REPLY_TIMEOUT_MS=30000` and `SESSION_TIMEOUT_MS=120000`. `parseReplies` throws on non-object JSON lines. `checkEras` requires legacy `initialize` to answer `2025-06-18` with no `resultType`, modern `server/discover` and `tools/list` to carry `resultType:"complete"`, `ttlMs`, and `cacheScope:"public"`, `supportedVersions` to include `2026-07-28` and `2025-06-18`, both eras to list identical tool objects passing `checkAnnotations`, and id 7 to return error code `-32022` echoing requested `1900-01-01`. `checkAnnotations` requires exactly the 19 keys of `EXPECTED_ANNOTATIONS`, each exactly once, with matching top-level `title`, `annotations.title`, exact annotation keys, and boolean hints. `describeMarker` requires exactly six keys, `schemaVersion:1`, the child pid, `attach` of `attached` or `failed`, and `code` null or matching `^[A-Z][A-Z_]+$`.

`module-size.mjs` sets `LINE_LIMIT=1000` newline bytes. `checkModuleSizes` emits `stale-allowlist` for an allowlisted file at or under the limit or absent from the file list, `grew` above its ceiling, and `over-limit` for an unlisted file above the limit.

`pack-smoke.mjs` rejects unknown, repeated, valueless, or `--`-prefixed option values and `--expect-version` not matching `^\d+\.\d+\.\d+$`. `tarballFromPackOutput` requires exactly one pack entry with a string `filename`. Checks fail on missing adapter files, walked `adapters`/`licenses` files, declared `bin`/`omp.extensions` entries, driver protos, legal files, host modules, or version mismatches; `runCheck` returns 1 after writing `check:pack failed: <​message>`, else 0.

`realm-harness-gate.mjs` returns `{ok:false}` when either suite in `HARNESS_SUITES` is absent or exits non-zero; `main` returns 2 for any argument, 1 for a failed gate, else 0.

Both digest verifiers return 0 on no findings, 1 on missing/mismatched files or labels, and 2 on bad arguments, malformed expected files, or image-access errors. `verify-desktop-digests.mjs` requires schema 1, valid sha256 digests, `aptSnapshot` matching `YYYYMMDDTHHMMSSZ`, non-empty packages with unique names, bare filenames without `/` or `..`, positive integer sizes, and a `packagesManifest` path without `..`. `verify-image-digests.mjs` requires schema 1, a 40-hex `openshellRevision`, file entries with paths without `..`, toolchain versions matching `x.y.z`, and per-toolchain checksum patterns for typescript/bun `integrity`, rust `sha256`, and csharp `sha512`.

## Connections

All files import only Node builtins except `scripts/check/live-evidence-gate.mjs`, which imports `runGenerator`, `LiveDebtError`, and `utcToday` from `scripts/check/live-debt.mjs`, and `scripts/check/pack-smoke.mjs`, which imports `RELEASE_VERSION_FILES` from `scripts/release/sync-version.mjs`. `live-evidence-gate.mjs` reads `release/milestone.json`, `.planning/STATE.md`, `.planning/<​milestone>-MILESTONE-AUDIT.md`, `.planning/phases`, `.planning/milestones`, `scripts/check/live-evidence-waivers.json`, and an optional `recovery-drill-receipt.json`. `mcp-smoke.mjs` spawns `dist/src/cli/main.js` and `realm status`/`realm down`, reads `package.json`, and writes a temporary runtime under the OS temp dir. `pack-smoke.mjs` runs `npm pack`, `npm install`, and a generated consumer probe importing `agent-realm/dist/src/contract/validate.js`, `agent-realm/dist/src/host/runtimes.js`, and `agent-realm/dist/src/host/manifest.js`. `realm-harness-gate.mjs` runs `node --test` on `dist/test/quality/realm-e2e.test.js` and `dist/test/quality/realm-perf.test.js`. Both digest verifiers invoke `podman` via `execFileSync` with a 120000 ms timeout and read defaults under `sandbox/`.

## Review notes

Check hardcoded counts and literals when related code changes: 19 tools in `EXPECTED_ANNOTATIONS`, 23 hosts in the `pack-smoke.mjs` probe, `LINE_LIMIT`, `ALLOWED_REGISTRY_HOST`, protocol versions `2025-06-18`/`2026-07-28`, error code `-32022`, and digest regexes. In `live-evidence-gate.mjs`, check the audit-skip branch: a missing audit is skipped only when `STATE.md` yields a non-empty status other than `completed`, `auditSkipped` suppresses staleness only for `audit-status` waivers, and receipt condition (d) is silently not evaluated when no receipt is supplied or present. In `mcp-smoke.mjs`, check that `checkEras` still receives replies for ids 1–7 and that the failed-boot branch requires marker code to equal the first `CODE:` token on stderr. In the digest verifiers, check `isAbsentFile` matching and container-cleanup paths, since copy failures other than an absent file become `ImageReadError`/`DesktopImageReadError` with exit 2.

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
