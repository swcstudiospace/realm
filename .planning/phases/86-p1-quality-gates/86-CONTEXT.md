# Phase 86 Context — P1 quality gates: close green-by-skip

**Goal:** Quality gates cannot pass by skipping (Linear SPE-47102).

## Evidence

- PR #326 (`feat/v13-live-evidence-gate`, SPE-47109): Verify green on Node 22.x and 24.x (2026-12-10); only the 429-quota Muse Review check fails. Gate: `scripts/check/live-evidence-gate.mjs` exits 1 on unproven register entries for current milestone, audit frontmatter `accepted_limitations`/`incomplete`, in-scope VERIFICATION `gaps_found`/`human_needed`, or latest receipt `window_open=false`. Waivers: `scripts/check/live-evidence-waivers.json` W-2026-12-10-01..11 (owner-signed, expiring).
- SPE-47110 (coverage floors expand + pin `reportOnly:false`) and SPE-47111 (mutation + breaking-guard enforcement) have no PR yet — this phase implements them after #326 lands, or records them carried with owner waiver if capacity binds. No silent drops.

## HITL

- Merge #326 on green CI skipping review (2026-12-10 decision), waiver recorded in PR.
