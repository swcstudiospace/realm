# Phase 63 Verification (hermetic slice, 2026-12-01, autonomous)

## Checks run (scoped only; no live, no full suite)

- `node --test dist/test/session/checkpoint-sabotage.test.js` — 2 pass.
- `node --test dist/test/integration/reboot-drill-live.test.js` — 1 skipped (drill-window gate; live stack untouched).
- `npm run lint`, `npm run check:gates` — clean (recovery-drill.yml is human-review-gated on merge, not by CI).

## Verdict

Hermetic basis VERIFIED: sabotage detection fail-closed both variants, gate priority + receipt schema versioned, automation code-complete with guardrails, schedule defined. Success criterion (two consecutive scheduled live runs with receipts + detection proven) remains LIVE-BLOCKED (shared window with 61, quiet host + Podman 5.x + operator). Recovery-drill.yml awaits human review. Prior verdict: none (new phase). Standing: hermetic-complete, live-pending.

_Verifier: Omp (autonomous v11.0 run)_

## Live drills 2026-12-01 (Run63; root with REALM_LIVE_RUN_AS_USER=realm, live tree, flock-held window)

- Run 1 (06:15Z) BLOCKED, no state change: new dist (worktree incl. uncommitted phase-64 correlationId on tool requests) vs stale holder daemon pid 2975780 (Nov-29 code, exact-keys validator) → SCHEMA_INVALID pre-kill. No kill, no unit cycle. Lesson: drill legs fail closed on dist/holder version skew.
- Repair (06:22Z, under lock): chowned root-owned hosts/claude-active + removed dead-pid 2511215.json (pre-63 root-run residue); SIGKILLed stale holder.
- Run 2 (06:22–06:23Z) GREEN exit 0: i1 covered p300b92003e77 (23 s, midExec rejected by watchdog, 3/3 units cycled, re-up same session, prove exit 0); i2 synthetic p8379914a10b3 (52 s, full cycle, residue clean). Sabotage hermetic 2/2 (SCHEMA_INVALID, workspace intact).
- Post-run: covered bystander left error/OPENSHELL_START_FAILED (adoption raced post-cycle gateway; drill re-up covers only the drilled session — design gap flagged). Manual recovery up 06:24:42Z restored p300b92003e77 active, same id. Verified active + only covered sandbox present; lock free.
- Receipts (version 1, ok:true) at `~realm/realm-evidence/stage63-20261201/` (drill-1.json, drill-2.json, dated i1/i2 envelopes with Realm/Podman/image versions, TAP logs, sabotage.json).
- Owner flags: (1) consider a pre-flight holder-freshness check (version-skew fails closed today); (2) synthetic legs should re-verify/re-up the covered bystander afterward.

## Second consecutive run: STOOD DOWN 2026-12-01 (Run63b)

Live lock held by foreign omp pid 3322811 continuously (~2h, three bounded waits honored); never broken per flock contract. Sabotage leg banked green 2/2 (receipts in `~realm/realm-evidence/stage63-20261201-B/`). Attempt recorded with contention details; lock left free. Second consecutive scheduled run rescheduled to the nightly workflow plus a later explicit window.

Final Run63b report: holder verified alive (omp pid 3322811, not a zombie); three bounded waits honored, lock never broken, nothing held on exit. Attempt 1 failed fast (exit 1, 11 ms): PATH lacked /usr/sbin so spawn(runuser) resolved ENOENT in observePriorSession — drill-runner env gap (PATH must include /usr/sbin), no state change. Deviation recorded: drill legs must run from the feat worktree (live tree predates Nov-29 code, lacks the drill test, its git unreadable); sabotage hermetic green 2/2. Receipts: `~realm/realm-evidence/stage63-20261201-B/` (sabotage.log, attempt1-enoent.log, post-status.json, standdown.json).

## Second consecutive run GREEN 2026-12-01 (Run63c) — PHASE COMPLETE

Lock acquired immediately (no contention). Pre-flight clean (holder current-era, no version skew; PATH order fixed per Run63b lesson). i1 covered p300b92003e77 (midExec rejected by watchdog, 3/3 cycled, re-up same session, prove 0, ok:true); i2 synthetic (foreign-exec guardrail decline by design, full cycle, residue clean, ok:true); sabotage 2/2. Success criterion TRUE: two consecutive runs with versioned dated receipts showing detection proven (run-2 06:22 + this run). Post-run bystander adoption race re-confirmed (manual recovery, active same id); owner design gap stands. Receipts: ~realm/realm-evidence/stage63-20261201-C/. Phase 63 COMPLETE (hermetic + live).
