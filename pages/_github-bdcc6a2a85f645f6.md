<!-- openwiki:v1 {"module":".github","sourcesHash":"50d91b517e98a4061f2f4a44d33faa36bc91829a8e108cf82aed7054a1abc020","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":[".github/dependabot.yml",".github/workflows/breaking-change-guard.yml",".github/workflows/ci.yml",".github/workflows/containment.yml",".github/workflows/muse-review.yml",".github/workflows/mutation.yml",".github/workflows/nightly-stress.yml",".github/workflows/openwiki.yml",".github/workflows/pages.yml",".github/workflows/recovery-drill.yml",".github/workflows/rollback.yml",".github/workflows/sandbox-image.yml"]} -->
# .github

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase configures GitHub-hosted automation for pull-request gating, releases, scheduled test suites, documentation publishing, rollback, and dependency updates.

## Interface

- `.github/dependabot.yml` declares `version: 2` and three weekly update entries: `github-actions` at `/`, `npm` at `/`, and `npm` at `/site`, with commit prefixes `ci` or `build` and grouped updates.
- `.github/workflows/breaking-change-guard.yml` exports workflow `Breaking change guard`, triggered by `pull_request` to `main` on `opened`, `synchronize`, `reopened`, and `edited`.
- `.github/workflows/ci.yml` exports workflow `CI`, triggered by `push` and `pull_request` to `main` and by `workflow_dispatch`; its jobs are `verify`, `site`, `audit`, `breaking-guard`, `build`, and `publish`, and `build` outputs `milestone_tag`.
- `.github/workflows/containment.yml` exports workflow `Containment`, triggered by cron `17 5 * * 1` and `workflow_dispatch`, with job `containment`.
- `.github/workflows/muse-review.yml` exports workflow `Muse Review`, triggered by `pull_request` on `opened`, `synchronize`, `reopened`, and by `workflow_dispatch` with inputs `pr_number`, `head_ref`, `head_sha`, and `head_author`; its `pr` step outputs `number`, `ref`, `sha`, and `author`.
- `.github/workflows/mutation.yml` exports workflow `Mutation`, triggered by cron `0 6 * * 1` and `workflow_dispatch`.
- `.github/workflows/nightly-stress.yml` exports workflow `Nightly stress`, triggered by cron `0 3 * * *` and `workflow_dispatch`.
- `.github/workflows/openwiki.yml` exports workflow `OpenWiki`, triggered by `push` to `main` and `workflow_dispatch` with input `max_pages`; `build` outputs `publishable`, consumed by `publish`.
- `.github/workflows/pages.yml` exports workflow `Pages`, triggered only by `workflow_dispatch` with inputs `source_ref` and `source_sha`; its `source` step outputs `ref`, consumed by checkout.
- `.github/workflows/recovery-drill.yml` exports workflow `Recovery drill`, triggered by cron `0 5 * * 0` and `workflow_dispatch`.
- `.github/workflows/rollback.yml` exports workflow `Rollback`, triggered only by `workflow_dispatch` with required inputs `tag` and `docs_tag`; its `known-good` step outputs `sha`.
- `.github/workflows/sandbox-image.yml` exports workflow `Sandbox image`, triggered by `pull_request` path filters for `sandbox/**`, `scripts/image/**`, `scripts/check/verify-image-digests.mjs`, and itself, and by `workflow_dispatch`.
- Callers inside the set: `publish` in `.github/workflows/ci.yml` dispatches `pages.yml` via `gh workflow run pages.yml --ref main` when the tip of `main` matches `chore(release): v*`; `.github/workflows/rollback.yml` dispatches `pages.yml` with `-f source_ref=` and `-f source_sha=`.

## Contracts

- Most workflows set top-level `permissions: contents: read`; `.github/workflows/pages.yml` and `.github/workflows/rollback.yml` set `permissions: {}` at top level and grant per job. Write grants appear only in specific jobs: `publish` in `.github/workflows/ci.yml` has `contents: write`, `actions: write`, `id-token: [redacted], `attestations: write`; `publish` in `.github/workflows/openwiki.yml` has `contents: write`; `rollback` in `.github/workflows/rollback.yml` has `contents: write` and `actions: write`; `muse-review` in `.github/workflows/muse-review.yml` has job-level `contents: write`, `checks: write`, `pull-requests: write` under top-level read permissions; `deploy` in `.github/workflows/pages.yml` has `pages: write` and `id-token: [redacted]
- Fork pull requests are excluded by job `if` conditions comparing `github.event.pull_request.head.repo.full_name` to `github.repository` in `.github/workflows/breaking-change-guard.yml`, and in `verify`, `site`, `audit`, `breaking-guard`, and `muse-review` jobs where shown.
- `.github/workflows/breaking-change-guard.yml` and the `breaking-guard` job in `.github/workflows/ci.yml` run `node scripts/check/breaking-change-guard.mjs --enforce` under `set -euo pipefail`, after checkout with `fetch-depth: 0`.
- In `.github/workflows/ci.yml`, `verify` runs on Node `22.x` and `24.x`; the `Coverage floors` step runs only when `matrix.node-version == '22.x'`. `build` runs only when `github.event_name == 'push'`, `github.ref == 'refs/heads/main'`, `verify`, `site`, and `audit` succeeded, and `breaking-guard` is neither `failure` nor `cancelled`, using `always()` in its condition. `publish` runs only when not cancelled, on `push` to `main`, with `needs.build.result == 'success'`.
- The `build` job in `.github/workflows/ci.yml` computes `action` as `normal`, `skip`, or `superseded` in `Plan release`; it exits 1 when the target tag exists but its release is not `published` with assets `agent-realm-<​version>.tgz`, `SHA256SUMS`, and `agent-realm-<​version>.cdx.json`, and when `release_lookup` receives a tag not matching `^v0\.[0-9]+\.[0-9]+$`. It writes `plan.txt` with `action`, `tag`, `version`, `previousTag`, and `date`, and always uploads artifact `release-files`.
- The `publish` job in `.github/workflows/ci.yml` re-reads `plan.txt` and exits 1 when `action` is not `normal`, `skip`, or `superseded`; for `normal` it also requires the tag to match `^v0\.[0-9]+\.[0-9]+$`, `version` to equal the tag without `v`, and `date` to match `^[0-9]{4}-[0-9]{2}-[0-9]{2}$`. It compares regenerated `CHANGELOG.md` with the packed copy via `cmp -s` and exits 1 on difference, checks an existing remote tag against `GITHUB_SHA` or a child commit with subject `chore(release): <​tag> [skip ci]`, and pushes `HEAD:refs/heads/main` and the tag together with `git push --atomic`; if that push fails and `origin/main` has moved, it exits 0 without publishing, otherwise it exits 1.
- Both release-creation sequences in `.github/workflows/ci.yml` create a missing release as draft with `gh release create --draft --verify-tag`, upload the expected assets with `--clobber`, re-check for missing assets, and only then run `gh release edit --draft=false`; a `published` release missing any expected asset causes exit 1, and a post-upload missing asset also causes exit 1 before publishing.
- The milestone path in `.github/workflows/ci.yml` requires the milestone tag to be an ancestor of `origin/main` via `git merge-base --is-ancestor` in both `build` and `publish`, exiting 1 otherwise, and `publish` additionally requires `milestone-tag.txt` to match `^v0\.[0-9]+\.[0-9]+$`.
- `.github/workflows/pages.yml` exits 1 when `github.ref` is not the default branch, when `source_ref` does not match `^v[0-9]+\.[0-9]+\.[0-9]+$`, when `source_sha` is not 40 lowercase hex characters, or when exactly one of the pair is empty. Its verify step peels annotated tags with a depth limit of 5, exits 1 when the peeled commit differs from `source_sha`, when the release is not `published`, or when the merge base with the default branch is not `source_sha`; checkout uses only the step output `ref`.
- `.github/workflows/rollback.yml` exits 1 when either input fails `^v[0-9]+\.[0-9]+\.[0-9]+$`, when `docs_tag` equals `tag`, when the `docs_tag` commit is not an ancestor of the default branch, or when its release is not `published`; it passes the resolved `sha` output to the Pages dispatch and re-validates both values before dispatching.
- `.github/workflows/openwiki.yml` gates `build` on `github.ref == 'refs/heads/main'`, sets output `publishable=true` only when the generator exit status is 0 or 1, uploads artifact `openwiki` only when not cancelled and `publishable == 'true'`, and runs `publish` only under the same conditions; `publish` exits 0 without pushing when `git diff --cached --quiet` shows no change.
- `.github/workflows/muse-review.yml` exits 1 when PR number, ref, SHA, or author remain empty after event, input, and `gh pr view` resolution. Its Muse install step exits 1 when the manifest has no Linux x86 artifact with URL and SHA256, or when the manifest SHA256 does not equal the pinned `MUSE_SHA256`; the downloaded file is then checked with `sha256sum -c`. The credentials step exits 1 when `muse usage` fails after writing `MUSE_AUTH_JSON`.
- `.github/workflows/recovery-drill.yml` always writes `recovery-drill-receipt.json` with `version: 1` and uploads it with `if-no-files-found: error` and `retention-days: 90`. `.github/workflows/mutation.yml` always appends a step summary and uploads `mutation-report.json` with `continue-on-error: true` and `if-no-files-found: warn`, with `MUTATION_MAX_SURVIVED: "12"` passed to the run step.
- `.github/dependabot.yml` ignores `@​types/node` `version-update:semver-major` updates for the root `npm` entry only; the `/site` entry has no `ignore` or `groups` block in the shown file.

## Connections

- All workflows use pinned action references, including `actions/checkout@​3d3c42e5aac5ba805825da76410c181273ba90b1`, `actions/setup-node@​8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, `actions/upload-artifact@​cf430e030ddbb5b0abf93d22962f4752f3646cd9`, `actions/download-artifact@​9000827ccba6bdab643e8b6fd33ac0654aef8333`, `actions/attest-build-provenance@​4d101475d8b20a2381f78447822ac1eab6504dd8`, `actions/configure-pages@​45bfe0192ca1faeb007ade9deae92b16b8254a0d`, `actions/upload-pages-artifact@​184611a949513b20f61dfa428290541c8711cfdf`, and `actions/deploy-pages@​368f82528645a54fb793d4d04e342629a3f51346`; `.github/workflows/containment.yml` uses a different `actions/setup-node@​820762786026740c76f36085b0efc47a31fe5020b`, and the reviewer workflows use `oven-sh/setup-bun@​0c5077e51419868618aeaa5fe8019c62421857d6` and `actions/setup-python@​6d4fd22b20465ccc0f7354476588e8df7c9ca0e0`.
- Repository scripts invoked: `scripts/check/breaking-change-guard.mjs`, `scripts/check/pack-smoke.mjs`, `scripts/check/coverage-floors.json` (referenced by step name `test:coverage` only), `scripts/release/next-version.mjs`, `scripts/release/sync-version.mjs`, `scripts/release/changelog.mjs`, `scripts/release/assets.mjs`, `scripts/docs/sync-site.mjs`, `scripts/mutation/run.mjs`, `scripts/image/build-image.mjs`, `scripts/image/smoke-toolchains.mjs`; npm scripts invoked include `typecheck`, `lint`, `test`, `test:coverage`, `test:integration`, `test:scripts`, `check:docs`, `check:gates`, `build`, `check:pack`, and `check:mcp`.
- `.github/workflows/ci.yml` reads `./release/milestone.json` for `minor`; `.github/workflows/sandbox-image.yml` runs `podman` and `scripts/image/*`; `.github/workflows/containment.yml`, `.github/workflows/nightly-stress.yml`, and `.github/workflows/recovery-drill.yml` run compiled tests under `dist/test/...` after `npm run build`.
- External sources: `.github/workflows/muse-review.yml` checks out `swcstudiospace/ultrathink` at `REVIEWER_REF` `4a62074d14a5822a172cb0db327a977a82c6218f` into `.muse-reviewer` and runs `.muse-reviewer/src/ship/muse-ci.ts` with Bun; `.github/workflows/openwiki.yml` fetches commit `cadc01fe66a4639ad4e84a52a565c769e1e61757` from `[link removed]` and runs `src/wiki/cli.ts`. Both reviewer workflows download a Muse binary from `lookaside.facebook.com` with `MUSE_VERSION` `1.4.18-R8587.1` and `MUSE_SHA256` `57732db89e25a58196c923b3790aa3e2a85b8d1ad5094492384792260e65b538`.
- Secrets and variables read include `MUSE_OAUTH_TOKEN`, `MUSE_AUTH_JSON`, `QWEN_AUTH_JSON`, `MUSE_BOT_APP_ID`, `MUSE_BOT_PRIVATE_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `SUBSTRATE_URL`, `SUBSTRATE_TOKEN`, `MUSE_PANEL_SECRET`, `github.token`, and vars `ULTRATHINK_OPENROUTER_MODEL`, `ULTRATHINK_CLAUDE_REVIEW_MODEL`, `ULTRATHINK_DEEPSEEK_REVIEW_MODEL`, `CI_REVIEW_RUNNER`.

## Review notes

- Check any change to pinned action SHAs, `REVIEWER_REF`, the OpenWiki generator SHA, `MUSE_VERSION`, and `MUSE_SHA256` for consistency across `.github/workflows/muse-review.yml` and `.github/workflows/openwiki.yml`, which carry duplicate Muse install steps.
- Check permission changes job by job, especially new `write` grants, movement of grants between top level and job level, and steps added to `publish` in `.github/workflows/ci.yml`, `publish` in `.github/workflows/openwiki.yml`, `deploy` in `.github/workflows/pages.yml`, and `rollback` in `.github/workflows/rollback.yml`.
- Check that workflow inputs and event values reach shell only through `env` as currently written, and that new `run` blocks do not interpolate `${{ inputs.* }}`, `${{ github.event.* }}`, or step outputs directly.
- Check `needs`, `if`, and `always()` conditions together in `.github/workflows/ci.yml`, particularly the `build` acceptance of a skipped `breaking-guard` and the `publish` gate on `needs.build.result`.
- Check artifact names and paths (`release-files`, `milestone-files`, `openwiki`, `mutation-report`, `recovery-drill-receipt`) against their download and upload counterparts, and tag-format regexes, which differ between `v0.`-only patterns in `.github/workflows/ci.yml` and general `v<​major>.<​minor>.<​patch>` patterns in `.github/workflows/pages.yml` and `.github/workflows/rollback.yml`.
- Check trigger, branch, path-filter, schedule, concurrency, `timeout-minutes`, and `runs-on` changes, including the `vars.CI_REVIEW_RUNNER || 'ubuntu-latest'` fallback used only in `.github/workflows/openwiki.yml`.

<!-- openwiki:generated -->

## Files

- `.github/dependabot.yml`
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
