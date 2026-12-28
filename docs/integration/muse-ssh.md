# Muse over SSH (`muse-ssh`): operator runbook

This runbook covers the folder-pin activation form of `realm ssh-session`
(Phase 102) and the operator setup around it. The host snippet
(`docs/hosts/snippets/muse-ssh.md`) is the config-only record for the
`muse-ssh` host id; this page expands the forced-command and pin mechanics.
No official Muse app or SSH documentation page was read for either page,
so app-side steps below are operator setup, listed as such, and no product
URL is asserted. Nothing here claims a live app SSH session, a Tailscale
transport, or a live Realm session through either has been observed.

## Overview

The model is a per-key SSH forced command. The operator puts one key in
the user's `authorized_keys` with a forced command that runs
`realm ssh-session`; `sshd` runs that wrapper for that key only, and the
wrapper is the root of the agent session. Every check runs before the
agent is spawned, and any refusal exits nonzero with the agent never
started (`src/cli/ssh-session.ts`).

The conjunction, in order:

1. The policy on disk is fail-closed. Advisory mode would re-open host
   writes for a designated session, so it is refused here. The default
   policy mode is fail-closed.
2. The workspace canonicalizes to one selection, and the daemon attach
   plus status readback name exactly that root and session in the active
   state. The discovered or named workspace still has to be covered by
   the policy's workspace roots; pin discovery does not bypass that gate.
3. The confinement ruleset builds and the Landlock launcher binary sits
   beside its module. Absent means refuse, never launch unconfined. The
   Landlock ABI is probed from the host kernel, never assumed. A kernel
   that cannot restrict unix-socket connect (ABI below 9) is refused with
   `POLICY_DENIED` unless the policy sets
   `allowUnrestrictedUnixSockets` to `true`, and the session is then not a
   host boundary (below).
4. One audit admission line is appended.

Only then is the agent spawned, confined, with every inherited `REALM_*`
variable scrubbed from its environment. This verb never sends `down`.

The agent gets two private per-session directories, removed when it exits:
`TMPDIR`, the only temporary space it can write (not the shared `/tmp`), and
`XDG_CONFIG_HOME`, which links the account's configuration files and holds
its own `muse/settings.json` with the `muse-ssh` realm entry. The rules reach
the launcher over an inherited descriptor, never through a file.

Two command forms name the workspace:

- Explicit form: `realm ssh-session --workspace ABSOLUTE_PATH -- muse`. The
  workspace is named in the forced command. This is the form the install
  recipe writes.
- Pin form: `realm ssh-session -- muse`. No workspace is named; it is
  discovered from a `.realm-muse-pin` file at or above the session cwd
  (see "Pin file" below). The entry supplies the process cwd; without
  one the pin form is a usage refusal and the explicit form is unaffected.

When the resolved agent is a Muse binary (`muse`, `muse-launcher` or
`muse-bin*`), its confined argv carries the probe-skip flag `--disable-sandbox`,
inserted by `ssh-session` at spawn, ahead of the caller's own args and
never duplicated when the caller already passed it. Other agents are spawned
with their arguments unchanged. Inside Landlock
confinement the agent's inner bwrap probe cannot write `uid_map`
(EACCES), so the probe is skipped; realm's Landlock rules remain the
confinement for the session. The flag exists only on this confined
muse-ssh path: the install recipe rendering and every unconfined host
launch are unchanged.

The broker relays between the confined agent and the daemon
(Phase 101 revised, `src/cli/ssh-broker.ts`). The trusted `ssh-session`
process listens on a per-session socket and, for every accepted
connection, dials the daemon control socket. It fails closed on requests:
it reads them as control frames (one JSON object per line, at most 1 MiB)
and forwards unchanged only what the agent's `realm mcp` or `realm acp`
child sends for the session's own workspace:

- `status`, `tool` and `capability-attach` (as host `muse-ssh`);
- `up`, naming the workspace root only;
- `lease` with `status`, `acquire`, `renew` or `release` (not `recover`);
- `host-boot`, which names no workspace.

Every other request, including `down`, `break-glass-approve`, any other
control method and any request naming another workspace, never reaches the
daemon. It is answered `POLICY_DENIED` when its id can be read, after the
replies already owed, and the connection is closed; an unreadable or
oversize line closes the connection without a reply. Daemon replies pass
unchanged, and the daemon's per-frame capability gate still applies. Where the kernel can restrict unix-socket connect
(Landlock ABI 9, Linux 7.1 or later, confirmed by a probe of the right
itself) the confined agent holds a CONNECT grant for the broker path only,
never for the daemon socket, so the broker process, outside the confined
tree, is the sole dialer of the daemon; other unix sockets created outside
the confined tree, by path, are refused. A broker start failure or a failed
probe fails the session closed.

On a kernel without that right (every kernel before 7.1) the session is
refused with `POLICY_DENIED` unless the policy sets
`allowUnrestrictedUnixSockets` to `true`. **A session accepted that way is
NOT a host boundary.** There is no CONNECT leg, so the confined agent can
reach the user's sockets, and through them run code outside the confinement
(for example `systemd-run --user`, a container engine or the daemon
socket). Its admission audit line records the probed ABI,
`landlockConnect: false` and `hostBoundary: false`.

On Landlock ABI 6 (Linux 6.12) or later the launcher also scopes signals
and abstract unix sockets to the confined tree, with or without the CONNECT
leg: the agent cannot signal a process outside it. Below ABI 6 it can, so
every long-lived Realm host process ignores `SIGUSR1`, which would otherwise
open the Node inspector; other Node processes of the same user are not
protected there.

The launcher sets `no_new_privs` before it applies the ruleset, which
Landlock requires of an unprivileged process. Nothing in the session gains
privilege through a setuid or file-capability binary, so `sudo` does not
work inside it.

## Directory grants

The owner may grant the session directories beyond its workspace with `realm grant-dir add` at a terminal on this
host (`docs/policy-reference.md`, `directoryGrantCeiling`). `ssh-session` reads the session's records when it builds
the confinement rules:

- A read-write grant makes that directory writable to the confined agent. The session's rules already leave the file
  system readable, so a read-only grant adds no access to the agent's own tree; it matters to the Realm tools and the
  sandbox.
- A grant made while the agent runs takes effect in its Landlock rules at the next launch, and a revoked or expired
  one stays in the running rules until the agent exits. Realm tool calls under `grants/<id8>/` follow the current
  records at once.
- If an active grant's directory was deleted or replaced by another one, the launch is refused; revoke that grant.
- A grant store that cannot be read grants nothing, and the admission line records `grantsUnreadable: true`.
  Otherwise the line lists the applied `grants` and the `grantsDeduped` ids.
- `realm grant-dir add` is refused while the policy sets `allowUnrestrictedUnixSockets` to `true`. `revoke` then
  needs a proof file the CLI writes in the state directory, which a confined session cannot.
- The broker does not forward the `directory-grants` control methods. The owner key in
  `<state dir>/grants/owner.key` is readable by the confined agent, as by every process of the same user: what keeps
  the session from granting itself directories is the broker and the CONNECT restriction, not the key.

## Operator setup

The steps in this section are operator setup on the host and in the
Muse app. Realm provisions none of the transport: the install recipe
writes only the snippet and key line for the Muse key, never the SSH
server configuration or a global forced command.

1. Tailnet (operator setup, not verified): join this host and the
   machine running the Muse app to the same tailnet. How the app side
   registers a host, selects a key, and binds a folder was not read from
   any official page for this runbook; follow the app's own current
   instructions for that side.
2. Key-only SSH (operator setup): configure the SSH server for public-key
   authentication with `PasswordAuthentication no`, and add the Muse
   key to the user's `authorized_keys` (`~/.ssh/authorized_keys`) with
   the forced command and forwarding restrictions for the form in use.
   Realm does not write the server configuration; this file edit is the
   operator's.
3. Explicit form via the installer: run
   `realm host install muse-ssh --workspace ABSOLUTE_PATH --key-line KEY_LINE`.
   The installer writes the one `authorized_keys` line Realm owns: the
   explicit `--workspace` form, with the absolute paths of `realm` and the
   agent resolved from the installing shell's PATH (it refuses when `realm`
   is not on it). The forced command runs in a shell, so these paths and
   the workspace may hold only letters, digits and `_ / . , : = @ % + -`.
   An interactive agent needs a terminal, so the line does not refuse pty.
   A wrapper script for the agent is followed to its target only when its
   `exec` line passes nothing but `"$@"`. Installing again with another key
   replaces the earlier line, so the old key loses access. The install
   refuses as `foreign-content` when a line Realm does not own already holds
   the key, whatever its options.
4. Pin form by hand: the installer writes only the explicit form, so a
   pin-form deployment is a hand-written line in `authorized_keys`:

   ```
   command="/absolute/path/to/realm ssh-session -- muse",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3... muse-ssh
   ```

   Substitute the absolute path to the `realm` binary (sshd's PATH usually
   misses per-user installs) and the operator's own key. The forced command refuses anything
   else presented on that key.
5. Policy roots: the workspace (explicit, empty-pin directory, or the
   path a pin names) must be covered by the policy's workspace roots.
   A pin pointing outside the roots is refused by the gates below, not
   adopted.

## Pin file

Name: `.realm-muse-pin`, placed in the folder that should become the
session workspace (or in a folder whose pin names the workspace).

Discovery (`resolvePinWorkspace` in `src/cli/ssh-session.ts`): walk the
session cwd and its ancestors, at most 16 directories, stopping after
the filesystem root, and take the first pin file found. The nearest pin
wins. A present-but-invalid nearest pin refuses the session with
`SCHEMA_INVALID` and never falls through to a higher ancestor pin, so a
pin planted nearer the cwd cannot be skipped by ignoring it. No pin
within the search bound also refuses with `SCHEMA_INVALID`.

Trust checks on the candidate, all required: it must be a regular file
per `lstat` (a symlink is refused, never followed), at most 4096 bytes,
and owned by the effective uid of the `ssh-session` process when that
can be reported. Unreadable, oversize, non-file, and wrong-owner pins
refuse the session.

Content: the file is read as UTF-8 and surrounding whitespace is
trimmed. An empty file names the pin's own directory. A single-line
absolute path names that path; write it as one line, for example the
canonical workspace path followed by a newline. Multi-line content,
relative paths, embedded carriage returns or line feeds, and NUL bytes
refuse the session. The chosen workspace is canonicalized with
`realpathSync` before any downstream gate sees it, and a path that does
not canonicalize refuses the session.

## Security notes

- The pin is discovery only. It takes the workspace through the same
  gates as the explicit form: the on-disk policy must be fail-closed,
  the canonical workspace must be covered by the policy's workspace
  roots, and the daemon attach plus status readback must name exactly
  that root and session in the active state (`boundRoot` and
  `sessionId`). A pin cannot widen the roots or manufacture an active
  readback.
- Sandbox egress: inside the Realm sandbox, egress is denied by
  default; reaching a tailnet service from inside the sandbox needs an
  exact `egressAllow` rule naming the literal tailnet address and port
  (see the `muse-ssh` snippet and `docs/policy-reference.md`). The
  confined agent's only unix-socket CONNECT grant is the broker path,
  where the kernel can restrict unix-socket connect. Tailnet peers, including the machine running the Muse
  app, are reachable from the host side of this flow, never from inside
  the sandbox unless an exact egress rule names them.
- Residual, stated in the snippet and unchanged by the pin form:
  Landlock has no network rules for the agent tree itself, so raw host
  egress by the confined agent over its legitimate channels is a
  residual; sandbox egress policy covers sandbox exec. Writes inside
  the bound workspace root are allowed by design. Audit tamper by a
  same-uid process outside the confined tree remains possible; inside
  the tree Landlock denies write to the audit directory.
- Terminal device: the confined agent holds read-write on the exact
  `/dev/tty` device file (muse-ssh sessions only). Without it, the
  agent's teardown open of its controlling terminal RDWR answers
  Landlock EACCES and crashes the session, where ENXIO (no controlling
  terminal) is tolerated. The grant names only that one device file —
  never `/dev` and never a `/dev/pts` subtree — and the launcher skips
  the rule when no terminal device can be opened at launch, so a host
  without one still starts the session. Accepted risk, stated plainly:
  a confined same-uid agent can write arbitrary bytes, escape
  sequences included, to the user's terminal through this grant.
  The grant carries no device ioctl: on Landlock ABI 5 or later a
  `/dev/tty` opened inside the confinement refuses `TIOCSTI` and every
  other terminal ioctl. The terminal descriptors the agent inherits
  from the session, and hosts below ABI 5, are not covered by Landlock;
  there only the kernel setting `dev.tty.legacy_tiocsti=0` blocks
  keystroke injection.

## Verification checklist

- `realm doctor` runs clean, and its host surfacing is read as written:
  this host reads designated-not-active until a live presence marker
  exists. An install receipt alone never reads as active.
- `~/.ssh/authorized_keys` holds exactly the intended forced line for
  the Muse key (explicit form from the installer, or the hand-written
  pin-form line), with port forwarding, agent forwarding, and X11
  forwarding refused.
- A `.realm-muse-pin` sits in the intended workspace: empty if the
  folder itself is the workspace, or holding the single-line canonical
  absolute path if it names another folder. The file is a regular file
  owned by the session user, not a symlink.
- Connecting with the Muse key from a subfolder of the workspace
  starts the agent once, confined, with the session cwd at the
  canonical workspace root. The audit admission line for the session
  records the probed Landlock ABI, the CONNECT state, and `broker: true`.
- Refusals, each with the agent never spawned: no pin at or above the
  cwd, a symlink or oversize pin, multi-line or relative pin content, a
  pin naming a folder outside the policy workspace roots, and an
  advisory (non-fail-closed) policy. Presenting any other command on
  the forced key is likewise refused.