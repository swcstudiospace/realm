# Phase 102 Plan — folder pin activation + replicable install (V18-PIN, SPE-49217)
Evidence: PinFileDesign spike 2026-12-15.
Units:
1. Pin discovery: .realm-workspace.json ({"schema":1} only) searched upward from ssh-session cwd (realpath, never $PWD/SSH_ORIGINAL_COMMAND); nearest pin wins; daemon policy-root bind still refuses pins outside workspaceRoots (existing daemon-side enforcement, no widening).
2. Recipe/install: pin mode becomes default for muse-ssh (forced command without --workspace); existing --workspace installs keep working (compat); install CLI threads mode flag if needed.
3. Launcher shipping: pack-smoke gate asserts dist landlock-launch binary present in tarball.
4. Doctor muse-ssh coherence for pin mode (marker semantics unchanged).
5. Runbook: docs/integration/muse-ssh-runbook.md — tailscale join + exact-IP egressAllow snippet, sshd key-only setup, per-folder pin init (realm host install muse-ssh --key-line ... + pin file), verification steps, troubleshooting (ABI, fd fallback). AGENTS.md layout line for new doc.
6. Live probe support: host-side evidence checklist (doctor marker, audit lines, daemon requests) for owner's Muse-app session.
Verify: build/lint/targeted/gates/docs + local ssh-session pin-mode run from subdir + pack smoke.
