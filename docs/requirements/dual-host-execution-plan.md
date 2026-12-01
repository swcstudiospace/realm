# Dual-host waved execution plan (n7): ordered implementation over committed inputs

Refs: SPE-42331 (parent, Waved execution plan; synthesis node n7 of graph
ut-0fecf98e5e, depending on n2+n3+n4+n5+n6 — all landed as committed docs).
Notion: https://app.notion.com/p/429bc1a0c7ae8110978af23d6d0272d9?pvs=204
Settled HITL, cited verbatim from n1: q1 `validated session host identity = machine gate`;
q2 `rootless container machine`; q3 `fail-closed-fast on machine-start failure`;
q4 `existing trackers` (no new tracker introduced).

Inputs (committed, not re-decided here): `docs/requirements/dual-host-requirements.md`
(n1, SPE-42325, R1–R7 / AC-1..AC-12), `docs/architecture/dual-host-decomposition.md`
(n2, SPE-42327, units U1..U7), `docs/requirements/dual-host-startup-options.md`
(n3, SPE-42326, selected design option (C): explicit opt-in flag layered on
validated host identity), `docs/requirements/dual-host-verification.md` (n4,
SPE-42330, checks O1..O7 / A1..A7, gates G1/G2, sequence Omp-first),
`docs/requirements/dual-host-ambiguities.md` (n5, SPE-42328, OPEN-1..OPEN-5),
`docs/requirements/dual-host-risks.md` (n6, SPE-42329, rows R1-1..R7-2).

Step order for this plan (step number in parentheses): step 1 = SPE-42371,
step 2 = SPE-42372, step 3 = SPE-42375, step 4 = SPE-42373, step 5 = SPE-42374,
step 6 = SPE-42376. No new phase numbers are invented: GSD mapping is to the
existing v11.0 phases 70–76 in `.planning/ROADMAP.md`. No product code, no
tracker creation, no rootful machine path, no change to the closed 22-host
table or the frozen hardening profile values (n1/n6 non-goals).

## Wave map (dependencies, then per-step units)

```text
Wave 1 [SPE-42371] bind phase order + tracker ground truth
  └─> Wave 2 [SPE-42372] freeze validation + redaction contract (U5 leaf)
        └─> Wave 3 [SPE-42375] validated host-context gate, default machine-off (U1)
              └─> Wave 4 [SPE-42373] Omp machine-free path (U3) + Autonogrammer
                    on-demand lifecycle (U2, U4)
                    └─> Wave 5 [SPE-42374] status + diagnostics (U6)
                          └─> Wave 6 [SPE-42376] prove both load paths +
                                bounded fail-closed machine failure (U7 + n4 gates)
Pre-code gates: OPEN-1..OPEN-5 (see gate table) block the waves named there.
Live runs serialize on the shared live lock (Phases 71 and 73 queue for the
shared live window — .planning/STATE.md milestone line); hermetic gates run first.
```

Wave order is total between waves: no wave starts until the previous wave's
exit condition holds. Within Wave 4, U3 (Omp dormancy) may land in parallel
with U2 (machine lifecycle) because U3 imports only U1 types and touches no
U2/U4 file; U4 waits for U1+U2+U5. This matches the n2 acyclic graph
(U4 calls U1, U2, U5; U2 calls U5; U6 reads U1/U2 snapshots; U7 exercises
U1..U6) and the n4 sequence (Omp-first, then Autonogrammer, then
failure-mode — n4 step 6).

## Step 1 (SPE-42371): bind phase order + tracker ground truth from ROADMAP + STATE + Linear

Purpose: freeze the tracker of record and the phase order every later wave
cites, from the same files the executor will consult. No code.

- Units: (a) tracker record; (b) phase-order record.
- Owned file: this plan (§ Step 1) + the Linear sub-issue SPE-42371 as the
  tracker row. No production or test file is owned by this step.
- Tracker ground truth (q4 `existing trackers`): Linear issue family
  SPE-42331 (parent) with children SPE-42371..SPE-42376 in the step order
  above, the .planning/v11 milestone files `.planning/ROADMAP.md` and
  `.planning/STATE.md` (current_phase 70 at plan time, milestone v11.0
  "Linux desktop in the sandbox", phases 70–76), and the committed docs
  listed in the header. One tracker: Linear + those planning files; no new
  tracker, no migration. A wave cites SPE-42331 family ids + these files.
- Phase order bound from `.planning/ROADMAP.md` (no renumbering):
  Phase 70 (RDP desktop image proof) → Phase 71 (Display transport) →
  Phase 72 (Input path) → Phase 73 (Autonogrammer interface), and
  Phase 71 → Phase 74 (Human viewer) → Phase 75 (Hardening and audit
  redaction) → Phase 76 (Docs and verification export). All phases 70–76
  show Plans: TBD at plan time — this plan orders work against those numbers
  without inventing new ones.
- Acceptance: Given the ROADMAP/STATE/Linear read When this step closes Then
  every wave in the map above names its SPE-42371..42376 sub-issue and its
  Phase 70–76 number, and no wave references a phase number outside 70–76.
- Verification command set: `grep -n "Phase 7[0-6]:" .planning/ROADMAP.md`
  and `grep -n current_phase .planning/STATE.md` (read-only; outputs the
  seven phase headings and the current phase, compared against the list
  above). Trace: n2 (all units — ordering premise), n4 step 6 sequence
  (Omp-first), Phase 70 baseline.
- Exit to Wave 2: tracker record + phase order recorded here; no code gate.

## Step 2 (SPE-42372): freeze validation + redaction contract

Purpose: freeze the one leaf contract every later unit consumes, before any
consumer is CLAIMED (n2 Unit 5). Depends on Wave 1. Blocks on OPEN-2,
OPEN-3, OPEN-5 for the values named in the gate table — the contract shape
freezes here; code that consumes the OPEN values waits for the named pick.

- Units: U5 (n2, SPE-42344) — shared validation + redaction leaf.
- Owned files (new, exclusive): `src/validate/machine-input.ts`,
  `src/validate/redact.ts`.
- Frozen interface: `validateMachineInput(input: unknown)` returning
  `{ ok: true; value: MachineInput } | { ok: false; code: "SCHEMA_INVALID" }`
  (image must be the digest-pinned runtime image, desktop variants refused;
  workspace/state-dir absolute, canonical, traversal-free, inside allowed
  roots; CPU/memory positive integers within configured bounds; credential
  paths denied) and `redactForLog(value: unknown): string` (strips
  token/key/payload; lines name only host, kid, session id, tool name,
  refusal class — `src/capability/gate.ts:7-8`).
- Acceptance: Given a desktop-variant image, or a `..`/credential path When
  `validateMachineInput` runs Then one code `SCHEMA_INVALID` and no partial
  write; Given a refused request's log/audit lines When read Then no
  token/key/payload value (n1 AC-9, AC-11, AC-12; n6 rows R5-1..R5-4, R6-3).
- Verification command set: unit tests `test/validate/machine-input.test.ts`
  (n2 U7/U5 clause); redaction grep over the new audit surface for
  token/key/payload values (n6 R6-3 residual); hermetic only — no live lock.
  Trace: n2 U5, n4 checks A7/O5 (AC-9/11/12), Phase 75 (Hardening and audit
  redaction — threat-model rows + redaction proof) for the redaction half,
  Phase 70 (image proof, digest-pinned) for the image half.
- Exit to Wave 3: U5 interface frozen and CLAIMABLE. Pre-code gates that
  still block: OPEN-2 (admitted desktop digest), OPEN-3 (machine-session
  CPU/mem — sandbox sizing is closed), OPEN-5 (per-op machine timeouts +
  orphan cleanup owner/trigger/bound). Code consuming those values waits;
  the freeze itself does not.

## Step 3 (SPE-42375): validated host-context gate, default machine-off

Purpose: the q1 gate as a standalone unit, machine-off by default, before
anything is allowed to actuate a machine. Depends on Wave 2 (U5 log shape).

- Units: U1 (n2, SPE-42339) — host-context gate.
- Owned files (new, exclusive): `src/host-context/gate.ts`,
  `src/host-context/types.ts`.
- Frozen interface: `ValidatedHostIdentity` / `HostContextDecision`
  (`machineAllowed: boolean`, `reasonCode: "admitted" | "unlabelled" |
  "unknown-host"`), `decideMachineAllowed(identity)`, `logGateDecision`.
  Default machine-off: `unlabelled` and `unknown-host` give
  `machineAllowed: false`; composes with, never replaces, the capability
  gate (`src/capability/gate.ts:1-5`, `src/capability/admit.ts:1-7`).
  Startup design is n3 option (C): both the q1 identity pass AND the
  explicit opt-in `1` (fd173ef pattern; invalid ⇒ `SCHEMA_INVALID`) are
  required before any machine reference (n3 AC-2..AC-4).
- Acceptance: Given an unlabelled identity When `decideMachineAllowed` runs
  Then `machineAllowed: false`, `reasonCode: "unlabelled"`, no actuation
  callable; Given a host id in the closed 22-host table When it runs Then
  `machineAllowed: true` and the log line names only host, session id,
  reason code (n1 AC-3, AC-4; n6 rows R1-1..R1-3).
- Verification command set: unit tests `test/host-context/gate.test.ts`
  (n2 U7/U1 clause) including the forged-host negative test
  (outside-table id ⇒ `POLICY_DENIED`, 0 spawns — n6 R1-1 residual).
  Hermetic only. Trace: n2 U1, n4 checks A1/A2/O5 (AC-3/AC-4/AC-12),
  Phase 71 (Display transport — "policy decision + token + timeout
  recorded" on the live attach; the gate is the policy half) and Phase 73
  (Autonogrammer interface — the contract surface that consumes this gate;
  consumer out of scope).
- Exit to Wave 4: one callable gate; consumers may now be CLAIMED.
  Pre-code gate: OPEN-1 (Autonogrammer signal: named operation + required
  capability + refusal code + validation seam) blocks the U4 consumer, not
  this unit.

## Step 4 (SPE-42373): Omp machine-free path + Autonogrammer on-demand lifecycle

Purpose: prove the Omp path machine-free by construction and build the only
machine-actuating path, on demand. Depends on Waves 2–3. Within the wave,
U3 ∥ U2, then U4 (needs U1, U2, U5).

- Units: U3 (n2, SPE-42342) Omp dormant load path, owned files
  `src/omp/dormant.ts`, `src/omp/dormant-types.ts` (consumes, never edits,
  `src/omp/extension.ts`); U2 (n2, SPE-42340) machine lifecycle controller,
  owned files `src/machine/lifecycle.ts`, `src/machine/states.ts`,
  `src/machine/bounds.ts`; U4 (n2, SPE-42341) Autonogrammer session path,
  owned files `src/autonogrammer/session.ts`, `src/autonogrammer/types.ts`,
  `src/autonogrammer/diagnostics.ts`.
- Frozen interfaces: U3 `proveDormantLoad(importClosure)` —
  `DormantLoadProof { machineImports, machineLatencyMs: 0, attachServed }`,
  refusing on any `src/machine/` or `src/autonogrammer/` edge in the static
  closure of `src/omp/extension.ts` (import list `src/omp/extension.ts:19-41`);
  U2 `MachineLifecycle` over the seven states
  (disabled/starting/ready/failed-to-start/stopping/stopped/orphaned-reaped)
  with explicit start/teardown bounds (rootless container only, q2; tree
  reaped before `markStopped`; expiry stays in stopping — retry resumes);
  U4 `requestMachine` / `attachMachine` / `execMachine` /
  `teardownMachine` / `unavailableMachineDiagnostic`, fail-closed with one
  catalogue code `REALM_NOT_ACTIVE` (mirroring
  `src/runtime/desktop-attach.ts:112-116`), 0 tool calls, no partial write,
  only when U1 admits and U2 is `ready`.
- Acceptance: U3 — Given the current entry import list When
  `proveDormantLoad` runs Then `machineImports` empty,
  `machineLatencyMs` 0, `attachServed` true; Given any closure containing
  `src/machine/lifecycle.ts` Then the proof fails closed naming the import.
  U2 — Given `starting` When the start window expires Then
  `failed-to-start`, 0 attach/exec, no partial state (q3); Given `ready`
  When stop runs Then `stopping` → `stopped` within stage bounds, tree
  reaped; Given an ownerless process When reaping runs Then
  `orphaned-reaped`, no attach/exec. U4 — Given U1
  `machineAllowed: false` When `execMachine` runs Then
  `code: "REALM_NOT_ACTIVE"`, `retryable: true`, 0 commands executed;
  Given U2 `ready` and a valid request Then executes within `timeoutMs`,
  `ok: true`.
- Verification command set: unit tests `test/omp/dormant.test.ts` (U3),
  `test/machine/lifecycle.test.ts` (U2), `test/autonogrammer/session.test.ts`
  (U4) (n2 U7 per-unit files); import-graph enumeration of the transitive
  static imports of `src/omp/extension.ts`; on-demand start/teardown
  observed on the live stack (machine reaches ready before exec; tree
  reaped before stopped) — live run serializes on the shared live lock,
  consumed by Wave 6's live gate, not run standalone here. Trace: n2
  U3/U2/U4, n4 checks O1..O4/O6, A1, A3, A4, A5 (AC-1/2/5/6/7/10), Phase 71
  (live attach + receipt), Phase 72 (Input path — capability-gated tools
  exec on the ready machine), Phase 73 (Autonogrammer MCP contract — the
  session path behind it).
- Exit to Wave 5: Omp dormant proof green; machine path actuates only via
  U4 under U1+U2. Pre-code gates: OPEN-1 (U4 signal), OPEN-5 (U2/U4
  per-op bounds + reaper owner/trigger/bound) block code until the named
  pick lands — they gate this wave, not Wave 3.

## Step 5 (SPE-42374): status + diagnostics

Purpose: surface realm-active and machine-state as two distinct facts; keep
the doctor desktop check last. Depends on Wave 4 (needs U1/U2 snapshots).

- Units: U6 (n2, SPE-42343) — status and diagnostics.
- Owned files (new, exclusive): `src/status/machine-status.ts`,
  `src/status/types.ts`. Reads snapshots only; owns no state.
- Frozen interface: `DualHostStatus { realmActive: boolean; machineState:
  MachineState | "not-applicable"; hostId: HostId | "unlabelled" }`,
  `dualHostStatus(realmActive, snapshot, hostId)`. A session can be
  realm-active with `machineState: "disabled"` (Omp path) or `"ready"`
  (Autonogrammer path). The doctor desktop check stays final in report order
  (`src/doctor/checks.ts:245-246`) and uses U4's diagnostic code, never
  admitting a desktop image (`src/doctor/checks.ts:861-883`).
- Acceptance: Given realm-active with no machine When `dualHostStatus` runs
  Then `realmActive: true`, `machineState: "disabled"`; Given the doctor
  report When generated Then the desktop item is final and a desktop image
  yields fail with `REALM_NOT_ACTIVE` (n1 AC-11/AC-12 observability half;
  n6 row R6-4; n3 step 5 — one startup-decision line per session through
  the gate: host id, opt-in on/off, verdict, build selected, refusal class,
  catalogue code on start failure).
- Verification command set: unit tests `test/status/machine-status.test.ts`
  (n2 U7/U6 clause, incl. doctor ordering); status-visibility checks —
  status field read on both paths (Omp: realmActive true / disabled;
  Autonogrammer: realmActive true / ready), decision-line existence per
  session, redaction grep over status/decision/audit lines. Hermetic first;
  the live status read serializes on the shared live lock with Wave 6.
  Trace: n2 U6, n4 checks O5/O7, A2, A7 (AC-4/AC-11/AC-12), Phase 74
  (Human viewer — the operator reads this surface), Phase 75 (status/
  redaction rows merged with per-row evidence).
- Exit to Wave 6: both paths report distinct, assertable state.
  Pre-code gate: OPEN-4 (mapping of the seven machine states to
  status/doctor/metrics, or an explicit "not user-visible" pick) blocks
  claiming visibility beyond `realmActive`/labels until named.

## Step 6 (SPE-42376): prove both load paths + bounded fail-closed machine failure

Purpose: run the n4 verification sequence end to end and prove the two load
paths plus the bounded fail-closed failure, in order. Depends on Wave 5.
This is the last wave; nothing below it exists in this plan.

- Units: U7 (n2, SPE-42345) behavior tests per unit, owned files
  `test/host-context/gate.test.ts`, `test/machine/lifecycle.test.ts`,
  `test/omp/dormant.test.ts`, `test/autonogrammer/session.test.ts`,
  `test/validate/machine-input.test.ts`,
  `test/status/machine-status.test.ts` (one per unit U1..U6, each testing
  only its own unit's frozen interface); plus the n4 two-gate sequence and
  the live proof runs.
- Acceptance: Given the full test run When it completes Then every unit's
  acceptance clause has ≥1 automated test naming the unit, and deleting any
  one unit's production file fails only that unit's test file (n2 U7 rule);
  Given the machine never reaches ready before the start window ends When
  the session reports startup Then it fails closed with a catalogue-coded
  refusal, 0 tool calls served, no partial state (n1 AC-8/AC-9; q3
  verbatim); Given the n4 gates G1+G2 pass Then sequence order 2 (live
  Autonogrammer) starts, and only then.
- Verification command set (the full n4 command set, in n4 step-6 sequence
  order — Omp-first, then Autonogrammer, then failure-mode):
  1. Omp machine-absent load (Gate G1 + G2): import-closure dormancy proof
     (`proveDormantLoad` empty `machineImports`) then the Omp cold-load run
     with the machine disabled/absent (no machine binary/socket/container
     runtime) — loads, tool calls succeed on the no-machine path,
     machine-off decision logged, 0 machine processes/mounts, status
     `realmActive: true` / `machineState: "disabled"` (n4 O1..O7). Live
     runs serialize on the shared live lock.
  2. On-demand start/teardown: gated start on validated host context
     (exactly one rootless container machine; none on unlabelled/unknown
     host), ready before exec, bounded start/attach/exec/teardown with
     cleanup (tree reaped before stopped, orphaned process reaped —
     n4 A1..A5). Serializes on the shared live lock (Phase 71/73 live
     window).
  3. Forced-failure fail-closed: forced start-failure inside the startup
     window → bounded logged fail-closed error (one catalogue code,
     0 tool calls, no partial state — n4 A6); refusal catalogue compared
     across both paths (n4 step 4 matrix); redaction + fs-guard checks on
     both paths (n4 A7, O5).
  4. Timeouts: per-operation evidence table (operation, bound ms,
     observed ms, served/refused, code) against the n1 R6 bound table
     (n4 step 3; every machine op named, none unbounded — OPEN-5 values
     recorded as adopted, never defaulted).
  5. Redaction: log/audit/error lines contain no token/key/payload on
     either path (n4 step 5; n6 R6-3 grep).
  6. Status visibility: per-path observable-surface table (status field,
     decision line, audit line, error code) — the operator-assertable
     surface of Wave 5 (n4 step 5).
  Trace: n2 U7 + U1..U6, n4 steps 1..6 (all 6 steps; gates G1/G2), Phase 76
  (Docs and verification export — runbook, receipts, verification export)
  as the landing place for the evidence table this wave produces.
- Exit (plan complete): n1 AC-1..AC-12 pass by their named checks, q1–q4
  picks implemented, OPEN-1..OPEN-5 closed by named picks (n5 step-6 done
  criteria); the evidence tables above are merged under Phase 76.

## Pre-code gates: n5 OPEN-1..OPEN-5 (each blocks code until a named pick closes it)

| Gate | Blocker | Blocks (wave/unit) | Closes by (named pick in n5) |
| --- | --- | --- | --- |
| OPEN-1 | Autonogrammer signal undefined: no operation, payload, capability or refusal code for "machine loads only on Autonogrammer connect" (`src/omp/t310c-surfaces.ts:196-204`, `src/runtime/desktop-attach.ts:12-14`; Phase 73 consumer out of scope, `docs/architecture/blueprint.md` §3) | Wave 4 (U4 consumer) | named operation + required capability + refusal code + validation seam (control method or transport seam) |
| OPEN-2 | Image-digest admission timing for desktop image gates: admission is `refused-until-phase-71` (`src/runtime/desktop-attach.ts:39-51`); sandbox create refuses all desktop-image variants (`src/runtime/driver/compute-driver-create.ts:21-27,137-146`); daemon admit route is the Phase 71 U2 allow path (`admitted: true` only there, `src/daemon/daemon.ts:744-766`) | Wave 2 (U5 image half) + Wave 4 (U4 attach) | the Phase 71 admission change naming the admitted desktop digest (or the recorded `sandbox/expected-digests-desktop.json` digests) and the exact comparison gate; no code admits the desktop image before it |
| OPEN-3 | Runtime CPU/mem numbers for the machine session (sandbox sizing closed and pinned: 2 nanoCpus 2e9 / 1 GiB per container, aggregate 4e9 / 4 GiB — `src/runtime/hardening.ts:70-76`) | Wave 2 (U5 sizing half) + Wave 4 (U2 create) | nanoCpus/memoryBytes (+aggregate) for the machine session, or an explicit "same as HARDENING_PROFILE" pick |
| OPEN-4 | Exact machine-state observability surface: seven machine states (n1 R3) vs five lifecycle states + two user-visible labels (`src/core/states.ts:8-14`, `src/core/status.ts:8-11`); no mapping or status/doctor/metrics field defined | Wave 5 (U6 visibility claim) | the mapping (or explicit "machine state is not user-visible" pick) + the surface (status, doctor, metrics, or none) |
| OPEN-5 | Per-operation timeout values for machine ops + orphaned-reaped cleanup owner/trigger/bound (control-method, socket, session-end stage and desktop boot/probe bounds all closed — `src/daemon/channel.ts:59-71`, `src/runtime/teardown-stages.ts:10-25,31-44`, `src/runtime/desktop-attach.ts:55-58`; machine ops themselves open) | Wave 4 (U2/U4 bounds) + Wave 6 step-6 evidence table | one named bound per machine op in ms, plus cleanup owner/trigger/bound |

Closed, not reopened: machine type closed by q2 (rootless container only,
`src/runtime/hardening.ts:63-78`); sandbox sizing closed in OPEN-3's
boundary; tracker closed by q4; done criteria closed as n1 AC-1..AC-12 +
q1–q4 + OPEN-1..OPEN-5 named picks (n5 step 6). Sandbox image digest closed
(exact configured digest,
`src/runtime/driver/compute-driver-create.ts:144-146`) — only desktop-image
admission (OPEN-2) is open.

## Traceability (every unit → n2 unit + n4 check + GSD phase)

| Plan unit | n2 unit | n4 check(s) | GSD phase |
| --- | --- | --- | --- |
| Step 1 tracker/phase bind | all U1..U7 (ordering) | step 6 sequence | 70–76 (order record) |
| Step 2 U5 validation/redaction | U5 (SPE-42344) | A7, O5 (AC-9/11/12) | 75 (redaction), 70 (image) |
| Step 3 U1 host-context gate | U1 (SPE-42339) | A1, A2, O5 (AC-3/4/12) | 71 (policy/token/timeout), 73 (contract consumer) |
| Step 4 U3 Omp dormancy | U3 (SPE-42342) | O1..O4, O6 (AC-1/2/10) | 70 (baseline), 71 (no-machine attach) |
| Step 4 U2 lifecycle | U2 (SPE-42340) | A3, A4, A5 (AC-5/6/7/10) | 71 (live attach), 72 (gated exec/input) |
| Step 4 U4 Autonogrammer path | U4 (SPE-42341) | A1..A4, A6 (AC-3..AC-10) | 72 (input tools), 73 (MCP contract) |
| Step 5 U6 status/diagnostics | U6 (SPE-42343) | O5, O7, A2, A7 (AC-4/11/12) | 74 (operator surface), 75 (threat/redaction rows) |
| Step 6 U7 tests + live proof | U7 (SPE-42345) over U1..U6 | O1..O7, A1..A7, steps 1–6, Gates G1/G2 | 76 (verification export) |

n4 coverage standing: all of n1 AC-1..AC-12 are carried by the
checks above (n4 traceability table, AC-1..AC-12 each named by steps and
by exactly one U7 test file); no unit above claims a criterion outside
n1 AC-1..AC-12 or an n2 owned file outside U1..U7.

## Acceptance (this plan)

- All 6 steps covered: SPE-42371 (step 1), SPE-42372 (step 2),
  SPE-42375 (step 3), SPE-42373 (step 4), SPE-42374 (step 5),
  SPE-42376 (step 6).
- Waves ordered with dependencies (Wave 1 → 6, total order between waves;
  U3 ∥ U2 then U4 inside Wave 4, per the n2 acyclic graph and n4
  Omp-first sequence).
- Every unit named with owned files + acceptance + a verification command
  set (Omp machine-absent load, on-demand start/teardown, forced-failure
  fail-closed, timeouts, redaction, status visibility), with live runs
  serialized on the shared live lock.
- Every unit traceable above to an n2 unit + an n4 check + a GSD phase
  70–76, with no invented phase number.
- n5 OPEN-1..OPEN-5 carried as explicit pre-code gates in the table above.
- Header refs SPE-42331 (Notion: see header).
