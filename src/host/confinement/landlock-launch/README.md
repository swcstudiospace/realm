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

    landlock-launch [--no-exec] (RULES_FILE | --rules-fd FD) COMMAND [ARGS...]
    landlock-launch --probe-abi
    landlock-launch --probe-connect-unix

`--no-exec` additionally installs a seccomp filter that lets COMMAND start and then refuses every
further `execve`/`execveat` (EPERM), so neither it nor its forks can run a program. x86-64 and
arm64 only; elsewhere it exits 97.

`--probe-abi` prints the host kernel's Landlock ABI (the
`LANDLOCK_CREATE_RULESET_VERSION` result) as a decimal integer on stdout and exits 0,
applying no ruleset and exec'ing nothing. `realm ssh-session` probes the ABI through this
mode — Node has no Landlock syscall — and builds its rules for the probed ABI: on ABI 9 or
later the CONNECT grant below is included. Below ABI 9 the rules are built without it, and the
session is refused unless the policy sets `allowUnrestrictedUnixSockets`; an accepted one is
not a host boundary (the agent can reach the user's sockets) and its admission audit line
records that.

`--probe-connect-unix` prints `1` when the running kernel can restrict unix-socket
CONNECT by path — a ruleset handling only `LANDLOCK_ACCESS_FS_RESOLVE_UNIX` (Linux 7.1,
ABI 9) can be created — and `0` when the kernel refuses it with `EINVAL`, exiting 0 either
way (absence of the right is an answer, not a failure; any other error exits 97, and
`realm ssh-session` refuses the session). On an ABI 9-or-later host `realm ssh-session`
probes the right through this mode as well, and builds its rules without the CONNECT leg
when the answer is `0` — the same reduced profile as an ABI-below-9 host, recorded the
same way in the admission line.

On ABI 6 (Linux 6.12) or later every ruleset, with or without CONNECT lines, also scopes signals
and abstract unix sockets: nothing in the confined tree can signal a process outside it, or connect
to an abstract socket created outside it.

The Landlock network rights are not used: they are port rules and never cover unix sockets
(network bit `0x4` is UDP bind from ABI 10).

RULES_FILE (or the `--rules-fd` stream) holds one rule per line: a kind token, one space, then an
absolute path.

- RW PATH — read, write, execute, create and remove inside PATH.
- RO PATH — read, list and execute PATH; nothing written there.
- REFER PATH — traverse PATH and link or rename files into or out of it; no read or write.
- DEV PATH — read, write and device ioctl on the one exact device file at PATH.
- CONNECT PATH — connect to the unix socket at PATH (needs Landlock ABI 9 or later). PATH
  must be a socket. A rules file with any CONNECT line denies connecting to every other
  unix socket created outside the confined tree, by path.
- LIST PATH — list and traverse the directory at PATH (READ_DIR + EXECUTE only); file
  contents under it are never granted by this kind.
- FILE_RO PATH — read the one exact file at PATH (READ_FILE only); no directory rights,
  so the kernel accepts it on a regular file where RO's READ_DIR would be refused.

Blank lines are skipped. Any other line shape is a hard error.

Only `DEV` grants device ioctl, on the one file it names. On Landlock ABI 5 or later the
launcher handles `LANDLOCK_ACCESS_FS_IOCTL_DEV`, so every other device file opened inside the
confinement refuses device ioctls. Descriptors inherited across exec, and every descriptor
below ABI 5, are not covered by Landlock.

Whatever the rules say, the launcher installs a seccomp filter that refuses `TIOCSTI` and
`TIOCLINUX` with EPERM on every descriptor, inherited ones included, so a confined program
cannot queue input for the terminal it runs on.

## Write-deny profile (muse-ssh)

The muse-ssh session (`realm ssh-session`) uses one shape from this vocabulary: a single
`RO /` line (READ_FILE | READ_DIR | EXECUTE on the whole filesystem), with `RW` lines only on
the workspace root, the session's private temporary directory, `/dev/null` (exact file),
`/dev/tty` (a `DEV` line, exact file; the rule is skipped at launch when no terminal device can be opened —
see the failure contract), the agent state dir and the `hosts/muse-ssh-active` marker dir. Per-path read grants (system dirs, `/proc`, install trees,
startup files) are covered by `RO /` and dropped by the rules builder. Overlapping rules union
in Landlock, so writes under the `RW` subtrees still succeed beneath `RO /` (probe-verified
with this launcher; the C source is unchanged — the existing `RO` kind carries the grant).

Security posture: the confined agent runs as the same uid and can therefore READ any file the
user can read — including `~/.config/realm`, daemon state, and other processes' proc files
(`environ` included). Confinement protects writes outside the `RW` set only; it is not a
read-discretion boundary. This is the user-approved design decision recorded in the header of
`../landlock-rules.ts`; callers that omit the write-deny input keep the narrow per-path shape.

## Failure contract

Fail-closed. Bad usage, an unreadable or malformed rules file, a missing RW or CONNECT path, a
CONNECT path that is not a socket, a CONNECT rule on a kernel below Landlock ABI 9, any Landlock
syscall failure, a failure to set `no_new_privs`, and exec failure all print the reason to
stderr and exit 97, as do a failed ABI probe (including in `--probe-abi` mode) and, under
`--no-exec`, an unsupported architecture, a command that cannot be opened or a seccomp filter
that cannot be installed. The command is
never exec'd unconfined. The single
tolerated miss is an RO, FILE_RO, LIST or REFER path that does not exist: granting nothing for an absent system
path (for example /opt on a minimal host) is safe. One RW exception: an RW rule naming exactly
`/dev/tty` is skipped when the device cannot be opened at launch (ENOENT, or ENXIO with no
controlling terminal); the wrapped process then gets ENXIO from its own open, which its caller
tolerates. Every other missing RW path still exits 97.

With `--rules-fd FD` the rules are read from an inherited descriptor instead of a file. FD must be
above stderr and is closed before exec; a line without its terminating newline is a hard error.
`realm ssh-session` uses this form, so no rules file exists that another process could change.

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
- Subtree rules reach dynamically created entries: an RO grant on /proc covers pid entries
  created after the ruleset is built (verified with a confined probe), where an exact-file
  grant can only name entries that exist at build time. The muse-ssh policy relies on the
  subtree shape for /proc; see the header note in ../landlock-rules.ts for the disclosure.
