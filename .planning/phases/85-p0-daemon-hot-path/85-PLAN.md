# Phase 85 Plan — P0 daemon hot-path incident

**Requirements:** V13-P0 (SPE-47101, SPE-47104…47108, SPE-47116)
**Wave:** single wave, branch exists (`feat/v13-p0-fixes`, PR #325)

## Tasks

1. Fix export-usage gate: allowlist `DirEntry`/`FileStat` seams in `scripts/check/export-usage-allowlist.json` (used only by `test/daemon/session-quota-usage.test.ts`). [done 2026-12-10, in worktree]
2. Rebase/merge current `main` (edb779ff seccomp fix #327 + releases) onto branch if mergeable=UNKNOWN persists; resolve only conflicts in touched files.
3. Push; wait for Verify 22/24 + Breaking + docs + audit green (Muse Review 429 expected-fail, waived per HITL).
4. Merge-commit to main. Update Linear SPE-47101 + children status; Notion tracker addendum.
5. Restart daemon once post-merge (owner HITL); verify `realm doctor` + one host boot clean, no `WRITE_NOT_ATOMIC` storm in logs.

## Acceptance

- PR #325 merged; CI Verify green both Nodes on merge commit.
- Post-restart evidence: daemon CPU sane, host boot (omp/muse) audit lines without `AUDIT_WRITE_FAILED` for a bounded observation window.
- No claim beyond evidence: live halves not in this phase stay in Phase 87 register.
