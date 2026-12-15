# Phase 102 Summary: folder pin activation + replicable install

Delivered 2026-12-15 via PR #382 (folder pin + runbook).

## What shipped

- Pin form: `realm ssh-session -- <agent...>` discovers the workspace from the
  nearest `.realm-muse-pin` (cwd and ancestors, max 16). Nearest pin wins with
  no fall-through: a present-but-invalid pin (symlink, non-regular, >4096 bytes,
  wrong owner, unreadable, multi-line/relative content) refuses the session.
  Empty pin selects its own directory; single-line absolute content selects that
  path; the result is canonicalized before the unchanged fail-closed policy,
  ACTIVE readback conjunction, broker start and Landlock rules.
- Explicit `--workspace` forced-command form unchanged; existing installs keep
  working. Entry threads `process.cwd()` into the session input.
- Runbook: `docs/integration/muse-ssh.md` - tailnet join, key-only sshd,
  install forms (explicit and pin), pin format/security, sandbox egress posture
  (no egress; broker CONNECT only on ABI >= 5; tailnet peers reachable from the
  host side only), verification checklist. App-side steps are marked operator
  setup; no official Muse app SSH page was read (mirrors the Phase 88 snippet).
- Launcher: already shipped in the release tarball via the driver protos/files
  list; doctor muse-ssh item pre-existing from Phase 88 (pin coherence is
  covered by the runbook checklist; no new doctor check was added).

## Verification

Hermetic: ssh-session suite 16/16 (4 new pin tests: empty pin above cwd,
absolute-content pin, no-pin refusal, symlink-pin refusal without fall-through);
check:docs clean; CI Verify + Muse Review passed on the merged head.
Live (2026-12-15, realmdev): both forced-command forms (explicit --workspace
and pin, pin file at $HOME naming the workspace) produced admission audit lines
`host:muse-ssh, landlockAbi:4, landlockConnect:false, broker:true` in the
realmdev audit chain, then exit 97 from the ABI4 launcher with no agent
execution and the broker directory cleaned up. In-sandbox agent execution
remains unavailable on ABI4 kernels by design (fail closed, audited).
Cleanup after proof: keys/pin removed, `realm down` run, original realmdev
policy restored.

## Residuals

- ABI < 5 hosts: reduced profile (no CONNECT leg) is audited, never silent;
  a confined agent that somehow ran below ABI 5 would have no broker grant.
- Muse app cwd behaviour is operator-reported, not product-verified.
