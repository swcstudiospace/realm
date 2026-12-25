<!-- openwiki:v1 {"module":".github","sourcesHash":"e61bc8dd60948f68e6bd107974ca8f9e914cb4f0f469855816d1e02b041e2d9b","sourceSha":"89ba8522d43b64ddefbd2de590fdec3e524dc7bb","sources":[".github/dependabot.yml",".github/workflows/bazel.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This directory configures Dependabot version updates and GitHub Actions workflows for building, testing, releasing, publishing documentation, and scheduled checks.

## Interface

- `.github/dependabot.yml` defines weekly version updates for `github-actions` at `/`, `npm` at `/`, and `npm` at `/site`, with grouped updates and an ignore rule for major `@​types/node` updates in the root `npm` entry.
- `.github/workflows/bazel.yml` runs on pull requests, pushes to `main`, and `workflow_dispatch`; its `bazel` job builds and tests with Bazel.
- `.github/workflows/breaking-change-guard.yml` runs on pull requests to `main` for `opened`, `synchronize`, `reopened`, and `edited`; its `guard` job runs `scripts/check/breaking-change-guard.mjs --enforce`.
- `.github/workflows/ci.yml` runs on pushes and pull requests to `main` and on `workflow_dispatch`; its jobs are `verify`, `site`, `audit`, `breaking-guard`, `build`, and `publish`.
- `.github/workflows/containment.yml` runs weekly on schedule and on `workflow_dispatch`; its `containment` job runs one compiled containment test file.
- `.github/workflows/muse-review.yml` runs on pull requests for `opened`, `synchronize`, and `reopened`, and on `workflow_dispatch` with `pr_number` and optional `head_ref`, `head_sha`, and `head_author` inputs; its `muse-review` job resolves the pull request and runs `.muse-reviewer/src/ship/muse-ci.ts`.
- `.github/workflows/mutation.yml` runs weekly on schedule and on `workflow_dispatch`; its `mutation` job runs `scripts/mutation/run.mjs`.
- `.github/workflows/nightly-stress.yml` runs nightly on schedule and on `workflow_dispatch`; its `reconcile-stress` job runs two compiled reconcile-stress test files.
- `.github/workflows/openwiki.yml` runs on pushes to `main` and on `workflow_dispatch` with optional `max_pages`; its `build` job produces the `openwiki` artifact and its `publish` job pushes to the `openwiki` branch.
- `.github/workflows/pages.yml` runs only on `workflow_dispatch` with optional `source_ref` and `source_sha`; its `build` job uploads a Pages artifact and its `deploy` job deploys it.
- `.github/workflows/recovery-drill.yml` runs weekly on schedule and on `workflow_dispatch`; its `recovery-drill` job runs two compiled test files and uploads `recovery-drill-receipt.json`.
- `.github/workflows/rollback.yml` runs only on `workflow_dispatch` with required `tag` and `docs_tag`; its `rollback` job edits a release and dispatches `.github/workflows/pages.yml`.
- `.github/workflows/sandbox-image.yml` runs on pull requests touching `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, or itself, and on `workflow_dispatch`; its `build-smoke` job builds and smokes a sandbox image.

## Contracts

- Most top-level workflows set `permissions: contents: read`; `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` set top-level `permissions: {}` and declare permissions per job.
- Several pull-request jobs are skipped for fork pull requests by comparing `github.event.pull_request.head.repo.full_name` with `github.repository`, including jobs in `.github/workflows/bazel.yml`, `.github/workflows/breaking-change-guard.yml`, `.github/workflows/ci.yml`, and `.github/workflows/muse-review.yml`.
- Many checkout steps use `persist-credentials: false`.
- `.github/workflows/bazel.yml` fails if `user.bazelrc` exists as a file or symlink, and fails if `bazel mod deps --lockfile_mode=update` leaves `MODULE.bazel.lock` changed.
- In `.github/workflows/ci.yml`, `build` runs only for pushes to `refs/heads/main` when `verify`, `site`, and `audit` succeeded and `breaking-guard` did not fail or cancel; `publish` runs only after a successful `build` on a push to `main`.
- The release steps in `.github/workflows/ci.yml` accept release tags matching `^v0\.[0-9]+\.[0-9]+$` in the shown shell checks, require expected assets named `agent-realm-<​version>.tgz`, `SHA256SUMS`, and `agent-realm-<​version>.cdx.json`, and exit with an error for draft, missing, or incomplete releases in the paths that check completeness.
- `.github/workflows/pages.yml` rejects a non-default-branch ref, rejects `source_ref` values not matching `^v[0-9]+\.[0-9]+\.[0-9]+$`, rejects `source_sha` values not matching `^[0-9a-f]{40}$`, and requires `source_ref` and `source_sha` to be supplied together or both empty.
- `.github/workflows/rollback.yml` rejects `tag` and `docs_tag` values not matching `^v[0-9]+\.[0-9]+\.[0-9]+$` and rejects equal values for those inputs.
- `.github/workflows/openwiki.yml` runs its `build` job only when `github.ref` is `refs/heads/main`, and runs `publish` only when the build output `publishable` is `true`.

## Connections

- Workflows invoke repository scripts including `scripts/check/breaking-change-guard.mjs`, `scripts/docs/sync-site.mjs`, `scripts/release/next-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/assets.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/mutation/run.mjs`, and `scripts/image/build-image.mjs`.
- Workflows use pinned action references for `actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `actions/download-artifact`, `actions/configure-pages`, `actions/upload-pages-artifact`, `actions/deploy-pages`, `bazel-contrib/setup-bazel`, `actions/attest-build-provenance`, `oven-sh/setup-bun`, and `actions/setup-python` where those steps appear.
- `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml` fetch external material at pinned references: a second checkout of `swcstudiospace/ultrathink`, a fetch of a pinned commit from that repository, and a Muse binary whose manifest hash is compared with `MUSE_SHA256`.
- Jobs run `npm ci`, `npm run build`, test scripts, `bazel build //... --config=ci`, `bazel test //... --config=ci`, `gh api`, `gh release`, `gh workflow run`, `git` operations, and `podman` in the files where those commands appear.

## Review notes

- Check any change to `permissions`, job-level `if` conditions, `concurrency`, `persist-credentials`, action pins, and artifact names or paths, because the shown workflows rely on those exact values to route work between jobs.
- Check release-related edits against both the `build` and `publish` jobs in `.github/workflows/ci.yml`, especially tag patterns, `plan.txt` fields, expected asset names, milestone handling, changelog comparison, tag reuse checks, and the atomic push step.
- Check input handling in `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` together, because `rollback` passes `source_ref` and `source_sha` to `pages`, and both files validate tag and SHA formats.
- Check secret and token usage in `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`, including steps that write credential files, remove credential files, exclude reviewer artifacts from git status, or run code from a second checkout.
- Check trigger changes for schedule-only workflows in `.github/workflows/containment.yml`, `.github/workflows/mutation.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml`, because none of them defines a pull-request or push trigger in the shown source.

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
