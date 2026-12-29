<!-- openwiki:v1 {"module":".github","sourcesHash":"5e8895f8b6bb0f447cd37a168bd405d0c9dc36ab401a97b1fe4aeb12f19d57f3","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":[".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures Dependabot version updates and the GitHub Actions workflows that build, test, release, deploy, review, and periodically check this repository.

## Interface

- `.github/dependabot.yml` defines weekly updates for `github-actions` at `/` and for `npm` at `/` and `/site`, with commit prefixes, grouping, and an `ignore` entry for major `@​types/node` updates at `/`.
- `.github/workflows/ci.yml` is `CI`, triggered by pushes to `main`, any pull request, and `workflow_dispatch`; its jobs are `verify`, `site`, `audit`, `dependency-review`, `breaking-guard`, `build`, and `publish`.
- `.github/workflows/bazel.yml` is `Bazel`, triggered by pull requests, pushes to `main`, and `workflow_dispatch`; it has one `bazel` job.
- `.github/workflows/breaking-change-guard.yml` is `Breaking change guard`, triggered by pull requests to `main` on `opened`, `synchronize`, `reopened`, and `edited`; it has one `guard` job.
- `.github/workflows/codeql.yml` is `CodeQL`, triggered by pushes to `main`, pull requests, and a Monday cron schedule; it has one `analyze` job over `javascript-typescript` and `c-cpp`.
- `.github/workflows/muse-review.yml` is `Muse Review`, triggered by pull requests on `opened`, `synchronize`, and `reopened`, and by `workflow_dispatch` with `pr_number`, `head_ref`, `head_sha`, and `head_author` inputs; it has one `muse-review` job.
- `.github/workflows/pages.yml` is `Pages`, triggered only by `workflow_dispatch` with optional paired `source_ref` and `source_sha` inputs; its jobs are `build` and `deploy`. `.github/workflows/rollback.yml` is `Rollback`, triggered only by `workflow_dispatch` with required `tag` and `docs_tag` inputs; it has one `rollback` job.
- `.github/workflows/openwiki.yml` is `OpenWiki`, triggered by pushes to `main` and `workflow_dispatch` with an optional `max_pages` input defaulting to `30`; its jobs are `build` and `publish`.
- Scheduled or manual-only workflows are `.github/workflows/containment.yml` (`containment`), `.github/workflows/mutation.yml` (`mutation`), `.github/workflows/nightly-stress.yml` (`reconcile-stress`), and `.github/workflows/recovery-drill.yml` (`recovery-drill`).
- `.github/workflows/sandbox-image.yml` is `Sandbox image`, triggered by pull requests touching `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, or itself, and by `workflow_dispatch`; it has one `build-smoke` job.

## Contracts

- Most workflows set top-level `permissions: contents: read` and check out with `persist-credentials: false`; `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` instead set workflow-level `permissions: {}` and declare grants per job.
- Several jobs skip fork pull requests by comparing `github.event.pull_request.head.repo.full_name` with `github.repository`; `.github/workflows/ci.yml` applies this to `verify`, `site`, and `audit`, requires the same condition for `dependency-review` and `breaking-guard`, and `.github/workflows/muse-review.yml` also excludes `dependabot[bot]` pull requests.
- `.github/workflows/ci.yml` runs `verify` on Node `22.x` and `24.x` with `fail-fast: false`; the `22.x` leg runs `scripts/check/coverage.mjs` and other legs run `scripts/check/run-tests.mjs`. Its `build` job requires `verify`, `site`, and `audit` to succeed and accepts `breaking-guard` only when it is neither `failure` nor `cancelled`. Its `publish` job runs only for a successful `build` on a push to `main`.
- In `.github/workflows/ci.yml`, release tags must match `^v0\.[0-9]+\.[0-9]+$`; a `normal` release fails if the target tag exists without a published release containing `agent-realm-<​version>.tgz`, `SHA256SUMS`, and `agent-realm-<​version>.cdx.json`, or if the build plan and publish recomputation disagree, or if the regenerated `CHANGELOG.md` differs byte-for-byte from the packed copy.
- `.github/workflows/bazel.yml` fails if `user.bazelrc` exists as a file or symlink, and fails if `bazel mod deps --lockfile_mode=update` leaves `MODULE.bazel.lock` changed.
- `.github/workflows/pages.yml` fails if it is not running from the default branch, if only one of `source_ref` and `source_sha` is given, if the tag regex or 40-hex SHA regex fails, if the tag does not resolve to the supplied SHA, if the release is not published, or if the SHA is not an ancestor of the default branch. `.github/workflows/rollback.yml` fails on non-semver tags, on `docs_tag` equal to `tag`, and when the known-good tag is missing, off the default branch, or not a published release.

## Connections

- Workflows invoke repository scripts including `scripts/check/breaking-change-guard.mjs`, `scripts/check/coverage.mjs`, `scripts/check/run-tests.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/release/next-version.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/assets.mjs`, `scripts/docs/sync-site.mjs`, `scripts/mutation/run.mjs`, and `scripts/image/build-image.mjs` and `scripts/image/smoke-toolchains.mjs`.
- Actions are pinned by full commit SHA, including `actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `actions/download-artifact`, `github/codeql-action/init`, `github/codeql-action/analyze`, `bazel-contrib/setup-bazel`, `actions/dependency-review-action`, `actions/configure-pages`, `actions/upload-pages-artifact`, `actions/deploy-pages`, `actions/attest-build-provenance`, `oven-sh/setup-bun`, and `actions/setup-python`.
- `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` depend on a pinned commit of `swcstudiospace/ultrathink`, a pinned Muse binary version and SHA256 from a manifest URL, and secrets and variables including `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `QWEN_AUTH_JSON`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, and `DEEPSEEK_API_KEY`.
- Several workflows select runners through the `CI_RUNNER` or `CI_REVIEW_RUNNER` variables, falling back to `ubuntu-24.04`, `ubuntu-26.04`, or `ubuntu-latest` depending on the workflow.

## Review notes

- Check any change to `permissions`, `persist-credentials`, fork-skip conditions, or concurrency groups, especially in `.github/workflows/ci.yml`, `.github/workflows/muse-review.yml`, `.github/workflows/openwiki.yml`, and `.github/workflows/rollback.yml`, which contain the jobs holding `contents: write`, `checks: write`, `pull-requests: write`, `actions: write`, `attestations: write`, or `pages: write`.
- Check that duplicated release-lookup and asset-list logic in `.github/workflows/ci.yml` stays consistent across the `build` and `publish` jobs, and that tag, SHA, and date validation is not weakened in `.github/workflows/pages.yml` or `.github/workflows/rollback.yml`.
- Check pinned action SHAs, `REVIEWER_REF`, and the Muse version and hash together; `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` carry copies of the Muse pin.
- Check runner-selection expressions and trigger changes, since several jobs change behaviour by event type and ref.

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
