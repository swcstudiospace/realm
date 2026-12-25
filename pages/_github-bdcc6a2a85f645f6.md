<!-- openwiki:v1 {"module":".github","sourcesHash":"d17469577414a6e6d7c327142841f70b8c6b63e97ced3decbc4d73996a25557d","sourceSha":"2fa7fe919251bb4a46c270869b93c63cbbd6b254","sources":[".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures Dependabot version updates and the GitHub Actions workflows that build, test, review, release, publish, and periodically exercise the repository.

## Interface

- `.github/dependabot.yml` defines weekly version-update entries for `github-actions` at `/`, `npm` at `/`, and `npm` at `/site`, with grouped updates and commit-message prefixes.
- `.github/workflows/ci.yml` is named `CI`; it runs on pushes and pull requests to `main` and on `workflow_dispatch`, with jobs `verify`, `site`, `audit`, `breaking-guard`, `build`, and `publish`.
- `.github/workflows/bazel.yml` is named `Bazel`; it runs on pull requests without a branch filter, pushes to `main`, and `workflow_dispatch`, with one job `bazel`.
- `.github/workflows/breaking-change-guard.yml` is named `Breaking change guard`; it runs on `opened`, `synchronize`, `reopened`, and `edited` pull requests targeting `main`, with one job `guard`.
- `.github/workflows/muse-review.yml` is named `Muse Review`; it runs on `opened`, `synchronize`, and `reopened` pull requests and on `workflow_dispatch` inputs `pr_number`, `head_ref`, `head_sha`, and `head_author`.
- `.github/workflows/openwiki.yml` is named `OpenWiki`; it runs on pushes to `main` and on `workflow_dispatch` input `max_pages`, with jobs `build` and `publish`.
- `.github/workflows/pages.yml` is named `Pages`; it is `workflow_dispatch`-only with inputs `source_ref` and `source_sha`, with jobs `build` and `deploy`.
- `.github/workflows/rollback.yml` is named `Rollback`; it is `workflow_dispatch`-only with required inputs `tag` and `docs_tag`.
- `.github/workflows/containment.yml`, `.github/workflows/mutation.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml` are schedule-and-dispatch workflows with single jobs `containment`, `mutation`, `reconcile-stress`, and `recovery-drill`.
- `.github/workflows/sandbox-image.yml` is named `Sandbox image`; it runs on pull requests touching `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, or itself, and on `workflow_dispatch`.

## Contracts

- Most top-level workflows set `permissions: contents: read` or `permissions: {}` and declare narrower or wider job-level grants where shown; `.github/workflows/ci.yml` grants its `publish` job `contents: write`, `actions: write`, `attestations: write`, and an `id-token` entry shown as `[redacted]`.
- Several pull-request jobs use the condition `github.event.pull_request.head.repo.full_name == github.repository`, including jobs in `.github/workflows/bazel.yml`, `.github/workflows/ci.yml`, `.github/workflows/breaking-change-guard.yml`, `.github/workflows/muse-review.yml`, and `.github/workflows/sandbox-image.yml`; where present, a mismatched head repository skips the job.
- Checkouts shown use `persist-credentials: false` except where no such input is shown.
- `.github/workflows/bazel.yml` fails if `user.bazelrc` exists as a file or symlink, runs `bazel mod deps --lockfile_mode=update`, and fails if `MODULE.bazel.lock` then differs according to `git status --porcelain`.
- `.github/workflows/ci.yml` runs `npm ci`, typecheck, lint, unit tests, coverage on the Node `22.x` matrix leg only, integration tests, script tests, docs and gate checks, build, and pack and MCP smoke steps in `verify`; its `build` job accepts a `needs.breaking-guard` result that is neither `failure` nor `cancelled` while requiring `verify`, `site`, and `audit` to be `success`, and its `publish` job revalidates the plan file, tag shape `^v0\.[0-9]+\.[0-9]+$` in the shown release code, date shape, asset names `agent-realm-${version}.tgz`, `SHA256SUMS`, and `agent-realm-${version}.cdx.json`, changelog equality with the tarball, and tag ancestry before pushing.
- `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` reject tag inputs not matching `^v[0-9]+\.[0-9]+\.[0-9]+$`, reject a `source_sha` that is not 40 lowercase hex characters, require `source_ref` and `source_sha` together, and require the resolved commit to lie on the default branch before checkout or dispatch uses it.
- `.github/workflows/muse-review.yml` compares the fetched Muse manifest entry's SHA-256 with the pinned `MUSE_SHA256` value and runs `sha256sum -c` before installing the binary; `.github/workflows/openwiki.yml` repeats the same version and hash values in its own install step.
- `.github/workflows/openwiki.yml` marks its build publishable only for exit statuses `0` or `1` from the wiki CLI, and its `publish` job has no checkout step shown.

## Connections

- Workflows invoke repository files including `scripts/check/breaking-change-guard.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/release/next-version.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/assets.mjs`, `scripts/docs/sync-site.mjs`, `scripts/mutation/run.mjs`, `scripts/image/build-image.mjs`, and `scripts/image/smoke-toolchains.mjs`, plus compiled tests under `dist/test/`.
- Third-party actions are referenced by full commit SHA in the shown `uses:` lines, including `actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `actions/download-artifact`, `actions/configure-pages`, `actions/upload-pages-artifact`, `actions/deploy-pages`, `bazel-contrib/setup-bazel`, `oven-sh/setup-bun`, `actions/setup-python`, and `actions/attest-build-provenance`.
- `.github/workflows/muse-review.yml` checks out `swcstudiospace/ultrathink` at the `REVIEWER_REF` value shown in the file and runs `.muse-reviewer/src/ship/muse-ci.ts`; `.github/workflows/openwiki.yml` fetches commit `cadc01fe66a4639ad4e84a52a565c769e1e61757` from `[link removed]` and runs `src/wiki/cli.ts` from that checkout.
- Runner selection in several jobs reads `vars.CI_RUNNER`, and `.github/workflows/openwiki.yml` reads `vars.CI_REVIEW_RUNNER`; jobs also read secrets and variables including `MUSE_AUTH_JSON`, `MUSE_OAUTH_TOKEN`, `QWEN_AUTH_JSON`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `SUBSTRATE_URL`, `SUBSTRATE_TOKEN`, and `MUSE_PANEL_SECRET` where shown.

## Review notes

- Check any change to `permissions`, job `if:` conditions, `concurrency`, or `persist-credentials` against every other workflow, because the same patterns recur across files.
- Check pinned action SHAs, `MUSE_VERSION`/`MUSE_SHA256`, `REVIEWER_REF`, and the OpenWiki generator SHA for consistency where the same values appear in more than one file.
- In `.github/workflows/ci.yml`, check the duplicated `release_lookup` and `missing_assets` shell functions and the asset-name lists across the `build` and `publish` jobs together; a change in one copy is not automatically present in the others.
- Check tag-format assumptions per file: the release code in `.github/workflows/ci.yml` uses `v0.` patterns, while `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` accept any numeric major version.
- Check the runner expression copied into `.github/workflows/ci.yml`, `.github/workflows/containment.yml`, `.github/workflows/mutation.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml` as a unit, including the `[`, `,`, and space tests on `vars.CI_RUNNER`.

<!-- openwiki:generated -->

## Files

- `.github/dependabot.yml`
- `.github/workflows/bazel.yml`
- `.github/workflows/breaking-change-guard.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/containment.yml`
- `.github/workflows/muse-review.yml`
- `.github/workflows/mutation.yml`
- `.github/workflows/nightly-stress.yml`
- `.github/workflows/openwiki.yml`
- `.github/workflows/pages.yml`
- `.github/workflows/recovery-drill.yml`
- `.github/workflows/rollback.yml`
- `.github/workflows/sandbox-image.yml`
