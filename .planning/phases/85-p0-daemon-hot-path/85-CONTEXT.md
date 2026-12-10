# Phase 85 Context — P0 daemon hot-path incident

**Goal:** Every session stops showing Realm errors caused by the daemon hot path (2026-12-10 incident, Linear SPE-47101).

## Evidence (2026-12-10)

- Daemon burned ~105% CPU; from 13:36:10Z health probes failed `WRITE_NOT_ATOMIC` x4, session flipped active→error `OPENSHELL_GATEWAY_LOST`, then every `up` failed `WRITE_NOT_ATOMIC` in ~40 ms and every omp/muse-code boot logged `AUDIT_WRITE_FAILED`. Gateway itself Connected; doctor passes gateway+driver — `GATEWAY_LOST` was probe misclassification of internal persist failures.
- Prime mechanism: workspace-binding poll did a synced temp write + link + unlink every 5 ms for a ~215 s budget (`src/session/workspace-binding.ts`), starving the event loop. Fail-closed then surfaces errors in all sessions.
- Full narrative: Notion tracker `432bc1a0-c7ae-8132-ad9b-d554ca064df1` (Realm v13 program tracker).

## HITL decisions (2026-12-10)

- Merge on green Verify/Breaking/docs/audit CI, skipping Muse Review (429 quota exhausted until 2026-12-14T00:00:00Z); waiver recorded in PR.
- Daemon restart once, after this phase merges (not before).

## Scope (already implemented on branch `feat/v13-p0-fixes`, PR #325)

- SPE-47104 binding poll check-first + backoff; SPE-47105 SessionStore.save load-time sha; SPE-47106 audit torn-tail salvage; SPE-47107 probe classification honesty; SPE-47108 causeCode observability; SPE-47116 quota single-flight for status replies.
- CI on PR #325: Node 24 Verify failed at Gate closure (`export-usage`: `DirEntry`/`FileStat` test-only exports in `src/quotas/inventory.ts` without allowlist seams — reproduced locally 2026-12-10); Node 22 Verify cancelled during Unit tests. Fix: allowlist seams with reasons (repo convention), push, re-run CI.
