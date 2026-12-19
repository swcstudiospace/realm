# Environment-parity drift sentinel

Realm 20 E11 (SPE-52110). A periodic, read-only check that a running sandbox still matches the environment it was
declared to be. The code is `src/health/drift*.ts`, wired by `src/daemon/health-wiring.ts`.

## The baseline

The baseline is the one declared inside this repository. The external environment-parity programme inventory is not
available to this build, so nothing outside the repository is compared.

| Dimension | Expected | Observed |
| --- | --- | --- |
| `image` | The digest of the configured digest-pinned image. | The `ImageDigest` the engine reports for the session's container. |
| `toolchains` | The versions in the `toolchains` of `sandbox/expected-digests.json` (shipped in the package), the file the image build is verified against. | The `io.realm.toolchains` label of the running container, compared as a set of `name=version` pairs. |
| `policy` | The digest of the effective policy the daemon loaded, which every session of that daemon is created under. | The digest of the policy file as it loads now. A different digest means the file was edited after the daemon, and so the session, adopted it. An unreadable file is drift. |
| `hardening` | The container conforms to the hardening profile. | The properties the existing hardening verifier refuses the container for (the one the create path and the adoption verdict use): rootless, not privileged, the seccomp and kernel evidence, mounts, limits and the rest. |

The policy digest is a sha256 over the canonical form of the validated policy with its defaults filled in, so a file
that names a default and one that omits it agree.

What cannot be observed is drift, not a pass: a container the engine no longer has, a label that is absent, a baseline
file that cannot be read, a policy file that cannot be loaded each report `actual: unavailable` for their dimension.

## The report

A `DriftReport` lists the four dimensions in the fixed order above, each `ok` or `drifted` with its `expected` and
`actual` value (passed through the audit redactor and bounded to 512 characters), the observation time, the sentinel's
interval, and a digest over the whole report. The same inputs give the same report, byte for byte. The digest checks
self-consistency, not origin.

The last report of each session is written to `<state dir>/drift/<session id>.json` (mode 0600 in a 0700 directory,
replaced atomically).

## Surfaces

- `realm drift [--json] [--workspace <absolute path>]` prints the last report of the workspace's session (the current
  directory by default). It reads the file and needs no daemon. Exit 0 when the report is clean, 1 when it drifted, and
  also 1 when there is no report to read or the file does not verify: an environment never shown to match is not
  reported as matching. Exit 2 is a usage error. A clean report older than three of its intervals is flagged stale.
- `realm status`: an additive `drift` member (`drifted`, the drifted `dimensions`, `at`, `digest`), absent until the
  sentinel has observed the session.
- `realm metrics`: `sessionDrift`, one row per session (`drifted`, `driftedDimensions`, `detections`).
- `realm doctor`: the `env-drift` item, placed before `dev-tools`. It warns on a drifted session, a stale or unreadable
  report, and never fails: heal has no repair for drift, so a failure would be a permanent heal failure. No report passes.
- The audit chain and the daemon log: one audit line per dimension that starts drifting (`drift.detected.<dimension>`) or
  stops (`drift.cleared.<dimension>`), carrying the report digest. A drift that persists is not audited again.

## Read-only

The sentinel runs every five minutes for each active session, and only through the two libpod calls that read
(`info`, `inspectContainer`); the observer's type admits no other. It starts, stops, removes and creates nothing, and it
never calls the heal loop. A restarted session is what restores a drifted one: `realm down`, then `realm up`.
