# Phase 61 Summary — Cold-attach latency measured, SLO + regression check (hermetic slice, 2026-12-01, autonomous)

Refs: ROADMAP Phase 61 (Depends: phase 60). Success criteria: (1) cold/warm definitions + preconditions, n≥20 median/p95; (2) doctor SLO row warn-only; CI perf check fails only on hermetic-timing regression.

Executed (hermetic only; live wall-clock quarantined to unopened LIVE-W61):
- U1 (SLO math + warn-only row): as-landed, no edits. `summarizeLatencies` nearest-rank p50/p95, copy-not-mutate, empty→zeros; validators; DEFAULT_LATENCY_BUDGET_MS cold-p95 180s / warm-p95 30s; `latencySloCheck` warn-only (missing/malformed/over-budget/timeout), doctor exit stays 0.
- U2 (CI timing gate): pinned HERMETIC_TIMED_SUITES to compiled hermetic suites; live files excluded by name (`LIVE_SUITE_NAME` + fail-closed guard); usage names hermetic-only contract. `scripts/check/attach-timing-gate.mjs` + test.
- U3 (perf contract): pinned-without-I/O assertions kept (BOOT_BUDGET_MS, CONTROL_TIMEOUT margin, cold-p95 ⊆ boot budget, DESKTOP window, warn-only posture); live tail skips named.
- U4 (live harness, code-complete, never executed): warm leg fixed to time the identical `upToActiveMs` operation as cold (+4/−4); n=20+20 median/p95 unblended; asserts counts/preconditions/cleanup only, never wall-clock thresholds; gate skips with first-missing-prerequisite.

Deferred: U5 live runs (n=20 cold + 20 warm on quiet Podman 5.x host → `latency/baseline.json` + dated receipt) and U6 owner acceptance + doctor wiring + closeout.
