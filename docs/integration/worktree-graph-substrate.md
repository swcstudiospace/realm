# Worktree graph substrate

Read-only hardening note for the multi-worktree graph-state substrate (SPE-40639,
commit `00d87e1`). It adds four `src/session` modules and changes no existing-file
behaviour. Contents: [Purpose](#purpose) · [Layout](#layout) ·
[State vocabularies](#state-vocabularies) · [Fail-closed properties](#fail-closed-properties) ·
[Ultrathink handoff](#ultrathink-handoff) ·
[Pending ratification: shared-sandbox overturn](#pending-ratification-shared-sandbox-overturn) ·
[References](#references).

## Purpose

Bind worktrees to graphs and serialize one live claimant per worktree.
The three modules are `src/session/worktree-registry.ts` (registry),
`src/session/worktree-claim.ts` (claim lock) and `src/session/graph-states.ts` (pure
transition table). The earlier per-graph event log (`graph-events.ts`) is removed; phase
state is recorded by the [continuum ledger](../continuum.md).

## Layout

All state lives under `<stateDir>`; nothing is written inside any worktree root:

- `<stateDir>/worktrees/<worktreeId>.json` — one registered worktree entry
  (`schema, worktreeId, graphId, runtimeId, sessionId, worktreeRoot, sandboxName, dev, ino`).
  Directory mode `0700`, entry files mode `0600`.
- `<stateDir>/worktree-claims/<worktreeId>.lock` — the single live claimant record
  (`schema, pid, startTicks, bootId, worktreeId`), plus invisible
  `.claim.tmp-*` names during publication. Directory mode `0700`, owner files `0600`.

## State vocabularies

Per-worktree `GraphState`: `queued`, `running`, `waiting`, `reconciling`, `conflicted`,
`paused`, `failed`, `completed`. Allow-listed edges (`graph-states.ts`): `queued` →
`running, paused, failed`; `running` → `waiting, reconciling, conflicted, paused,
failed, completed`; `waiting` → `running, paused, failed`; `reconciling` → `running,
conflicted, failed, completed`; `conflicted` → `reconciling, paused, failed`; `paused`
→ `queued, running, failed`; `failed` → `queued`; `completed` → terminal. Unknown names
are illegal; `isLegalTransition` answers membership only and never throws.

`RootState` summarises the latest state of each worktree. No Realm module derives it
since the event log was removed; a consumer that does applies, in precedence order:
`idle` if no worktree has a state (the only `idle` case); `conflicted` if any latest is
`conflicted`; `reconciled` if every latest is `completed`; `progressing` if any latest
is `running`, `reconciling`, or `waiting`; `degraded` if any latest is `paused` (there
is no degraded worktree state; `paused` is the impaired marker); otherwise
`progressing`. `failed` never promotes to `degraded`.

## Fail-closed properties

- Validation runs before any filesystem touch: ids must match the safe set, paths must
  already be canonical absolute, `graphId`/`runtimeId` must be non-empty, and the registry
  entry must hold exactly the nine contract fields — else `SCHEMA_INVALID` with zero bytes
  written.
- Private storage: `0700` directories are `lstat`-checked real directories (a symlink is
  refused), entry files are forced to `0600` after open so a umask cannot widen
  them, and opens use `O_NOFOLLOW | O_NONBLOCK` so a FIFO at the path is refused rather
  than blocking the open.
- Identity is pinned: the worktree id is derived from the canonical root so aliases
  coalesce; a stored entry that names another id, directory, session, or sandbox name is
  rejected, and a moved, replaced, or linked directory fails `verifyPinnedAt`.
- One live claimant: the claim lock is published whole via `link(2)` (`EEXIST` means
  held); a lock is taken over only when its owner is provably gone (boot differs, pid
  not alive with `ESRCH`, or start time differs — `EPERM` and unreadable start times
  count as live), at most 3 takeovers, else `LOCK_CONFLICT`. Malformed locks are refused
  and never taken over. A caller with no wait budget is refused immediately; otherwise it
  polls every 50 ms until its own deadline.
- Atomicity and rollback: registry writes are atomic with a prior-hash guard and a
  conflicting re-register leaves the stored entry untouched; claim temp files are synced
  before the link and removed on every path (an unremovable temp fails the acquisition
  with `CLEANUP_FAILED` and releases a self-published lock).
- Only pre-existing catalogue codes are used (`SCHEMA_INVALID`, `LOCK_CONFLICT`,
  `PATH_ESCAPE`, `POLICY_DENIED`, `CLEANUP_FAILED`); `graph-states.ts` throws none.
  No secrets, tokens, or environment reads appear in any of the three modules.

## Ultrathink handoff

`graphId` is the join key. What lives where:

- Realm owns the worktree registry, the claim locks and the continuum ledger. Realm never
  reads tracker rows.
- Ultrathink owns plans, tracker rows, the completion gate
  (`API-UltrathinkCompletionGate`), and advisory notices. The gate never writes session
  answers.

Handoff direction: Realm exposes claimed worktrees and recorded phase transitions;
the Ultrathink gate consumes them to validate freshness and decide proceed/continue.
The exact wire shape beyond `graphId` is not yet defined and is pending with the
ratification below.

## Pending ratification: shared-sandbox overturn

Binding several worktrees — each carrying its own `sessionId`/`sandboxName` derivation —
under one `graphId` overturns the standing one-sandbox-per-session /
one-live-sandbox-per-pinned-root posture (S-08, D-46, D-47). That overturn is
**proposed, not decided**: until ratified, S-08/D-46/D-47 still govern, and this note
records no decision and edits no decision record.

## References

- `src/session/worktree-registry.ts`, `src/session/worktree-claim.ts`,
  `src/session/graph-states.ts` (SPE-40639)
- [Runtime decision](runtime-decision.md) — S-08 layering, D-46, D-47
- `docs/architecture/blueprint.md` §18 — Ultrathink completion-gate slice
