# Quick summary: broker write createMode (PR #396)

**Landed:** 2026-12-16, merge commit `29acf624`, Muse Code Review 5/5 (round 1, 0 findings), all CI green.

## Defect

Files created through the Realm broker write surface landed `root:root 0600`:
`src/fs/atomic-write.ts` applied `TEMP_FILE_MODE` (0600) as the final mode for every
new file, while edits preserved the existing mode. The broker runs host-side as root
and the sandbox workload runs as uid 1001, so broker-created files were unreadable to
the workload. Diagnosed 2026-12-17 by the Substrate v1.17 MF closure takeover
(Stage 1), whose MF14 implementation was blocked on it.

## Fix

Opt-in `createMode` on the atomic write path, fail-closed default:

- `src/fs/atomic-write.ts` — `AtomicWriteOptions.createMode?: number`; a new file
  takes `options.createMode ?? TEMP_FILE_MODE`; the temp file is still created 0600
  and the existing `fchmodSync` sets the final mode; an existing file's bits always
  carry over.
- `src/fs/write.ts` — `LockedWriteOptions.createMode?: number`, passed through.
- `src/tools/workspace.ts` — the write handler passes `WORKSPACE_CREATE_MODE = 0o644`.
  Internal stores (keyring, identity registry, session/workspace/worktree registries,
  workspace pin, runner record, openshell, seccomp delivery) do not opt in and keep
  0600. Edits are unaffected: the edit handler requires an existing target.

## Verification

- 8 new tests (atomic-write createMode honoured/default/ignored-on-replace;
  lockedWrite pass-through/default/preserve; workspace write lands 0644; edit
  preserves mode). Targeted run 62/62 pass; `npm run build` exit 0; ESLint on the
  changed files exit 0.
- Full suite 7214 tests, 7105 pass, 8 fail — all 8 accounted for: CAPT-06,
  host-binaries timeout, E4, E9 pass in isolation (load flakes); CLI-03 passes in
  isolation on pristine main and on the branch (known flaky); escape/d-spike,
  escape/matrix and quotas-live fail identically on pristine origin/main `decd92e9`
  (pre-existing, verified by stash/rebuild/compare this run).
- Deploy: live checkout fast-forwarded by detach at origin/main `29acf624` +
  `npm run build` (exit 0); no daemon restart was needed.
- Live proof: a new file created through the connector helper's muse-ssh write
  surface in the agent-realm sandbox landed `-rw-r--r-- 1 root root` (0644),
  sha256 matching the write result; removed host-side afterwards.
