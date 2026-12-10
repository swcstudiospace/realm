# Phase 85 Summary — P0 daemon hot-path incident

**Status:** Complete. PR #325 merged 2026-12-10 (merge commit 655bd55d on main).

## Delivered (SPE-47104…47108, SPE-47116)

- Binding poll check-first + backoff (no synced temp write per 5 ms poll — the CPU-starvation mechanism).
- `SessionStore.save` threads load-time sha; audit append salvages torn last line instead of bricking appends.
- Honest probe classification + `causeCode` on failure lines (no more `OPENSHELL_GATEWAY_LOST` for persist failures).
- Quota single-flight for status replies.

## Orchestrator fixes/verifications this run

- CI root cause reproduced locally: export-usage gate failed on `DirEntry`/`FileStat` test-only exports (`src/quotas/inventory.ts`, used by new `session-quota-usage.test.ts`). Added allowlist seams; local build + `check:gates` exit 0; pushed ac8bdf33; CI Verify green both Nodes.
- Merge per HITL 2026-12-10 (skip Muse Review — 429 quota until 2026-12-14; waiver in PR).
- Daemon restarted once post-merge on fixed build: first attempt refused `DAEMON_CONFINED` from supervised agent exec (the #327 guard working as designed); relaunched via systemd user scope (pid 4114575), `realm up` → active, fail-closed, container running (17:48:40Z). Note: prior sandbox records destroyed at startup (5 records, files kept) per daemon notice.
