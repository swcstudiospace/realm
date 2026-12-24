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
- LIST PATH — list and traverse the directory at PATH (READ_DIR + EXECUTE only); file
  contents under it are never granted by this kind.
- FILE_RO PATH — read the one exact file at PATH (READ_FILE only); no directory rights,
  so the kernel accepts it on a regular file where RO's READ_DIR would be refused.

Blank lines are skipped. Any other line shape is a hard error.

No kind grants device ioctl. On Landlock ABI 5 or later the launcher handles
`LANDLOCK_ACCESS_FS_IOCTL_DEV`, so a device file opened inside the confinement (`/dev/tty`
included) refuses device ioctls such as `TIOCSTI`. Descriptors inherited across exec, and every
descriptor below ABI 5, are not covered.

## Write-deny profile (muse-ssh)

The muse-ssh session (`realm ssh-session`) uses one shape from this vocabulary: a single
`RO /` line (READ_FILE | READ_DIR | EXECUTE on the whole filesystem), with `RW` lines only on
the workspace root, the session's private temporary directory, `/dev/null` (exact file),
`/dev/tty` (exact file; the rule is skipped at launch when no terminal device can be opened —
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
CONNECT rule on a kernel below Landlock ABI 5, any Landlock syscall failure, and execvp failure
all print the reason to stderr and exit 97, as does a failed ABI probe (including in
`--probe-abi` mode). The command is never exec'd unconfined. The single
tolerated miss is an RO, FILE_RO, LIST or REFER path that does not exist: granting nothing for an absent system
path (for example /opt on a minimal host) is safe. One RW exception: an RW rule naming exactly
`/dev/tty` is skipped when the device cannot be opened at launch (ENOENT, or ENXIO with no
controlling terminal); the wrapped process then gets ENXIO from its own open, which its caller
tolerates. Every other missing RW path still exits 97.

With `--rules-fd FD` the rules are read from an inherited descriptor instead of a file, which is
closed before exec; a line without its terminating newline is a hard error. `realm ssh-session`
uses this form, so no rules file exists that another process could change.

## Limits

- Landlock restricts the wrapped process tree only. A same-user process outside the tree is not
  affected, and file descriptors opened before restrict_self are not re-checked.
- TCP is not handled by this ruleset: raw host egress from the confined tree is a stated residual
  of the session-wide design, not something this launcher claims to close.
- The ABI 5 unix-connect attribute layout is mirrored locally in the C source; it still needs
  verification on a live ABI 5 or later kernel, since the development host for this change has an
  ABI 4 kernel and header.
- Subtree rules reach dynamically created entries: an RO grant on /proc covers pid entries
  created after the ruleset is built (verified with a confined probe), where an exact-file
  grant can only name entries that exist at build time. The muse-ssh policy relies on the
  subtree shape for /proc; see the header note in ../landlock-rules.ts for the disclosure.
