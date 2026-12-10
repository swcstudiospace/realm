# Phase 88 Context — Muse SSH connector

**Goal:** A Muse (muse.ai) app that SSHes over Tailscale into this machine and programs in per-project folders activates Realm in those folders, with sandbox confinement and honest egress.

## Current state (evidence 2026-12-10)

- Existing host `muse-code` (`src/host/runtimes.ts:311-326`, tier proven): recipe writes `settings.json` under `XDG_CONFIG_HOME/muse` with `mcpServers.realm = realm mcp --host muse-code` (`required:true`). That MCP server runs host-side under stdio — inbound SSH/Tailscale to the host is never blocked by Realm; only sandbox exec egress is policy-bound.
- Capability tokens enforce by default; a launcher without `--host` is refused `POLICY_DENIED`. Per-project activation today = run `realm mcp --host <id>` (or omp plugin autostart) with cwd/workspace bound per project (`src/cli/stdio-host.ts` boot: ensure→up→readback; policy roots in generated `config.json`).
- Egress: `src/runtime/egress.ts` D-77 refuses 100.64.0.0/10 literals (`isRoutableIpv4`, test `test/runtime/egress.test.ts:99,118` incl. `100.100.100.100`); DNS names pass lexically (supervisor resolves). No tailscale handling exists in src/test.
- Write semantics: `write` returns post-write SHA256 (`src/fs/write.ts:69-76`, wrapped `src/tools/workspace.ts:149-153`) used for optimistic concurrency (`ifMatchSha256`), audit-logged; per-tool-call rollback is a separate pre-image store keyed by correlationId (`src/rollback/store.ts`), >8 MiB unrestorable; checkpoints are whole-workspace CLI-only snapshots (`realm checkpoint create|restore`).

## HITL decisions (owner, 2026-12-10)

- New host id `muse-ssh` (flag `--muse-ssh`, displayName `Muse (SSH)`, tier config-only until live-proven) — not reuse of `muse-code`, so SSH-in Muse sessions get distinct capability-token attribution.
- D-77 amended in code: exact operator-named 100.64.0.0/10 IP:port literals admitted via `egressAllow`; no CIDR/wildcard; all other refused ranges unchanged. (Supervisor-side connect policy for CGNAT destinations remains a live-verification item, Phase 87 register if unproven.)
- Per-project-folder activation: `realm host install muse-ssh` registers the launcher; sessions run from the project folder so workspace pinning binds that folder's sandbox.
## Linear tracking

- Muse connector: **SPE-47276** (created 2026-12-10, team SPE, priority High).
- Phase 88 merge on green CI skipping review (HITL waiver in PR body).
## Enforcement plane decision (owner HITL 2026-12-10, uplift Q1/Q2)

- Q1 `session_wide`: build session-wide enforcement for Muse SSH sessions (not detector-only). Design lane: evaluate existing mechanisms (MCP tool plane, SSH forced-command/shell wrapper, driver seccomp) against raw-bypass probe P5; ACTIVE only as conjunction (canonical root + enforcement covering unwrapped children + exec/write operational + audit append).
- Q2 `blocked`: designated-but-not-activated writes blocked until fixed; no unsandboxed fallback.
- Egress exception (exact 100.x IP) stands per earlier owner answer; uplift "no egress" default superseded by that explicit answer.
