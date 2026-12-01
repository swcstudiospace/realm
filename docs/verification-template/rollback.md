# Rollback

Rollback is the manual escape hatch for a bad release. It marks a published
release as a prerelease, then publishes the documentation of a known-good
release through `pages.yml`. The default branch is not redeployed: it can
still hold the content the rolled-back release withdrew.

## The workflow (`.github/workflows/rollback.yml`)

Trigger: `workflow_dispatch` only, with two required string inputs:

- `tag`: the release tag to mark as a prerelease, e.g. `v0.3.4`.
- `docs_tag`: the known-good release tag whose documentation is published,
  e.g. `v0.3.3`.

Ordering guarantees, enforced by the step order and pinned by
`scripts/release/rollback.test.mjs` (which replays the workflow steps
against fixtures without touching the network):

1. **Validate first.** The known-good tag is resolved once, after validation,
   to its peeled full commit SHA. A bad tag fails here, before any remote
   mutation.
2. **Mark the release** as a prerelease (`gh release edit`; the job holds
   `contents: write` for this and the tag fetches, plus `actions: write` only
   to dispatch `pages.yml`; full history with tags is fetched for the ancestry
   check, no credential is kept in `.git/config`).
3. **Dispatch Pages** for the known-good tag. `pages.yml` receives the peeled
   SHA together with the tag and builds exactly that commit, so a tag moved
   after validation cannot change what is built.

No `run` block in `rollback.yml` or `pages.yml` holds a GitHub expression —
that, too, is asserted by the test, so untrusted input can never smuggle
itself into a shell line.

## Worked failure example: unknown known-good tag

An operator dispatches rollback with `tag: v0.3.4` and a mistyped
`docs_tag: v0.3.2` that does not exist. Validation rejects the unknown tag
and the run stops before step 2: no release is marked, no Pages dispatch
happens, the default branch is untouched. The operator sees a validation
error naming the unresolvable tag, re-dispatches with `docs_tag: v0.3.3`,
and this time validation resolves the peeled SHA, the release is marked
prerelease, and Pages builds exactly that SHA. The template lesson: always
resolve-then-act, and always pass the peeled SHA downstream so a tag move
between validation and build cannot redirect what gets published.
