# Phase 89 Summary — Muse session-wide enforcement

**Status:** Complete (code+docs). PR #335 merged 2026-12-10 (19:02Z). Stacked on Phase 88 (#329).

## Delivered (owner HITL: session_wide, per-key forced command, writes blocked)

- `realm ssh-session --workspace <abs> -- <agent...>`: gates launch on ACTIVE conjunction — canonical root + daemon readback naming exact boundRoot/sessionId, fail-closed policy required, audit admission line appended before spawn; any failure ⇒ agent never spawned (hermetic fake-verified). Inherited `REALM_*` env scrubbed.
- Pre-exec Landlock: pure rules builder (`src/host/confinement/landlock-rules.ts`: RW bound root + /tmp only, RO system dirs + muse config, CONNECT control socket ABI≥5, REFER ancestors; no write to stateDir/audit) + native launcher (`landlock-launch.c`, strict rules-file parse, restrict_self, execvp; every failure exit 97, never unconfined). Spawn isolated in sanctioned `src/cli/ssh-spawn.ts` (eslint allowlist mirroring daemon-launch precedent; gate closure unchanged).
- `ssh-forced-command` recipe kind: receipt-owned `authorized_keys` line, foreign-duplicate refusal, uninstall removes only owned line; install-time `--workspace`/`--key-line` threaded CLI→planner (absent ⇒ usage error naming flags; planner refuses empty rather than writing wrong line). Planner folded into `src/host/recipe.ts` (1165-line allowlisted ceiling) to keep Omp extension closure at 49 (OMPR-05).
- Doctor `muse-ssh` item: never-optimistic (not-installed/unreadable/no-live-marker ⇒ warn designated-not-active, writes blocked; live marker ⇒ pass) + designated-not-active refusal hint wired through boot-observer/refusal-hint.

## Verification (parent-run on rebased union)

Build 0, lint 0, `check:gates` 0 (closure/module-size/export-usage/live-evidence INFO-skip), `check:docs` 0, targeted suites: 738 pass pre-pin-fix + 140 affected-suite pass post-fix + grammar/CLI-01 pins. Launcher smoke on this host: compiles, RW inside root OK, escape write DENIED (EACCES), CONNECT rules exit 97 on ABI-4 kernel (fail-closed by design). CI Verify green both Nodes on merge (Muse Review 429 waived).

## Honest limits / carried

- Host-tree raw egress stays open (Landlock has no network rules; agent needs provider channel) — documented residual, not claimed solved.
- CONNECT leg live-gated: this host kernel Landlock ABI 4 ⇒ full ssh-session launch refuses closed here; ABI≥5 host or fd-passing design needed for live end-to-end.
- Native launcher release shipping (`scripts/release/**`) not wired — source only, human-review follow-up.
- Live Muse-app SSH probe (key type, SSH_ORIGINAL_COMMAND shape, scp/SFTP needs, real `muse` native tools) unprobed — Phase 87 register. Tier stays config-only until then.
- Same-uid processes outside the SSH tree unaffected; in-root writes allowed by design; audit tamper by outsider detectable via hash chain, not prevented.
