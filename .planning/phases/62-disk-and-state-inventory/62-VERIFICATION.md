# Phase 62 Verification (hermetic slice, 2026-12-01, autonomous)

## Checks run (scoped only; no live, no full suite)

- `node --test dist/test/quotas/quotas.test.js` — 15 pass. `inventory.test.js` — 7 pass. `snapshot-gate.test.js` — 9 pass.
- `node --test dist/test/runtime/config.test.js` — 31 pass (quota section). `checkpoint-quota.test.js` — 5 pass.
- `node --test dist/test/doctor/quota-check.test.js` — 7 pass. `session-quota-usage.test.js` — 4 pass.
- `npm run lint`, `npm run check:gates` (export-usage: FsSeams/SnapshotQuotaSeams allowlisted with reason) — clean.

## Verdict

Hermetic basis VERIFIED: policy, inventory, enforcement, visibility hold with never-corrupt invariants (refuse-plus-advise, no partial write, hold-protected eviction). Criterion (1) live inventory + (2) live visibility remain LIVE-BLOCKED (window QUOTA_LIVE_62). Prior verdict: none (new phase). Standing: hermetic-complete, live-pending.

_Verifier: Omp (autonomous v11.0 run)_

## Live proof 2026-12-01 (RunQuotaLive; realmlive login shells, live tree, flock-held window, Podman 5.7.1)

`test/integration/quota-live.test.ts` — 1 pass, 0 fail, 0 skipped (gate passed, nothing skipped). Live state inventory: 1 unbound session, 0 checkpoints; stacks total 39,526,344 B (~37.7 MB, bin-dominated, matches 2026-11-29 provenance; `du` agrees). Fixture: c3 newest (402 B); while-active create → LOCK_CONFLICT, nothing written; over tightened cap → POLICY_DENIED + advice naming key + remedy; eviction oldest-first (c1 gone, c2/c3 kept), c4 refused unwritten, c3 restore byte-exact. Visibility: status usage with counts/bytes/limits + insufficient-history projection; doctor disk-quotas warn (`2 checkpoints, 804.0 B of 8.0 GB (0%), ~17 days`; state `1.2 KB of 16.0 GB (0%)`), no paths. Residue: before == after (0 containers, identical state entries). Receipts outside repo: `~realmlive/realm-evidence/quota-live-62-20261201/` (receipt.md, run.sh, driver.mjs, before/after, stdouts, live-inventory.txt). Note: client side ran the current worktree dist (phase-62 code, uncommitted) against the live-tree driver — mixed-version, passed.

Both success criteria TRUE: (1) live inventory with per-stack breakdowns recorded; quotas refuse-plus-advise past the cap without corruption. (2) status/doctor show per-project usage against quota with projected-exhaustion visibility. Phase 62 COMPLETE (hermetic + live).
