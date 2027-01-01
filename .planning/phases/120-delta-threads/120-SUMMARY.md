# Phase 120: Delta threads — Summary

## Status

Implemented in the v19.0 multi-agent Realm fabric phase PR (hermetic; live proof in P125).

## Requirements

- **FAB-04** — `threads.mode` (`exclusive` default | `shared`) in the policy schema and `Policy.threads`; `src/lifecycle/controller.ts` skips the one-live-sandbox-per-pinned-root workspace binding only in `shared` mode for an active registered worktree thread (`sharedThreadOf`); `exclusive` keeps today's refusal unchanged. `worktree-claim.ts` keeps the one-live-claimant-per-worktree lock and adds `assertWorktreeClaimNotTakenOver`.
- **FAB-05** — a delta thread is the worktree: `src/session/thread-registry.ts` binds `threadId` (= worktree id), `graphId`, `sessionId`, `worktreeRoot` and `state` (`active` | `released`) on top of the existing worktree registry, with an atomic 0700/0600 sidecar under `<stateDir>/threads/`; every state change appends a `thread-state` notice to the continuum ledger. `realm thread list` and `realm thread status <threadId>` (`src/cli/thread.ts`, registered in `src/cli/argv.ts` and `src/cli/main.ts`) print the fields.
- **FAB-06** — every dispatcher audit line of a threaded session carries `threadId` (`src/audit/log.ts` validates and writes it; `src/tools/dispatch.ts` and `src/tools/workspace.ts` pass the thread context); a write whose worktree claim was taken over is refused `LOCK_CONFLICT` and changes nothing.

## What landed

- `src/session/thread-registry.ts`, `src/session/worktree-claim.ts` (claim-takeover assertion), `src/lifecycle/controller.ts` (shared-mode binding lift), `src/tools/dispatch.ts`, `src/tools/workspace.ts`, `src/audit/log.ts`, `src/cli/thread.ts`, `src/cli/argv.ts`, `src/cli/main.ts`, `src/daemon/daemon.ts` (register/claim at up, release and `released` state at dispose, adoption/hydration registration).
- Tests: `test/session/thread-registry.test.ts`, `test/tools/workspace-thread.test.ts`.

## Verification

- Local targeted run: thread registry, CLI and write-attribution tests passed; the two-thread write test sees the thread id on audit entries and `LOCK_CONFLICT` on a taken-over claim.

## Known limits

- The compute driver's `workspaceHeld` refusal is unchanged; distinct worktree roots are unaffected. Two sessions sharing one identical mounted project root remain refused at the driver unless that binding is lifted in a later change.
