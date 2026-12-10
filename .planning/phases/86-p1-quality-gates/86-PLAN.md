# Phase 86 Plan — P1 quality gates

**Requirements:** V13-P1 (SPE-47102, SPE-47109, SPE-47110, SPE-47111)
**Depends on:** Phase 85 branch state known (module-size ceilings re-measured there); merge order vs #325 decided at execution by disjointness (scripts/check + package.json vs src/session|daemon|audit|quotas).

## Tasks

1. Merge PR #326 (merge commit) once Verify green; Muse Review 429 waived in PR body.
2. SPE-47110: expand `scripts/check/coverage-floors.json` coverage (raise-only via `--write` mechanics per AGENTS) and pin `reportOnly:false` test assertion. Targeted tests only.
3. SPE-47111: mutation workflow enforcement decision + breaking-guard `--enforce` in ship flow — implement only what CI config allows without owner-held settings (TD-10 stays owner's); record residual.
4. `npm run check:gates` green on final tree (parent-verified).

## Acceptance

- #326 merged; live-evidence gate runs in `check:gates` and is red only for waived/carried reasons, green-by-waiver where signed.
- SPE-47110/47111 each: implemented+tested, or carried in register with named owner — never silently dropped.
