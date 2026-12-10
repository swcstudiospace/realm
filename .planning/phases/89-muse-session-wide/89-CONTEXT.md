# Phase 89 Context — Muse session-wide enforcement

**Goal:** A Muse (muse.ai) SSH session on this host cannot bypass Realm inside a designated project folder: raw shell writes, `setsid`/`env -i` escapes, and audit tampering from inside the session tree are denied by construction, and designated-but-not-activated sessions never launch (fail-closed).

## Owner decisions (HITL 2026-12-10)

- Enforcement plane: **session-wide** (not detector-only). Mechanism: SSH forced-command wrapper + pre-exec Landlock.
- SSH identity: **per-key forced command** (`authorized_keys` line), no dedicated Unix user.
- Designated-but-not-activated writes: **blocked** until fixed; never optimistic ACTIVE.

## Design evidence (SessionWideDesign lane, 2026-12-10)

- MCP tool plane alone cannot pass raw-bypass probe P5: native host tools never traverse `realm mcp`; same residual class as Omp guard (`src/omp/plugin.ts:811-815`) minus the hook. Rejected as enforcement.
- Chosen: `realm ssh-session` forced-command wrapper runs ACTIVE conjunction (C1 canonical root+readback, C2 Landlock ruleset inherited by all descendants incl. setsid/env-i, C2b fail-closed policy, C3 exec/write operational, C4 audit append before spawn) before exec'ing the agent; any failure ⇒ agent never spawned.
- New native launcher `src/host/confinement/landlock-launch/landlock-launch.c`: strict rules-file parse, restrict_self, execvp; every failure exits 97, never execs unconfined. Orchestrator smoke 2026-12-10: compiles, RW inside root OK, escape write DENIED (EACCES), CONNECT rules on this ABI-4 kernel exit 97 fail-closed.
- Honest residuals (never claimed solved): host-tree raw egress open (Landlock has no network rules; agent needs provider channel); same-uid processes outside the SSH tree unaffected; writes inside bound root allowed by design; audit tamper by same-uid outsider detectable (hash chain), not prevented.

## Known blockers / unknowns

- This host kernel is Landlock ABI 4 (<5): unix-socket CONNECT unavailable ⇒ full ssh-session launch with CONNECT rule refuses here (fail-closed). Live P5 fs-leg proven by launcher smoke; CONNECT leg needs ABI≥5 kernel or a wrapper fd-passing design decision.
- Muse app SSH shape (key type, SSH_ORIGINAL_COMMAND, scp/SFTP/forwarding needs — forced command breaks all three unless designed around) unprobed: no live Muse session available in this run. Live probe is register work (Phase 87).
- Native binary shipping via `scripts/release/**` is high-risk-path work (human review). Phase 89 ships source + hermetic tests; release-pipeline wiring is a follow-up decision.
- Install-time params: `realm host install muse-ssh` needs `--workspace` + `--key-line` (wired in integration lane); planner refuses rather than writing a wrong line.
