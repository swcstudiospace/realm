# Phase 78 CONTEXT — Live proof, scheduled (R2) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 78 of 77-84).
Requirements source: uplift R2 spec (Uplifted Prompt, ut-492f490674)
+ ROADMAP Phase 78. Tracker: graph sub-issue SPE-43737 (n7.5);
Notion mirror `[v12 Phase 78] Live proof, scheduled (R2)`
(42cbc1a0-c7ae-81d3-adfb-e83166ca7703).

Sequencing: v11.0 hermetic-complete/live-carried; 71/72/73 live halves
pending. v11 lands first on shared files; R-phase rebases. Hermetic
register generation proceeds record-only (no live window needed);
live receipts + cold-attach drill queue for the shared live window
hermetic-first in this phase; live halves are register debt until run.

## Locked decisions (uplift Q1-Q7 defaults, repo-evidence applied)

- **D78-1 IDs**: strict slug-id regex = the repo's existing SAFE_ID
  (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`, graph-events/store/audit):
  refuse on mismatch. (Uplift Q1 default agrees in spirit; repo shape
  wins over UUIDv4-plus-slug so existing ids stay valid.)
- **D78-2 lanes**: operator lane for live proofs (shared live window,
  realmlive). Evidence: CI is GitHub-hosted ubuntu-24.04, live gates
  skip there by design (`REALM_LIVE_*`, podman-gate); no CI live lane
  exists or is created here. Drills run in the operator lane and are
  labelled as such (Uplift Q2: v11 window; CI-live-lane option is not
  satisfiable on hosted runners).
- **D78-3 envelope**: one versioned receipt envelope generalized from
  the Phase 71 attach receipt (version, environment, image digest,
  timings, verdict); receipts live OUTSIDE the repo, cited by
  date/run-id (receipts in-repo would trip host-path/docs guards).
- **D78-4 SLO**: measure-then-freeze (Uplift Q4 default): drill reports
  p50/p95 now; SLO freeze follows owner acceptance of the first
  measurements — recorded as not-done with its next action, never a
  pre-declared pass.
- **D78-5 register is generated, never hand-kept**: a checker/generator
  reads phase records and emits the register; a milestone cannot
  audit-close with unlisted debt (the generator + its test are the
  enforcement, not prose).
- **D78-6 cold-attach**: Omp cold/warm attach already measured in
  Phase 44/49/61 with `latency/baseline.json` (writer:
  `test/integration/attach-latency-live.test.ts`, gate:
  `src/doctor/latency-slo-check.ts`). This phase adds the DESKTOP
  attach matrix (cold/warm × with/without desktop) + window discipline
  rather than re-deriving Omp numbers.
- **D78-7 open**: exact live-window dates (operator schedules);
  desktop-attach probe specifics re-use the Phase 71 DesktopAttach
  paths.
