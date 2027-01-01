# Phase 121: Continuum reconciliation — Summary

## Status

Reconciliation core (`src/continuum/reconcile.ts`, from PR #494) completed with the shared-project write path, ledger notices and property test in the v19.0 multi-agent Realm fabric phase PR.

## Requirements

- **FAB-07** — `reconcileDeltas(base, edits)` in `src/continuum/reconcile.ts` returns the merged text, applied edits and notices; disjoint edits all apply, overlapping edits combine each edit's codeblock in arrival order, two inserts at one point both apply, malformed input is `SCHEMA_INVALID`, and no overlap is refused.
- **FAB-08** — the write path (`src/continuum/thread-write.ts`, called from `src/tools/workspace.ts`) reconciles concurrent thread edits on a shared-project Realm instead of refusing the second writer, writes the merged text atomically through the existing locked write, and appends exactly one `reconcile` notice per reconciliation on the continuum ledger (graph = project, node = file), including the threads, applied edits and overlap summary. Per-(graph, file) base/edit state lives in `src/continuum/reconcile-store.ts` under `<stateDir>/continuum/reconcile/` (0700/0600, atomic).
- **FAB-09** — determinism and losslessness are pinned by `test/continuum/reconcile.property.test.ts` (fast-check v5 `assertProperty`); a two-thread write test (`test/tools/workspace-thread.test.ts`) sees both codeblocks in the file and one ledger notice.

## What landed

- `src/continuum/ledger.ts` — replay-validated `notice` records (`reconcile` | `thread-state`) and `recordReconcileNotice` / `recordThreadStateNotice` / `notices`.
- `src/continuum/reconcile-store.ts`, `src/continuum/thread-write.ts`.
- `src/tools/workspace.ts` — threaded write path (claim takeover check, delta computation, reconcile and ledger notice).
- Tests: `test/continuum/reconcile.property.test.ts`, `test/tools/workspace-thread.test.ts`.

## Verification

- Local targeted run: 69 tests in the new phase suites passed, including the property test and the two-thread reconciliation write test.

## Known limits

- Reconciliation state persists per (graph, file) under the state directory; it does not track git-level branch merges.
