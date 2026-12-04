# Phase 63 Summary — Automated recovery drills, with sabotage detection (hermetic slice, 2026-12-01, autonomous)

Refs: ROADMAP Phase 63 (Depends: phase 60; shares the live window with 61). Success criterion: drills run on the release line with versioned receipts per run; two consecutive scheduled runs recorded with detection proven.

Executed (hermetic only; live drill legs quarantined, never fired):
- U1 (sabotage proof, verified as-landed): sabotaged manifest → SCHEMA_INVALID via parseManifest; sabotaged tree file → SCHEMA_INVALID via staged scan + sameEntries before any move; workspace byte-identical, no .restore-* residue; decision B (quarantine-on-restore) recorded OPEN with its three questions; no quarantine code exists in src/.
- U2 (drill gate + receipt contract): DrillReceipt versioned (`version: 1`, bump-when-shape-changes); skip-reason priority; DrillMode covered|synthetic with deviation recording.
- U3 (drill automation, code-complete, never executed): warm-leg-style guardrails — pre-kill workload guardrail (zero tool.result for exec/write or abort covered run), holder resolution by baseline diff + socket match, reboot sim, re-up expecting same session, residue check.
- U4 (schedule wiring): new `.github/workflows/recovery-drill.yml` (weekly Sunday 05:00 UTC + dispatch; builds, runs hermetic sabotage proof, runs gated drill file, `always()` receipt writer with 90-day artifact; one-at-a-time concurrency). Human review required (touches `.github/`).

Deferred: U5 live execution — two consecutive scheduled runs with versioned dated receipts (Realm + Podman + image versions, tree-died-by-watchdog, checkpoint match, sabotage SCHEMA_INVALID with workspace intact).
