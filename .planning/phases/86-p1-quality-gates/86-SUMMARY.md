# Phase 86 Summary — P1 quality gates: close green-by-skip

**Status:** Complete. PR #326 merged 2026-12-10 (SPE-47109); PR #331 merged (SPE-47110); PR #330 merged (SPE-47111); gate trap fix PR #334 merged.

## Delivered

- SPE-47109: `scripts/check/live-evidence-gate.mjs` on release path (`check:gates`): fails on unproven register entries, audit limitations, gaps verdicts, stale receipts; waivers dated/owner-signed/expiring (`live-evidence-waivers.json` W-2026-12-10-01…11).
- Gate-trap fix (#334): while milestone in progress (STATE status ≠ completed), missing current-milestone audit INFO-skips instead of failing — the v13 bump initially red-blocked every PR. Stale waiver W-04 (v12 audit) removed per gate prescription. Gate exit 0 verified on repo.
- SPE-47110: coverage floors expanded 4→8 dirs (`daemon/runtime/session/lifecycle` added, measured Node v22.24.0, tolerance 1); `excludedFiles` for two in-sandbox entrypoints; dated waivers for remaining 21 dirs; `reportOnly:false` pinned by shipped-file test. CI 22.x coverage leg green on PR #331 (authority over local root-container measurement).
- SPE-47111 (honest scope): mutation survivor budget (`budgetExceeded`, `--max-survived`, default 12 = cap placeholder pending first observed count; workflow `continue-on-error` removed, summary step added — visible-red weekly run, NOT release-blocking); `breaking-guard` job inside `ci.yml` (PR-only, `fetch-depth: 0`, in `build.needs` with push-safe `always()` semantics). Release/merge blocking still requires owner-held branch protection (TD-10) — stated in PR, not claimed.

## Verification

Parent-run: scripts suites 578 pass (guards), coverage tests 36/36, gate exit 0 with 10 waived conditions, CI Verify green both Nodes on all merges.
