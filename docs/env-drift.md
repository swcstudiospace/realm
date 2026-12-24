# Environment-parity drift sentinel

Realm 20 E11 (SPE-52110). A periodic, read-only check that a running sandbox still matches the environment it was
declared to be. The code is `src/health/drift*.ts`, wired by `src/daemon/health-wiring.ts`.

## The baseline

The baseline is the one declared inside this repository. The external environment-parity programme inventory is not
available to this build, so nothing outside the repository is compared.

| Dimension | Expected | Observed |
| --- | --- | --- |
| `image` | The digest of the configured digest-pinned image. | The `ImageDigest` the engine reports for the session's container. |
| `toolchains` | The versions in the `toolchains` of `sandbox/expected-digests.json` (shipped in the package), the file the image build is verified against. | The versions the sandbox itself reports (below), compared as a set of `name=version` pairs. Without a prober (a daemon built without the sandbox runner) the `io.realm.toolchains` label of the running container is compared instead. |
| `policy` | The digest of the effective policy the daemon loaded, which every session of that daemon is created under. | The digest of the policy file as it loads now. A different digest means the file was edited after the daemon, and so the session, adopted it. An unreadable file is drift. |
| `hardening` | The container conforms to the hardening profile. | The properties the existing hardening verifier refuses the container for (the one the create path and the adoption verdict use): rootless, not privileged, the seccomp and kernel evidence, mounts, limits and the rest. |

The policy digest is a sha256 over the canonical form of the validated policy with its defaults filled in, so a file
that names a default and one that omits it agree.

A container the engine no longer has, a label that is absent, a baseline file that cannot be read and a policy file that
cannot be loaded are drift, not a pass: each reports `actual: unavailable` for its dimension.

A read that fails this time is neither. When the observation itself fails (the engine does not answer, the call times out) or
the toolchain probe cannot be made, the dimension's status is `unavailable`: it is no finding about the environment, so it does
not set `drifted`, is not audited as drift, cannot start or clear a drift in force, and grounds no proposal; and it is
never read as a pass, so `realm drift` exits 1 for it and the doctor item warns. An engine blip therefore no longer marks the
image, toolchains and hardening dimensions drifted all at once.

## The toolchain probe

A label is a claim the image makes about itself: a mislabelled image passes a label comparison, and a custom image built from
another release is compared with a label that agrees with its own contents. The probe asks the running sandbox instead
(`src/health/toolchain-probe.ts`). It runs one fixed script through the OpenShell runner the daemon already uses for the sandbox
exec (`openshell sandbox exec`, no shell option of the session), printing the version each declared toolchain reports, with the
same commands the image build's own gate runs (`sandbox/Dockerfile`). The script is built from the declared names only; a name
with no known version command cannot be probed and leaves the dimension `unavailable`. It takes no input from the session,
makes one scratch directory for the tools' state and removes it. A toolchain whose command fails reports `missing` (a finding:
the declared tool does not run); a probe that cannot run, exits non-zero, times out or answers in another shape leaves the
dimension `unavailable`. The probe is a command run in the sandbox, so it is the one observation that is not a libpod read; it
writes nothing the session can see.

## The report

A `DriftReport` lists the four dimensions in the fixed order above, each `ok` or `drifted` with its `expected` and
`actual` value (passed through the audit redactor and bounded to 512 characters), the observation time, the sentinel's
interval, and a digest over the whole report. The same inputs give the same report, byte for byte. The digest checks
self-consistency, not origin.

The last report of each session is written to `<state dir>/drift/<session id>.json` (mode 0600 in a 0700 directory,
replaced atomically) as `{"report": ..., "signature": ...}`. The signature is the daemon's Ed25519 anchor key
(`<state dir>/anchor/keypair.json`, generated at the first report) over the report digest
(`src/health/drift-auth.ts`). A reader (`realm drift`, the doctor item) trusts a report only when that signature
verifies against the public key of the same state directory's keypair, which a reader never generates; a file with no
signature, one signed by another key, an edited one, and any file when the state directory holds no key are
`unreadable`. A process that can read the key file can still sign, as for binding receipts: the signature keeps
a recomputable digest from standing for the daemon's own report, it is not protection from the owner's own user.

The sentinel observes a session when it becomes active, within seconds of the daemon starting (for the sessions it
adopted), and then every interval. The report of a session the daemon no longer holds, or holds unbound or stopping,
is removed. A report older than three of its intervals is stale (the sentinel stopped, or the daemon died).

## Warm pool and reprovision proposals

The sentinel also reads the warm pool's slot files (read-only, `src/health/drift-proposal.ts`). A slot is drifted when it
was probed for another image than the configured one (`image-changed`), is older than the pool's `maxAgeMs`
(`expired`), or cannot be read (`malformed`). A finding is audited once as `drift.detected.pool` (and
`drift.cleared.pool` when none is left) in the `daemon` audit scope; it does not alter the pool, which evicts such
slots itself.

Drift is never repaired by the sentinel. It emits a proposal instead: the event `realm.drift.reprovision.proposed`
(`docs/integration/events.md`) and a `drift.reprovision_proposed` log line, once per drift that starts. For a session
the proposal is `realm down, then realm up` (the sandbox is created again from the pinned image and the current
policy); for the pool it is to evict the listed slots and let the pool refill. A dimension that is gone (drift with
`actual: unavailable`) or could not be read this time (`unavailable`) never grounds a proposal.

## Surfaces

- `realm drift [--json] [--workspace <absolute path>]` prints the last report of the workspace's session (the current
  directory by default). It reads the file and needs no daemon. Exit 0 when the report is clean and current, 1 when it
  drifted or has a dimension that could not be read this time, and also 1 when it is stale (older than three of its intervals: the daemon died or the session is gone),
  when there is no report to read, or when the file does not verify (digest and signature): an environment never
  shown to match now is not reported as matching. Exit 2 is a usage error.
- `realm status`: an additive `drift` member (`drifted`, the drifted `dimensions`, the `unavailable` ones when there are
  any, `at`, `digest`), absent until the sentinel has observed the session.
- `realm drift` also shows the confinement phase in force when the session has one (`docs/policy-reference.md`,
  `confinement`); `realm status` carries it as `egressPhase`.
- `realm metrics`: `sessionDrift`, one row per session (`drifted`, `driftedDimensions`, `detections`).
- `realm doctor`: the `env-drift` item, placed before `dev-tools`. It warns on a drifted session, one whose dimensions could not be read, a stale or unreadable
  report, and never fails: heal has no repair for drift, so a failure would be a permanent heal failure. No report passes.
- The audit chain and the daemon log: one audit line per dimension that starts drifting (`drift.detected.<dimension>`) or
  stops (`drift.cleared.<dimension>`), carrying the report digest. A drift that persists is not audited again.

## Read-only

The sentinel runs every five minutes for each active session. Its container reads are the two libpod calls that read
(`info`, `inspectContainer`); the observer's type admits no other, and beside them it runs the toolchain probe above. It
starts, stops, removes and creates nothing, and it never calls the heal loop. A restarted session is what restores a drifted one: `realm down`, then `realm up`.
