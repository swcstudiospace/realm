# Phase 101 Plan — fd-inheritance control channel (V18-FDPASS, SPE-49216)
Evidence: FdPassingDesign spike 2026-12-15. ABI<5 degrade already shipped (#362 P-SPE-26): rules minus CONNECT, audit records connect:false; ssh-session launches confined on ABI4 (live-verified). fd-inheritance hardens the control channel: no dial inside confinement when fd forwarding works; path-dial fallback otherwise (ABI>=5 CONNECT grant covers it).
Units:
1. Persistent transport in daemon client (pipelined frames over one socket; close -> REALM_NOT_ACTIVE).
2. stdio-host fd transport via REALM_DAEMON_FD (validate socket, fallback to dial).
3. ssh-session: pre-dialed attach fd duped to 3, CLOEXEC cleared, env handed to agent post-scrub, fdPassing audit marker, failure degrades without blocking launch.
4. landlock-launch.c fd-3 survival across exec.
5. Tests: client persistent, stdio-host fallback, ssh-session marker/spawn.
Verify: build/lint/targeted/gates + live local ssh-session run (confined agent inherits fd; realm mcp child over fd) + Muse-app probe after Phase 102.
