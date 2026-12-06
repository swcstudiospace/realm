# Live-debt register — deferred live proofs (Phase 78)

Generated register, not a hand-kept list. The machine-readable register is
emitted by the generator (`scripts/check/live-debt.mjs`, Phase 78 U1,
D78-5); this page is a human-readable rendering of that generator's
current output. Regenerate — never hand-keep: to refresh this page, run
`node scripts/check/live-debt.mjs --format markdown` (or `--format json`
for the machine-readable register) and paste its output; the generator
reads the phase records and emits the register, it never writes a file.

Regenerate (from the checkout root):

```sh
node scripts/check/live-debt.mjs --format markdown
```

Scope: phases 71, 72, 73 — the v11.0 live-carried halves recorded in
`.planning/phases/78-live-proof-scheduled/78-CONTEXT.md` (D78-2/D78-3/D78-5).
The lane is the operator lane (D78-2): CI is GitHub-hosted and the live
gates skip there by design, so no CI lane exists. Receipts live outside
the repo and are cited by date/run-id (D78-3); this page never commits a
receipt or a host-local absolute path.

## Update rule

The register updates from receipts only. A proven receipt — a phase
summary whose live-proof line records the proof as proven ("live proof"
carrying "proven" or "receipt landed") — flips the entry to
`closed-by-receipt`; it does not delete the entry. If both a deferred
and a proven line are present, the deferred record still governs: the
receipt must replace the deferred line. Open debt with no receipt stays
`open`.

## Audit-close rule

A milestone cannot audit-close with unlisted debt (D78-5): the generator
plus its test are the enforcement, not prose. Any debt that is not in
this generated register blocks audit-close.

## Current totals

Sourced from the generator output run on 2026-12-04 (register version 1;
generated 2026-12-04, audit closed 2026-12-04). Age is the whole days from
the audit `closed_at` to the generator's `--now` (default: today, UTC);
re-running on a later date moves age.

| metric | value |
|---|---|
| Open | 3 |
| Closed-by-receipt | 0 |
| Total entries | 3 |

## Per-phase entries

As emitted by the generator on 2026-12-04 (open 3; closed-by-receipt 0):

| phase | item | proof | needs | age (days) | lane | status |
|---|---|---|---|---|---|---|
| 71 | Display transport | Deferred: U5 single live attach with versioned receipt + denied-attach probe (needs merged code on the live line + shared live lock + quiet host). | merged code on the live line + shared live lock + quiet host | 0 | operator | open |
| 72 | Input path | Live proof deferred: merges land on non-live tree; re-run hermetic suite + live session after merge/deploy on the live stack (serialised live lock). | serialised live lock | 0 | operator | open |
| 73 | Autonogrammer interface | Live proof deferred to merged tree (serialised live lock). | serialised live lock | 0 | operator | open |

## Live-window discipline

Deferred live proofs run in the shared live window: one live run at a
time, serialised by the shared live lock, on the live stack only. The
operator discipline (preconditions, the shared live lock, and the
"one live run at a time" rule) is in `docs/verification-evidence/runbook.md`
section 0; the export gate that closes each entry from a receipt is in
`docs/verification-evidence/verification-export.md` section 4.

## Attach-matrix drill pointer (Phase 78 U3)

The cold/warm x with/without-desktop attach-matrix drill runner is
`scripts/check/attach-matrix.mjs` (tests:
`scripts/check/attach-matrix.test.mjs`). It is hermetic: it consumes
recorded latency baselines (`LatencyBaseline`, the shape written by
`test/integration/attach-latency-live.test.ts:205` and read by
`src/doctor/latency-slo-check.ts`) and emits one versioned receipt JSON
to stdout; it performs no live execution. This section is a pointer
only: it adds no register entry and changes no total above.

Live runs of the drill are operator lane (D78-2): the shared live
window, one live run at a time under the shared live lock, with the
real image digest recorded in the outside-repo receipt and cited here
by date/run-id when it lands (D78-3); the receipt envelope is
generalized from the Phase 71 attach receipt (`DesktopAttachRecord`,
`src/runtime/desktop-attach.ts:69`). Operator next action: run the
live drill on the live stack with the real digest and land the
outside-repo receipt, then cite its date/run-id in this register.

Explain-the-number binding-resource callout: every reported matrix
number must name its binding resource — a cold number binds container
creation, a warm number binds live-session reuse; a number reported
without its binding resource is not evidence. The SLO posture stays
warn-only until the first measured numbers are owner-accepted (D78-4;
measure-then-freeze, no budget frozen here).

## Production live suite re-run (2026-12-05)

The production live suite (`test/integration/production-driver.test.ts`)
was re-run end-to-end against a scratch driver+gateway stack with
Podman 5.4.2 after the Option A upgrade (disk reclaim + rebuild). The
run completed today: **2 pass / 14 fail / 1 skip** (exit 1, 283s).

Every failing scenario shares one blocker: `OPENSHELL_START_FAILED` —
`openshell sandbox create` is rejected by the OpenShell gateway with
`Client specified an invalid argument / The input does not match its
published schema`, in every flag subset tried (name, policy, cpu,
memory, detach, `--no-auto-providers` all bisected out; even a bare
`--from` create fails on all live gateways). This is outside Realm: it
is a gateway-side schema rejection, reproduced interactively outside
the suite. The two passing scenarios (4: invalid image fails closed,
9: 1ms startup budget) are the only ones that never create a sandbox.

Live debt: the production-suite proof remains open as a register
item, blocked on the OpenShell create-path rejection. The next step is
gateway-side (create request schema), not Realm-side.

## Production live suite re-run — outcome corrected (2026-12-05, later)

The 2/14 outcome above was an invocation artifact, not a gateway
rejection. Two causes, both in how the suite was launched:

1. A HOME pointing at the operator's production stack makes the
   scenario copy the *production* openshell registration (active
   gateway `realmdev`, port 17675), so the create went to the
   production stack and its driver rejected the request schema —
   every flag subset fails there.
2. Failing that, a HOME pointing at a bare scratch home selects the
   scratch gateway (port 17676) correctly, but the harness's own
   `podman ps` calls then read an empty store, because the containers
   live in the stack user's podman storage, not under the scratch
   HOME. Every container-listing assertion then reports "found 0"
   while the sandbox is running.

With a unified HOME holding both (scratch openshell registration plus
the stack user's podman storage), the same suite on the same scratch
stack completed today: **39 pass / 0 fail / 1 skip** (exit 0, ~362s).
Receipt: `docs/verification-evidence/receipts/production-live-2026-12-05.json`
(run-id `production-live-2026-12-05-unified-home`; the one skip is a
lane gate, not a failure).

Live debt: the production-suite proof is now closed-by-receipt. The
earlier "blocked on gateway-side schema" item was never a Realm or
gateway defect; it was the launcher's HOME. The 71/72/73 items above
remain open (desktop live halves, unrelated to this suite).

## Omp live proof on the root stack (2026-12-05, later)

A real Omp 19.4.4 session with the built Realm extension attached to
the live root daemon (rootful Podman opt-in,
`REALM_ALLOW_ROOTFUL_PODMAN=1`, isolated default store): status
painted "realm active", and a scripted Realm `write` landed
byte-identical through the sandbox (sha256 verified, file removed
afterwards). Receipt:
`docs/verification-evidence/receipts/omp-live-root-2026-12-05.json`
(run-id `omp-live-root-2026-12-05`).

Two findings for the owning programs, not blockers for this register:
the Omp live-guard harness assumes the extension registers before the
first prompt (true on the Omp 18 it was written for; 19.4.4 registers
lazily, so status-before-prompt times out), and it does not set the
default-off `REALM_OMP_ENABLED=1` toggle. The rootful path itself is
proven end to end here.

Host toggle state (same day, later): the operator host now exports
`REALM_OMP_ENABLED=1` for root shell sessions (above the interactive
guard in the shell profile, so login and non-login shells both see
it), alongside the existing driver/socket/rootful exports. A fresh
login-shell Omp session was proven to attach (realm active) with only
that inherited environment, and the proof file was removed afterwards.

## Frictionless attach (same day, later)
Policy widened for multi-project use: workspace roots, daemon ceiling
and driver ceiling all cover the whole source tree, so any project
folder under it attaches on load with no per-project allowlisting;
fail-closed stands outside that tree. The concurrent-session cap was
the next gate (2, third workspace refused): raised to 4 on measured
host headroom (per-sandbox caps unchanged), profile and pins updated
with the justification in code. Proven: three concurrent sessions in
one workspace share one sandbox (one container), and a never-attached
folder auto-attached through the extension path in seconds.
