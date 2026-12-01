# Phase 61 Verification (hermetic slice, 2026-12-01, autonomous)

## Checks run (scoped only; no live, no full suite)

- `node --test dist/test/doctor/latency-slo-check.test.js` — 6 pass, 0 fail.
- `node --test dist/test/quality/realm-perf.test.js` — 12 pass, 1 skipped (live tail, named reason).
- `node --test scripts/check/attach-timing-gate.test.mjs` — 7 pass (pins suite list, live-exclusion, failure naming).
- `node scripts/check/attach-timing-gate.mjs` — hermetic timing suites pass.
- `node --test dist/test/integration/attach-latency-live.test.js` — 1 skipped (`REALM_LIVE_PRODUCTION` opt-in gate; live stack untouched).
- `npm run lint`, `npm run check:docs`, `npm run check:gates` — clean (orchestrator runs, final tree).

## Verdict

Hermetic basis VERIFIED: SLO math, warn-only posture, CI gate hermetic-only, perf pins hold, harness shape frozen with preconditions. Success criteria (1) definitions recorded + (2) warn-only row hold hermetically; criterion (1) live numbers (n≥20 median/p95) and U6 owner acceptance remain LIVE-BLOCKED (window LIVE-W61, provisioned quiet host + Podman 5.x + operator). Prior verdict: none (new phase). Standing: hermetic-complete, live-pending.

_Verifier: Omp (autonomous v11.0 run)_

## Live legs 2026-12-01 (Run61; realmlive login shells, live tree, flock-held window, Podman 5.7.1, image sha256:6272a3ac)

`test/integration/attach-latency-live.test.js` — 1 pass, 0 fail, 0 skipped (~306 s; waited out two peer runs first; 0-container residue before/after; host ambient-loaded, no live contention). Frozen definitions held (cold = daemon SIGKILLed + zero containers/sandboxes per run; warm = active session re-up; identical up-to-active op). Counts n=20 cold + n=20 warm, unblended medians: cold p50 5051 ms / p95 7792 ms (budget 180000 ms, informative); warm p50 581 ms / p95 710 ms (budget 30000 ms). Baseline v1 artifact: `~realmlive/.local/state/realm/latency/baseline.json` (recordedAt 2026-12-01T06:22:04.542Z, realmVersion 0.10.6, legs + budgetMs). Dated receipt with gate/image/podman/full 40 samples: `~realmlive/realm-evidence/stage61/20261201T062204-542Z-attach-latency.json`. No repo writes.

Remaining for closeout (U6): owner acceptance of the recorded budgets + latency note in docs (citing baseline.json) — human decisions, not agent work. Success criterion (1) numbers recorded TRUE; criterion (2) warn-only row holds hermetically.
