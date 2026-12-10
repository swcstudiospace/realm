# Dual-host load-path verification comparison (n4)

Refs: SPE-42330 (parent, Load-path verification comparison). Graph:
ut-0fecf98e5e, node n4.
Notion: https://app.notion.com/p/429bc1a0c7ae81818cadd62e0a849b3d?pvs=204
Contract base (n1): `docs/requirements/dual-host-requirements.md`
(SPE-42325), acceptance AC-1..AC-12.
Decomposition base (n2): `docs/architecture/dual-host-decomposition.md`
(SPE-42327), units U1..U7.
Startup-options base (n3): `docs/requirements/dual-host-startup-options.md`
(SPE-42326).
Ambiguities base (n5): `docs/requirements/dual-host-ambiguities.md`
(SPE-42328), OPEN-1..OPEN-5.
Settled HITL answers, cited verbatim: q1 `validated session host identity = machine gate`;
q2 `rootless container machine`; q3 `fail-closed-fast on machine-start failure`;
q4 `existing trackers`.

## Verification scope

This document defines the verification plan comparing the two load paths.
No layer is verified by reading code alone: every pass criterion below
is an observable check (a test output, a log line, a process/mount
listing, a status field, or a catalogue error code) that automation can
assert.

- **Omp cold-load with machine disabled/absent**: the Omp entry loads and
  the session serves tool calls with the machine disabled/absent. Pass
  criteria: the entry loads with no error; tool calls succeed on the
  no-machine path; the machine-off decision is logged (machine-off
  decision logged); no machine processes/mounts exist on the host
  during the run; status reports machine state as disabled
  (status disabled).
- **Autonogrammer on-demand**: the machine path starts on demand only.
  Pass criteria: gated start on validated host context (q1) with no
  start on an unvalidated or unlabelled identity; the machine reaches
  ready before exec is served (ready before exec); every phase runs
  under explicit bounds — bounded start/attach/exec/teardown with
  cleanup (tree reaped before stopped, orphaned process reaped); a
  forced start-failure produces a bounded logged fail-closed error
  (forced start-failure -> bounded logged fail-closed error).

## Step coverage (all 6 steps)

| Step | Sub-issue | Title | Source |
| --- | --- | --- | --- |
| step 1 | SPE-42357 | Omp baseline from n2 U3 | n2 Unit 3 (`src/omp/dormant*.ts`, `proveDormantLoad`) |
| step 2 | SPE-42364 | Autonogrammer baseline from n2 U2+U4 | n2 Unit 2 (`src/machine/*`, `MachineLifecycle`) + Unit 4 (`src/autonogrammer/*`) |
| step 3 | SPE-42359 | Bounded-lifecycle evidence comparison | n1 R6/AC-10, n2 U2 bounds |
| step 4 | SPE-42360 | Failure-mode comparison | n1 R4/R5, AC-8/AC-9 |
| step 5 | SPE-42361 | Security/observability comparison | n1 R7, AC-11/AC-12 |
| step 6 | SPE-42362 | Sequence | this section table below |

## Step 1 (SPE-42357): Omp baseline from n2 U3

The Omp baseline is established first and independently of any machine
unit. Checks, each naming its n1 criterion and its n2 U7 test file:

- Given the enable variable unset When the Omp entry loads Then 0 tools
  and 0 handlers register, no attach starts and no machine process is
  referenced, automated: true, check: entry-test (n1 AC-1) in
  `test/omp/dormant.test.ts` (n2 U7) and `test/omp/extension.test.ts:500-507`.
- Given an explicit invalid enable value When the entry loads Then the
  load fails with code SCHEMA_INVALID before anything registers,
  automated: true, check: entry-test (n1 AC-2) in
  `test/omp/dormant.test.ts` (n2 U7).
- Import-closure dormancy proof (explicit gate, stage 6): enumerate the
  transitive static imports of `src/omp/extension.ts` (import list at
  `src/omp/extension.ts:19-41`); pass iff no path starts with
  `src/machine/` or `src/autonogrammer/`, i.e. `proveDormantLoad`
  returns empty `machineImports`, `machineLatencyMs` 0 and
  `attachServed` true. Any offending import fails the gate and names
  the import. Test file: `test/omp/dormant.test.ts` (n2 U7, U3 clause).
- Machine-absent run (explicit gate, stage 6): run the Omp path with the
  machine disabled/absent (no machine binary, no socket, no container
  runtime). Pass iff the cold-load completes, tool calls succeed on the
  no-machine path, the machine-off decision is logged with host/session
  and reason code only, no machine processes/mounts appear, and status
  reports `realmActive: true` with `machineState: "disabled"`.
  Criteria: n1 AC-1, AC-4, AC-10 (partly: the run completes within its
  named bounds); test files: `test/omp/dormant.test.ts` (U3),
  `test/host-context/gate.test.ts` (U1: unlabelled -> machine not
  selected), `test/status/machine-status.test.ts` (U6: realm-active vs
  machine-state separation).

## Step 2 (SPE-42364): Autonogrammer baseline from n2 U2+U4

The Autonogrammer baseline is established second, on top of the U2
lifecycle state machine and the U4 session path it alone actuates.
Checks:

- Given a session whose host identity is outside the closed 22-host
  table When attach runs Then the gate refuses with code POLICY_DENIED
  and no token is minted, automated: true, check: gate-test (n1 AC-3)
  in `test/host-context/gate.test.ts` (n2 U7, U1 clause).
- Given a session with no host flag When the gate selects a build Then
  the machine build is not selected, automated: true, check: gate-test
  (n1 AC-4) in `test/host-context/gate.test.ts` (n2 U7, U1 clause).
- Gated start on validated host context: given a validated host id in
  the 22-host table When session start runs Then the startup decision
  logs host id, verdict admitted and build selected machine, and the
  rootless container machine is constructed exactly once for that
  session (n1 AC-4/R2, n3 AC-2); check: startup-decision-test in
  `test/autonogrammer/session.test.ts` (n2 U7, U4 clause) and
  `test/host-context/gate.test.ts` (U1 clause).
- Ready before exec: given the machine in starting When create
  completes Then the state is ready and attach and exec are served,
  automated: true, check: machine-state-test (n1 AC-5) in
  `test/machine/lifecycle.test.ts` (n2 U7, U2 clause); given U2 ready
  and a valid request When exec runs Then the command executes within
  `timeoutMs` and the outcome is `ok: true` (n2 U4 acceptance) in
  `test/autonogrammer/session.test.ts` (U4 clause). Before ready, 0
  attach/exec are served.
- Bounded start/attach/exec/teardown with cleanup: see step 3; the
  baseline records each phase's observed duration against its named
  bound as evidence for step 3.
- Lifecycle catalogue: given the machine in ready When teardown runs
  Then the state moves through stopping to stopped under the stage
  bounds, automated: true, check: machine-state-test (n1 AC-6) in
  `test/machine/lifecycle.test.ts` (U2 clause); given a machine
  process left behind with no owning session When reaping runs Then
  its state is orphaned-reaped and no attach or exec is served on it,
  automated: true, check: machine-state-test (n1 AC-7) in
  `test/machine/lifecycle.test.ts` (U2 clause).

## Step 3 (SPE-42359): Bounded-lifecycle evidence comparison

Evidence from both paths is compared against the n1 R6 bound table, so
the comparison is about evidence, not re-assertion of one path's
bounds. Observable checks:

- Given any control method or machine operation When it runs Then it
  completes or fails within its named bound and never waits past it,
  automated: true, check: timeout-test (n1 AC-10). Bounds in force
  (ms): socket 5000; status 5000, up 230000, down 110000, doctor 60000,
  tool 40000, metrics 5000, host-boot 5000, capability-attach 5000,
  desktop-attach 5000; teardown stages AgentOS stop 15000, container
  stop grace 2000, sandbox delete 15000, container-end confirmation
  10000; start window and each teardown stage carry explicit bounds
  (n2 U2, mirroring `src/lifecycle/bounds.ts:8-14`).
- Bounded start/attach/exec/teardown with cleanup: attach/exec are
  served only when the U2 snapshot is ready; teardown delegates to U2
  `requestStop`/`markStopped`, reaps the whole process/container tree
  before `markStopped`, and expiry leaves the state in stopping so a
  retry resumes rather than starting a second teardown. Test files:
  `test/machine/lifecycle.test.ts` (U2), `test/autonogrammer/session.test.ts` (U4).
- Comparison output: a per-operation table (operation, bound ms,
  observed ms, served/refused, code on refusal) for Omp attach (0
  machine operations by construction) versus Autonogrammer
  create/attach/exec/teardown. A machine operation with no named bound
  fails this step; a machine-present observation on the Omp run fails
  step 1's machine-absent run instead.
- OPEN-5 linkage: per-operation timeout values for machine ops
  themselves and the orphaned-reaped cleanup owner/trigger/bound are
  still open in n5; this step records the values the implementation
  adopts so they can be named there without weakening n1 AC-10.

## Step 4 (SPE-42360): Failure-mode comparison

Both paths are forced through their failure modes and the codes are
compared. Observable checks:

- Given the machine never reaches ready before the start window ends
  When the session reports startup Then it fails closed with a
  catalogue-coded refusal and 0 tool calls are served on the machine,
  automated: true, check: startup-test (n1 AC-8) in
  `test/machine/lifecycle.test.ts` (U2) and
  `test/autonogrammer/session.test.ts` (U4).
- Forced start-failure -> bounded logged fail-closed error: force the
  start failure inside the startup window; pass iff the refusal is
  emitted within the startup bound, logged with session id, host,
  machine state `failed-to-start` and one catalogue code (no cause,
  no detail), 0 tool calls are served, and no partial machine state
  remains. q3 `fail-closed-fast on machine-start failure` is cited
  verbatim as the basis.
- Given a request that violates policy on either path When it is
  checked Then the answer is one catalogue code, detail is empty and
  no file is partially written, automated: true, check: refusal-test
  (n1 AC-9) in `test/validate/machine-input.test.ts` (U5) and
  `test/autonogrammer/session.test.ts` (U4; `REALM_NOT_ACTIVE` /
  `POLICY_DENIED` / `SCHEMA_INVALID` per n2 U4).
- Comparison output: failure mode x path matrix (load-time invalid
  value, unvalidated identity, start-window expiry, policy violation,
  desktop-image admission) with the catalogue code observed on each
  path; any asymmetry in code shape between paths is reported, not
  normalised away.
- Given the machine in `failed-to-start` When attach runs Then the
  diagnostic names `machineState: "failed-to-start"` with the same
  single code (n2 U4 acceptance) in `test/autonogrammer/session.test.ts`.

## Step 5 (SPE-42361): Security/observability comparison

Observable checks:

- Given a run directory with wrong mode or foreign owner When the
  channel checks it Then it refuses with code SCHEMA_INVALID,
  automated: true, check: fs-guard-test (n1 AC-11) in
  `test/validate/machine-input.test.ts` (U5) and
  `test/status/machine-status.test.ts` (U6, doctor ordering).
- Given a gate refusal When its log and audit lines are read Then they
  contain no token, key or payload value and name only host, kid,
  session id, tool name and refusal class, automated: true, check:
  redaction-test (n1 AC-12) in `test/validate/machine-input.test.ts`
  (U5 clause, `redactForLog`) and `test/host-context/gate.test.ts`
  (U1 clause, `logGateDecision`).
- Machine-off decision logged / startup decision lines: a session on
  the Omp path logs the machine-off decision; a session through the
  Autonogrammer gate logs one startup decision line (host id, opt-in
  on/off where applicable, verdict, build selected, refusal class,
  catalogue code on start failure). A session with no decision line
  that constructs a machine, or a `none` decision that spawns, dials
  or mounts, is a defect (n3 step 5 rule, carried forward).
- The doctor desktop check stays last in report order and a desktop
  image yields fail with `REALM_NOT_ACTIVE`, automated: true
  (n2 U6 acceptance) in `test/status/machine-status.test.ts`.
- Comparison output: observable-surface table per path (status field,
  decision line, audit line, error code) showing what an operator can
  see and assert on each path; OPEN-4 linkage: the n5 machine-state
  observability mapping, when named, is recorded here without
  weakening n1 AC-11/AC-12.

## Step 6 (SPE-42362): Sequence

Sequencing stated: **Omp-first then Autonogrammer then failure-mode**.
The failure-mode comparison (step 4) is never run before both baselines
exist, so a failure code is always compared against a working happy
path on the same path.

| Order | Runs | Entry condition | Exit condition |
| --- | --- | --- | --- |
| 1. Omp-first | step 1 (SPE-42357): Omp baseline from n2 U3, incl. the import-closure dormancy proof gate and the machine-absent run gate | n1 landed; n2 U3 interface frozen | machine-absent run passes: entry loads, tool calls succeed, machine-off decision logged, no machine processes/mounts, status disabled |
| 2. Autonogrammer | step 2 (SPE-42364) + step 3 (SPE-42359): Autonogrammer baseline from n2 U2+U4 and the bounded-lifecycle evidence comparison | order 1 exit met | gated start on validated host context, ready before exec, bounded start/attach/exec/teardown with cleanup, per-operation evidence recorded |
| 3. Failure-mode | step 4 (SPE-42360) + step 5 (SPE-42361): failure-mode comparison and security/observability comparison | orders 1 and 2 exit met | forced start-failure -> bounded logged fail-closed error; refusal catalogue compared across paths; redaction and fs-guard checks pass on both paths |

Two explicit gates block the whole sequence:

- **Gate G1 — import-closure dormancy proof** (step 1, inside
  sequence order 1): `proveDormantLoad` over the transitive static
  imports of `src/omp/extension.ts` returns empty `machineImports`.
  Any `src/machine/*` or `src/autonogrammer/*` edge fails the gate
  and stops the sequence before any machine unit is exercised.
- **Gate G2 — machine-absent run** (step 1, inside sequence order 1):
  the Omp cold-load run with the machine disabled/absent passes end
  to end (loads, tool calls succeed, machine-off decision logged, no
  machine processes/mounts, status disabled). Until G1 and G2 pass,
  sequence order 2 does not start.

## Pass criteria (observable checks, per path)

### Omp cold-load with machine disabled/absent

| # | Check (observable) | Ties to |
| --- | --- | --- |
| O1 | Cold-load completes with 0 tools / 0 handlers registered on unset enable; no attach starts | n1 AC-1; `test/omp/dormant.test.ts` (U7/U3), entry-test |
| O2 | Invalid enable value fails the load with SCHEMA_INVALID before anything registers | n1 AC-2; `test/omp/dormant.test.ts`, entry-test |
| O3 | Import-closure dormancy proof: `machineImports` empty, `machineLatencyMs` 0, `attachServed` true | n2 U3; `test/omp/dormant.test.ts` |
| O4 | Machine-absent run: tool calls succeed on the no-machine path within named bounds | n1 AC-10, AC-1; `test/omp/dormant.test.ts` |
| O5 | Machine-off decision logged: one line naming host, session id, reason code only | n1 AC-4, AC-12; `test/host-context/gate.test.ts` (U7/U1) |
| O6 | No machine processes/mounts: process and mount listings show 0 machine entries during the run | n1 AC-1; `test/omp/dormant.test.ts` |
| O7 | Status disabled: `realmActive: true`, `machineState: "disabled"` | n2 U6; `test/status/machine-status.test.ts` (U7/U6) |

### Autonogrammer on-demand

| # | Check (observable) | Ties to |
| --- | --- | --- |
| A1 | Gated start on validated host context: entitled host starts exactly one rootless container machine; unlabelled/unknown-host starts none | n1 AC-3, AC-4; `test/host-context/gate.test.ts` (U7/U1), `test/autonogrammer/session.test.ts` (U4) |
| A2 | Startup decision logged: host id, verdict admitted, build selected machine; exactly one line per session | n1 AC-4, AC-12; `test/autonogrammer/session.test.ts`, `test/host-context/gate.test.ts` |
| A3 | Ready before exec: state ready before attach/exec are served; before ready 0 attach/exec | n1 AC-5; `test/machine/lifecycle.test.ts` (U7/U2) |
| A4 | Bounded start/attach/exec/teardown with cleanup: each phase within its bound; tree reaped before stopped; expiry stays in stopping | n1 AC-6, AC-10; `test/machine/lifecycle.test.ts`, `test/autonogrammer/session.test.ts` |
| A5 | Orphaned process reaped: state orphaned-reaped, no attach/exec served | n1 AC-7; `test/machine/lifecycle.test.ts` |
| A6 | Forced start-failure -> bounded logged fail-closed error: refusal within the startup window, one catalogue code, 0 tool calls, no partial state | n1 AC-8, AC-9; `test/machine/lifecycle.test.ts`, `test/autonogrammer/session.test.ts` |
| A7 | Refusals carry one catalogue code and no detail; no partial write; logs carry no token/key/payload | n1 AC-9, AC-11, AC-12; `test/validate/machine-input.test.ts` (U7/U5), `test/autonogrammer/session.test.ts` |

## Traceability to n1 AC-1..AC-12 and n2 U7 test files

| n1 criterion | Steps | n2 U7 test file(s) |
| --- | --- | --- |
| AC-1 | 1, 6 (O1, O4, O6) | `test/omp/dormant.test.ts` |
| AC-2 | 1 (O2) | `test/omp/dormant.test.ts` |
| AC-3 | 2 (A1) | `test/host-context/gate.test.ts` |
| AC-4 | 1, 2 (O5, A1, A2) | `test/host-context/gate.test.ts` |
| AC-5 | 2 (A3) | `test/machine/lifecycle.test.ts` |
| AC-6 | 2, 3 (A4) | `test/machine/lifecycle.test.ts` |
| AC-7 | 2 (A5) | `test/machine/lifecycle.test.ts` |
| AC-8 | 4 (A6) | `test/machine/lifecycle.test.ts`, `test/autonogrammer/session.test.ts` |
| AC-9 | 4 (A6, A7) | `test/autonogrammer/session.test.ts`, `test/validate/machine-input.test.ts` |
| AC-10 | 1, 3 (O4, A4) | `test/machine/lifecycle.test.ts`, `test/autonogrammer/session.test.ts`, `test/omp/dormant.test.ts` |
| AC-11 | 5 (A7) | `test/validate/machine-input.test.ts`, `test/status/machine-status.test.ts` |
| AC-12 | 1, 2, 5 (O5, A2, A7) | `test/validate/machine-input.test.ts`, `test/host-context/gate.test.ts`, `test/autonogrammer/session.test.ts` |

Every check above names ≥1 n1 criterion (AC-1..AC-12 all covered) and
exactly one n2 U7 test file; no check is untraced. The n2 U7
one-file-per-unit rule holds: each test file exercises only its own
unit's frozen interface.

## Acceptance

- All 6 steps covered: step 1 (SPE-42357), step 2 (SPE-42364),
  step 3 (SPE-42359), step 4 (SPE-42360), step 5 (SPE-42361) and
  step 6 (SPE-42362).
- Both paths' pass criteria enumerated as observable checks: the Omp
  table (O1..O7) and the Autonogrammer table (A1..A7) above.
- Sequencing stated: Omp-first then Autonogrammer then failure-mode,
  with gates G1 (import-closure dormancy proof) and G2 (machine-absent
  run) blocking order 2 until they pass.
- Refs SPE-42330 in the header.
- No new tracker (q4 `existing trackers`); no rootful machine path
  (q2 `rootless container machine`); no change to the 22-host table.
- OPEN-1..OPEN-5 (n5) remain open and block code; this plan records
  where their named picks land when closed and never redefines them.
