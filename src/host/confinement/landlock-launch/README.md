# landlock-launch

Native launcher for designated (session-wide) Muse SSH sessions. It applies a Landlock
ruleset built by the pure TypeScript rules in ../landlock-rules.ts, then execs the wrapped command
under it. Every descendant inherits the restrictions, including children the agent spawns itself.
The daemon's host git runs under the same launcher (`src/daemon/git-confinement.ts`).

## Build

`npm run build` compiles the launcher into the dist tree at
`dist/src/host/confinement/landlock-launch` — the path `realm ssh-session` resolves at runtime —
via `scripts/build/build-launcher.mjs` (also runnable alone as `npm run build:launcher`). The build
fails loudly when no C compiler is available; there is no fallback. By hand, the same compile is:

    cc -O2 -Wall -Wextra -o landlock-launch landlock-launch.c

Needs a C compiler and the kernel Landlock UAPI header (linux/landlock.h). Older headers are
tolerated: missing right constants fall back to their stable ABI bit values, and unix CONNECT is
refused at runtime when the running kernel predates Landlock ABI 9 (Linux 7.1).

## Use

    landlock-launch [--no-exec] RULES_FILE COMMAND [ARGS...]
    landlock-launch --probe-abi
    landlock-launch --probe-connect-unix

`--no-exec` additionally installs a seccomp filter that lets COMMAND start and then refuses every
further `execve`/`execveat` (EPERM), so neither it nor its forks can run a program. x86-64 and
arm64 only; elsewhere it exits 97.

`--probe-abi` prints the host kernel's Landlock ABI (the
`LANDLOCK_CREATE_RULESET_VERSION` result) as a decimal integer on stdout and exits 0,
applying no ruleset and exec'ing nothing. `realm ssh-session` probes the ABI through this
mode — Node has no Landlock syscall — and builds its rules for the probed ABI: on ABI 9 or
later the CONNECT grant below is included; below ABI 9 the rules are built without it and
the session's admission audit line records the reduced profile.

`--probe-connect-unix` prints `1` when the running kernel can restrict unix-socket
CONNECT by path — a ruleset handling only `LANDLOCK_ACCESS_FS_RESOLVE_UNIX` (Linux 7.1,
ABI 9) can be created — and `0` when the kernel refuses it with `EINVAL`, exiting 0 either
way (absence of the right is an answer, not a failure; any other error exits 97, and
`realm ssh-session` refuses the session). On an ABI 9-or-later host `realm ssh-session`
probes the right through this mode as well, and builds its rules without the CONNECT leg
when the answer is `0` — the same reduced profile as an ABI-below-9 host, recorded the
same way in the admission line.

The Landlock network rights are not used: they are port rules and never cover unix sockets
(network bit `0x4` is UDP bind from ABI 10).

RULES_FILE holds one rule per line: a kind token, one space, then an absolute path.

- RW PATH — read, write, execute, create and remove inside PATH.
- RO PATH — read, list and execute PATH; nothing written there.
- REFER PATH — traverse PATH and link or rename files into or out of it; no read or write.
- CONNECT PATH — connect to the unix socket at PATH (needs Landlock ABI 9 or later). PATH
  must be a socket. A rules file with any CONNECT line denies connecting to every other
  unix socket created outside the confined tree, by path or by abstract name.
- LIST PATH — list and traverse the directory at PATH (READ_DIR + EXECUTE only); file
  contents under it are never granted by this kind.
- FILE_RO PATH — read the one exact file at PATH (READ_FILE only); no directory rights,
  so the kernel accepts it on a regular file where RO's READ_DIR would be refused.

Blank lines are skipped. Any other line shape is a hard error.

## Failure contract

Fail-closed. Bad usage, an unreadable or malformed rules file, a missing RW or CONNECT path, a
CONNECT path that is not a socket, a CONNECT rule on a kernel below Landlock ABI 9, any Landlock
syscall failure, a failure to set `no_new_privs`, and execvp failure all print the reason to
stderr and exit 97, as does a failed ABI probe (including in `--probe-abi` mode). The command is
never exec'd unconfined. The single
tolerated miss is an RO, REFER, LIST or FILE_RO path that does not exist: granting nothing for an absent system
path (for example /opt on a minimal host) is safe.

## Limits

- Landlock restricts the wrapped process tree only. A same-user process outside the tree is not
  affected, and file descriptors opened before restrict_self are not re-checked.
- The launcher sets `no_new_privs` before restricting itself (Landlock requires it of an
  unprivileged caller), so nothing in the confined tree gains privilege through a setuid or
  file-capability binary: `sudo` does not work inside a session.
- TCP and UDP are not handled by this ruleset: raw host egress from the confined tree is a stated
  residual of the session-wide design, not something this launcher claims to close.
- The CONNECT leg has not run on a live kernel with ABI 9 or later; its ruleset is checked
  against a model of the mainline syscalls (`test/host/landlock-launch.test.ts`).
