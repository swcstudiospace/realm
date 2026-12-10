# Phase 89 Plan — Muse session-wide enforcement

**Requirements:** V13-MUSE (session-wide extension), uplift SPE-47281 (n5 design), SPE-47282 (n6 risks), SPE-47276 (phase issue)
**Depends on:** Phase 88 (PR #329 `muse-ssh` host id) — stacked branch.

## Waves (file-disjoint, parent-verified union)

1. W-Boundary: `src/host/confinement/landlock-rules.ts` (pure rules/availability), `landlock-launch.c` (fail-closed launcher), `test/host/confinement.test.ts`.
2. W-Trigger: `src/cli/ssh-session.ts` (conjunction gate, env scrub, injectable seams), `realm ssh-session` verb, `ssh-forced-command` recipe kind + planner, install `--workspace/--key-line` params, `test/cli/ssh-session.test.ts` (refusals spawn nothing).
3. W-StatusConnection: doctor muse-ssh presence surfacing (`readMuseSshPresence`/`museSshSessionStatus`), designated-not-active refusal hint, docs residuals + P5 status honesty.
4. Integration fixes: module-size split of recipe planner, USAGE pin update, support/registry/recipe test alignment, doctor assembly wiring for new exports.

## Acceptance (probe gate)

- P2/P8 hermetic: advisory/readback-mismatch/launcher-absent ⇒ zero spawns; success spawns once confined, env scrubbed, audit admission line first.
- P5: launcher smoke on this host — inside-root write succeeds, outside-root + setsid/env-i escape writes denied, audit-dir write denied (fs leg); CONNECT leg recorded live-gated on ABI≥5 (this host ABI 4 ⇒ exit 97 fail-closed, by design).
- P4/P7 hermetic legs via existing dispatcher/audit suites; P6 egress asserted as known-gap for host tree, sandbox-exec egress unchanged (exact 100.x only).
- Union gates green (build/lint/targeted/gates/docs/mcp) parent-verified; PR stacked on #329, merged only after #329 merges and CI green (review waived per HITL, waiver in PR body).
- No live claim: tier stays config-only until a live Muse SSH probe (Phase 87 register) passes P5 end-to-end.
