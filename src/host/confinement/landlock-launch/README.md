# landlock-launch

Native launcher for designated (session-wide) Muse SSH sessions. It applies a Landlock
ruleset built by the pure TypeScript rules in ../landlock-rules.ts, then execs the wrapped command
under it. Every descendant inherits the restrictions, including children the agent spawns itself.

## Build

`npm run build` compiles the launcher into the dist tree at
`dist/src/host/confinement/landlock-launch` — the path `realm ssh-session` resolves at runtime —
via `scripts/build/build-launcher.mjs` (also runnable alone as `npm run build:launcher`). The build
fails loudly when no C compiler is available; there is no fallback. By hand, the same compile is:

    cc -O2 -Wall -Wextra -o landlock-launch landlock-launch.c

Needs a C compiler and the kernel Landlock UAPI header (linux/landlock.h). Older headers are
tolerated: missing right constants fall back to their stable ABI bit values, and unix CONNECT is
refused at runtime when the running kernel predates Landlock ABI 5.

## Use

    landlock-launch RULES_FILE COMMAND [ARGS...]
    landlock-launch --probe-abi

`--probe-abi` prints the host kernel's Landlock ABI (the
`LANDLOCK_CREATE_RULESET_VERSION` result) as a decimal integer on stdout and exits 0,
applying no ruleset and exec'ing nothing. `realm ssh-session` probes the ABI through this
mode — Node has no Landlock syscall — and builds its rules for the probed ABI: on ABI 5 or
later the CONNECT grant below is included; below ABI 5 the rules are built without it and
the session's admission audit line records the reduced profile.

RULES_FILE holds one rule per line: a kind token, one space, then an absolute path.

- RW PATH — read, write, execute, create and remove inside PATH.
- RO PATH — read, list and execute PATH; nothing written there.
- REFER PATH — traverse PATH and link or rename files into or out of it; no read or write.
- CONNECT PATH — connect to the unix socket at PATH (needs Landlock ABI 5 or later).

Blank lines are skipped. Any other line shape is a hard error.

When the environment carries `REALM_DAEMON_FD=3`, the launcher treats fd 3 as the
fd-inherited daemon control socket (V18-FDPASS): ssh-session opens one persistent daemon
connection, passes it to the launcher as fd 3 through the spawn stdio list, and the launcher
clears `FD_CLOEXEC` on fd 3 before exec so the same connection reaches the agent, whose realm
child then speaks the control channel over it instead of dialling the socket path. The launcher
closes no inherited fds, so fd 3 would survive regardless; the explicit clear keeps the
guarantee local to the fd channel. Any other fd value, and a missing fd 3, change nothing: the
agent entry validates the fd itself and falls back to path dials.

## Failure contract

Fail-closed. Bad usage, an unreadable or malformed rules file, a missing RW or CONNECT path, a
CONNECT rule on a kernel below Landlock ABI 5, any Landlock syscall failure, and execvp failure
all print the reason to stderr and exit 97, as does a failed ABI probe (including in
`--probe-abi` mode). The command is never exec'd unconfined. The single
tolerated miss is an RO or REFER path that does not exist: granting nothing for an absent system
path (for example /opt on a minimal host) is safe.

## Limits

- Landlock restricts the wrapped process tree only. A same-user process outside the tree is not
  affected, and file descriptors opened before restrict_self are not re-checked.
- TCP is not handled by this ruleset: raw host egress from the confined tree is a stated residual
  of the session-wide design, not something this launcher claims to close.
- The ABI 5 unix-connect attribute layout is mirrored locally in the C source; it still needs
  verification on a live ABI 5 or later kernel, since the development host for this change has an
  ABI 4 kernel and header.
