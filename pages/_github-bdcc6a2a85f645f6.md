<!-- openwiki:v1 {"module":".github","sourcesHash":"b920580074c2bd8e8f2679a3ad21f81fef3822c95bc80ed92b7139487d740f14","sourceSha":"9691d9a8a98ba2dd0360e823a7efa2a655dbd798","sources":[".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/codeql.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase defines GitHub automation for dependency updates, CI gating, releases, reviews, scheduled tests, and deployment of documentation and wiki content.

## Interface

- `.github/dependabot.yml` configures weekly version updates for `github-actions` at `/`, `npm` at `/`, and `npm` at `/site`, with grouped updates and commit-message prefixes.
- `.github/workflows/ci.yml` is triggered by pushes to `main`, any pull request, and manual dispatch; its jobs are `verify`, `site`, `audit`, `dependency-review`, `breaking-guard`, `build`, and `publish`.
- `.github/workflows/bazel.yml` runs on pull requests, pushes to `main`, and manual dispatch, executing Bazel build and test for `//...`.
- `.github/workflows/breaking-change-guard.yml` runs on pull requests to `main` and executes `node scripts/check/breaking-change-guard.mjs --enforce`.
- `.github/workflows/codeql.yml` runs on pushes to `main`, pull requests, and a Monday schedule, analysing `javascript-typescript` and `c-cpp`.
- `.github/workflows/muse-review.yml` runs on pull requests and manual dispatch with `pr_number`, `head_ref`, `head_sha`, and `head_author` inputs; it resolves PR coordinates, then runs `.muse-reviewer/src/ship/muse-ci.ts`.
- `.github/workflows/openwiki.yml` runs on pushes to `main` and manual dispatch with `max_pages`; its `build` job outputs `publishable` and its `publish` job consumes that output.
- `.github/workflows/pages.yml` is manual-dispatch only, with paired `source_ref` and `source_sha` inputs; `.github/workflows/rollback.yml` is manual-dispatch only, with required `tag` and `docs_tag` inputs, and dispatches `pages.yml`.
- `.github/workflows/containment.yml`, `.github/workflows/mutation.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml` are scheduled plus manual-dispatch workflows running, respectively, the containment escape suite, `scripts/mutation/run.mjs`, reconcile-stress tests, and checkpoint-sabotage plus reboot-drill tests.
- `.github/workflows/sandbox-image.yml` runs on pull requests touching `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, or itself, and on manual dispatch.

## Contracts

- Most workflows set top-level `permissions: contents: read`; exceptions visible in the sources include `publish` in `.github/workflows/ci.yml` holding `contents: write`, `actions: write`, `id-token: [redacted], and `attestations: write`, `muse-review` holding job-level write permissions, `publish` in `.github/workflows/openwiki.yml` holding `contents: write`, and `rollback` holding `contents: write` and `actions: write`.
- Many jobs skip fork pull requests via `github.event.pull_request.head.repo.full_name == github.repository`; `.github/workflows/muse-review.yml` additionally skips `dependabot[bot]` on pull-request events.
- `.github/workflows/bazel.yml` exits 1 if `user.bazelrc` exists or is a symlink, and exits 1 if `bazel mod deps --lockfile_mode=update` leaves `MODULE.bazel.lock` changed.
- In `.github/workflows/ci.yml`, `verify` runs on Node `22.x` and `24.x`; the `22.x` leg runs `node scripts/check/coverage.mjs` and the other leg runs the compiled test suite. `build` runs only for pushes to `main` when `verify`, `site`, and `audit` succeeded and `breaking-guard` was neither `failure` nor `cancelled`; `publish` runs only when `build` succeeded on a push to `main`.
- Release steps in `.github/workflows/ci.yml` validate tags against `^v0\.[0-9]+\.[0-9]+$`, compare regenerated `CHANGELOG.md` with the packed tarball via `cmp -s`, check milestone tags are ancestors of `origin/main`, and push `main` and the tag with `git push --atomic`.
- `.github/workflows/pages.yml` exits 1 unless it runs from the default branch, `source_ref` and `source_sha` are both empty or both set, the tag resolves to the supplied SHA, the release is published, and the SHA is an ancestor of the default branch. `.github/workflows/rollback.yml` exits 1 if either tag fails `^v[0-9]+\.[0-9]+\.[0-9]+$`, if the tags are equal, if `docs_tag` is not on the default branch, or if its release is not published.
- `.github/workflows/openwiki.yml` sets `publishable=true` only when the generator exit status is 0 or 1, and its `publish` job runs only when that output is `true` and the run was not cancelled.

## Connections

- Workflows invoke repository scripts including `scripts/check/breaking-change-guard.mjs`, `scripts/check/coverage.mjs`, `scripts/check/run-tests.mjs`, `scripts/release/next-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/assets.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/docs/sync-site.mjs`, `scripts/mutation/run.mjs`, and `scripts/image/build-image.mjs`.
- Actions are pinned to full SHAs, including `actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `actions/download-artifact`, `github/codeql-action/*`, and `actions/attest-build-provenance`.
- `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` download a Muse binary using pinned `MUSE_VERSION` and `MUSE_SHA256` values, and read secrets including `MUSE_AUTH_JSON`; `muse-review` also reads `REVIEWER_REF` pinned to a 40-hex commit and checks out `swcstudiospace/ultrathink`, plus the default branch's `.github/tools/qwen-cli`.
- Several workflows select runners from `vars.CI_RUNNER`, falling back to `ubuntu-24.04` (or `ubuntu-26.04` in `.github/workflows/containment.yml`) when the value is unset or contains `[`, `,`, or a space; `.github/workflows/openwiki.yml` uses `vars.CI_REVIEW_RUNNER` with fallback `ubuntu-latest`.

## Review notes

- Check any change to `permissions`, job-level `if` conditions, or `persist-credentials` against the existing per-job grants and fork/Dependabot skips.
- Check that event-derived values reach shells through `env` rather than direct interpolation, as in the PR-resolution, release-plan, Pages, and rollback steps.
- Check pinned action SHAs, `REVIEWER_REF`, and the Muse `MUSE_VERSION`/`MUSE_SHA256` pair are updated together where the same values appear in multiple workflows.
- Check tag-format differences: release logic in `.github/workflows/ci.yml` requires `v0.x.y`, while `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` accept any `v<​major>.<​minor>.<​patch>`.
- Check artifact handoffs (`release-files`, `milestone-files`, `openwiki`) keep their `if-no-files-found`, output names, and plan fields (`action`, `tag`, `version`, `previousTag`, `date`) consistent between producing and consuming jobs.
- Check `concurrency` changes, especially `cancel-in-progress: false` and `queue: max` on release, Pages, rollback, and OpenWiki paths.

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
