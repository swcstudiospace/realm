<!-- openwiki:v1 {"module":".github","sourcesHash":"3875e7ee90132f66f09e46586d2521e63772a343933985830ffcb7ec78e975b6","sourceSha":"0dad9e1264ae17fca21009d2324768140eeb3802","sources":[".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module is the repository's GitHub automation: Dependabot version updates and Actions workflows for verification, release, review, documentation, and scheduled test lanes.

## Interface

- `.github/dependabot.yml` (version 2): weekly `github-actions` updates at `/`, weekly `npm` updates at `/` and `/site`. Root `npm` groups development `minor`/`patch` updates as `dev-tooling` and ignores `@​types/node` major updates.
- `.github/workflows/ci.yml`: triggered by pushes to `main`, all pull requests, and `workflow_dispatch`. Its jobs are `verify`, `site`, `audit`, `dependency-review`, `breaking-guard`, `build`, and `publish`.
- `.github/workflows/bazel.yml`: pull requests, pushes to `main`, and manual dispatch; runs one `bazel` job.
- `.github/workflows/breaking-change-guard.yml`: pull requests to `main` on `opened`, `synchronize`, `reopened`, and `edited`.
- `.github/workflows/codeql.yml`: pushes to `main`, pull requests, and a Monday schedule, with `javascript-typescript` and `c-cpp` matrix legs.
- `.github/workflows/muse-review.yml`: pull requests on `opened`, `synchronize`, `reopened`, plus manual dispatch with `pr_number` and optional `head_ref`, `head_sha`, and `head_author` inputs.
- `.github/workflows/openwiki.yml`: pushes to `main` and manual dispatch with `max_pages` (default `"30"`); jobs are `build` and `publish`.
- `.github/workflows/pages.yml`: manual dispatch only, with optional paired `source_ref`/`source_sha` inputs; jobs are `build` and `deploy`.
- `.github/workflows/rollback.yml`: manual dispatch only, requiring `tag` and `docs_tag`.
- Scheduled/manual-only lanes: `.github/workflows/containment.yml`, `.github/workflows/mutation.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml`.
- `.github/workflows/sandbox-image.yml`: pull requests touching `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, or itself, plus manual dispatch.

## Contracts

- Most workflows default to `permissions: contents: read` and check out with `persist-credentials: false`. Write grants are job-scoped: `publish` in `.github/workflows/ci.yml`, the review job in `.github/workflows/muse-review.yml`, `publish` in `.github/workflows/openwiki.yml`, `deploy` in `.github/workflows/pages.yml`, and `rollback` in `.github/workflows/rollback.yml`.
- Pull-request jobs in `.github/workflows/ci.yml`, `.github/workflows/bazel.yml`, `.github/workflows/codeql.yml`, and `.github/workflows/sandbox-image.yml` skip fork pull requests by comparing `head.repo.full_name` to `github.repository`. The same comparison gates `.github/workflows/breaking-change-guard.yml`; `.github/workflows/muse-review.yml` also skips `dependabot[bot]` pull-request events.
- Third-party actions are referenced by full commit SHA throughout the workflows shown.
- `.github/workflows/bazel.yml` exits 1 if `user.bazelrc` exists as a file or symlink, and exits 1 if `bazel mod deps --lockfile_mode=update` leaves `MODULE.bazel.lock` dirty.
- In `.github/workflows/ci.yml`, `build` runs only on pushes to `main` when `verify`, `site`, and `audit` succeeded and `breaking-guard` was not `failure` or `cancelled`. `build` holds only `contents: read`; `publish` re-reads the uploaded `plan.txt`, rejects actions other than `normal|skip|superseded`, validates tag format `^v0\.[0-9]+\.[0-9]+$` and date format for `normal`, compares recomputed values from `scripts/release/next-version.mjs` against the plan, and byte-compares the regenerated `CHANGELOG.md` against the tarball's copy before pushing. The push step uses `git push --atomic` for `HEAD:refs/heads/main` and the tag together.
- Release and milestone releases in `.github/workflows/ci.yml` are created as drafts, uploaded with the expected asset list (`agent-realm-<​version>.tgz`, `SHA256SUMS`, `agent-realm-<​version>.cdx.json`), re-checked for missing assets, and only then set to non-draft. A published release missing any expected asset exits 1.
- `.github/workflows/pages.yml` exits 1 unless run from the default branch, unless `source_ref` matches `^v[0-9]+\.[0-9]+\.[0-9]+$` and `source_sha` matches `^[0-9a-f]{40}$` when present, and unless both inputs are given together. It resolves the tag through the GitHub API, requires the peeled commit to equal `source_sha`, requires a published (non-draft, non-prerelease) release, and requires the SHA to be an ancestor of the default branch. `.github/workflows/rollback.yml` applies the analogous tag, ancestry, and published-release checks before calling `gh release edit --prerelease` and dispatching `.github/workflows/pages.yml`.
- `.github/workflows/muse-review.yml` resolves any missing PR coordinates via `gh pr view` and exits 1 if number, ref, SHA, or author remain empty. It verifies the downloaded Muse artifact's SHA-256 against the pinned `MUSE_SHA256` before installation, and materializes `MUSE_AUTH_JSON` at mode `0600` with a `muse usage` preflight that exits 1 on failure.
- `.github/workflows/openwiki.yml` sets `publishable=true` only when the generator exit status is 0 or 1, and `publish` runs only when that output is `true`.

## Connections

- Repository scripts invoked: `scripts/check/breaking-change-guard.mjs`, `scripts/check/coverage.mjs`, `scripts/check/run-tests.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/docs/sync-site.mjs`, `scripts/release/next-version.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/assets.mjs`, `scripts/mutation/run.mjs`, `scripts/image/build-image.mjs`, and `scripts/image/smoke-toolchains.mjs`, plus `npm run` scripts (`typecheck`, `lint`, `build`, `check:docs`, `check:gates`, `check:pack`, `check:mcp`) whose definitions are not shown here.
- Runtimes and tools: Node.js 22.x/24.x, Bazel via `bazel-contrib/setup-bazel`, Bun 1.4.0, Python 3.10, Podman, and the `gh` CLI against the GitHub API.
- External source checkouts at pinned commits: `swcstudiospace/ultrathink` in `.github/workflows/muse-review.yml` (`REVIEWER_REF`) and `.github/workflows/openwiki.yml` (generator SHA `cadc01fe66a4639ad4e84a52a565c769e1e61757`).
- Configuration inputs: `vars.CI_RUNNER`, `vars.CI_REVIEW_RUNNER`, `vars.ULTRATHINK_OPENROUTER_MODEL`, `vars.ULTRATHINK_CLAUDE_REVIEW_MODEL`, `vars.ULTRATHINK_DEEPSEEK_REVIEW_MODEL`, and secrets including `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `QWEN_AUTH_JSON`, and `OPENROUTER_API_KEY`.

## Review notes

- Check any change to `if:` fork guards, `permissions:` blocks, or `persist-credentials` settings, especially in jobs that run pull-request code.
- Check that action pins remain full SHAs and that duplicated pins stay in sync: the Muse `MUSE_VERSION`/`MUSE_SHA256` pair appears in both `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`.
- In `.github/workflows/ci.yml`, re-check the `needs`/`always()` condition on `build`, the duplicated `release_lookup`/`missing_assets` shell functions in `build` and `publish`, and the expected-asset lists, which must change together.
- Note the tag-format difference: release logic accepts only `^v0\.[0-9]+\.[0-9]+$`, while `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` accept any `^v[0-9]+\.[0-9]+\.[0-9]+$`.
- Check the runner-selection expression when editing it: it falls back to `ubuntu-24.04` (or `ubuntu-26.04` in `.github/workflows/containment.yml`) when `CI_RUNNER` is unset or contains `[`, `,`, or a space.
- Verify artifact names and paths (`release-files`, `milestone-files`, `openwiki`) still match between uploading and downloading jobs.

<!-- openwiki:generated -->

## Files

- `.github/dependabot.yml`
- `.github/workflows/bazel.yml`
- `.github/workflows/breaking-change-guard.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/codeql.yml`
- `.github/workflows/containment.yml`
- `.github/workflows/muse-review.yml`
- `.github/workflows/mutation.yml`
- `.github/workflows/nightly-stress.yml`
- `.github/workflows/openwiki.yml`
- `.github/workflows/pages.yml`
- `.github/workflows/recovery-drill.yml`
- `.github/workflows/rollback.yml`
- `.github/workflows/sandbox-image.yml`
