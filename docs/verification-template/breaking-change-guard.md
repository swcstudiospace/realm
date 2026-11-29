# Breaking-change guard

Release notes list a change as breaking only through the `!` marker in a
commit subject, or in the title of a squash-merged pull request
(`scripts/release/changelog.mjs`). The guard
(`scripts/check/breaking-change-guard.mjs`) makes that rule checkable: it
reads a pull request (title, body, base, head, merge method) plus the
non-merge commits of the range, derives the breaking signals
(commit-marker, commit-footer, body-footer, declared checkbox), applies the
landing rule (merge, squash, unknown), and prints one line per finding. A
range with no signal has nothing to check and reports ok.

## Running it

```
node scripts/check/breaking-change-guard.mjs [--base REF] [--head REF]
    [--title TEXT] [--merge-method merge|squash|unknown] [--enforce]
```

- PR fields also come from `REALM_PR_JSON`, or from the event file named by
  `GITHUB_EVENT_PATH` for a `pull_request` event;
  `REALM_BREAKING_GUARD=enforce` is the same as `--enforce`.
- Report-only by default (exit 0, findings printed). With `--enforce` a
  violation or an unproven finding exits 1. Usage or input errors exit 2 in
  both modes.
- It is deliberately not in `check:gates` or `check:docs`: the CI checkout
  has one commit and no PR context, so a gate there would either always
  report an unavailable range or fail every run. It checks the inputs it is
  given, not the commit that reaches main.

The header pattern it parses is pinned in lockstep with the changelog
generator: the parity test fails if `HEADER_PATTERN` drifts from
`scripts/release/changelog.mjs`'s conventional-header pattern.

## Worked failure example: caught breaking change

A PR titled `feat(policy): tighten workspace root validation` merges with the
merge method, carrying one commit whose subject is
`feat(policy)!: reject workspace roots outside the allowlist` — the `!`
commit-marker — while the PR title carries no marker. Under
`--merge-method merge` the commit marker is the signal that counts, and the
guard reports the mismatch: the release notes would list the change as
breaking (from the commit) while the PR title hides it. With `--enforce` the
run exits 1 naming the quoted subject (cut to 200 characters, JSON-quoted so
a newline in untrusted text can never start a line of its own in the report).

The template fix is to align the two: either retitle the PR to
`feat(policy)!: ...` so reviewers see the breakage upfront, or confirm the
`!` was accidental and amend the subject. Either way the guard goes green
because title and commits agree — it never asks for the marker to be added
or removed, only for the two signals to tell the same story.
