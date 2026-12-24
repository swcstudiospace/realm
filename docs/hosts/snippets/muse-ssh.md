# Muse (SSH) snippet: Realm MCP server (stdio)

Source: the Muse (SSH) section of `docs/integration/hosts.md` (Phase 88,
recorded 2026-12-10). No official Muse app or SSH documentation page was read
for this snippet, so it asserts no product URL; the app side is listed under
Open questions below. The local settings-file shape is the one documented for
Muse Code (`docs/hosts/snippets/muse-code.md`), whose host id is `muse-code`;
this host is the separate id `muse-ssh`.

Realm serves MCP over stdio through its `realm` command with the `mcp`
argument. This snippet carries no token, secret, or host path.

`realm` is not on `PATH` on the verification host. Install or link the `realm`
binary first, or give the absolute path to it in place of `realm` below.

## How this host connects

The Muse app SSHes over Tailscale into this host and drives the local agent
there, in per-project folders. Each project folder is bound as the session
workspace (its cwd): a session belongs to one project folder, and the folder
the app opens is the folder the realm serves. Activation is therefore a
per-project binding, not a single global session.

`realm host install muse-ssh` registers this host by writing the forced command
line below; it writes nothing into the local agent's user settings, so local
Muse runs are unaffected. It does not provision Tailscale, the SSH
transport, or the app side; those are the operator's host setup. The
app-side steps are an open question below, because no page describing them was
read for this snippet.

## Settings file

User settings live at `~/.config/muse/settings.json` (moved by
`XDG_CONFIG_HOME`, as for `muse-code`). The file must set
`"schema_version": 1`; a file that omits that key fails every command at
startup. Servers are declared in the `mcpServers` object, the spelling
`muse mcp add` writes; the older `mcp_servers` spelling of the same list is
superseded and must not appear in the same file (Muse reports
`ambiguous_user_key`). The entry takes `type`, `command` and `args`, and
`required: true` makes a run abort when the server fails to start.

`realm ssh-session` gives its agent a private configuration home (an
`XDG_CONFIG_HOME` override that links the account's files) whose
`muse/settings.json` carries the entry below, using the absolute Node and Realm
CLI paths. Do not merge it into `~/.config/muse/settings.json`: `realm mcp
--host muse-ssh` works only beside a session broker, so a local Muse run would
abort on it. Reinstalling removes the entry earlier releases wrote there. The
shape is:

```json
{
  "schema_version": 1,
  "mcpServers": {
    "realm": {
      "type": "stdio",
      "command": "realm",
      "args": ["mcp", "--host", "muse-ssh"],
      "required": true
    }
  }
}
```

The launcher carries the host label `--host muse-ssh`, so the default
(capability tokens enforced) admits the session attributed to `muse-ssh` and
the audit names that host. A user settings file that holds the older
`mcp_servers` spelling refuses the session with `SCHEMA_INVALID`.

## Forced-command setup (session-wide)

An SSH session for this host is designated, not merely configured: a per-key forced command in the user's `authorized_keys` runs the session wrapper (`realm ssh-session`) before the agent starts. The wrapper checks the full activation conjunction (canonical project root and readback, fail-closed policy, sandbox exec and Realm write operational, audit append operational) and execs the agent only through a small native launcher that applies a pre-exec Landlock ruleset, inherited by every descendant. On any failure the wrapper refuses to launch and the agent binary is not spawned, so designated-but-not-activated writes are blocked by construction — there is no live session to write from.

The owner edits `authorized_keys` for the Muse key themselves. Realm's install recipe writes only the snippet/key line for that key (with the absolute `realm` path resolved at install time) into the user's `authorized_keys`; it never writes `/etc/ssh`, `sshd_config`, or a global `ForceCommand`, and it does not break the owner's other shells. The line shape is:

```
command="/absolute/path/to/realm ssh-session --workspace /absolute/project/dir -- /absolute/path/to/muse",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA... muse-ssh
```

The forced command refuses anything else presented on that key (scp, SFTP, port forwarding, an arbitrary remote command). `[UNKNOWN]` whether the Muse app needs any of those, which key type it presents, and whether sessions are per-key or multiplexed.

Residuals of this mechanism, stated plainly (Phase 88 design):

- **Raw host egress by the agent tree.** Landlock has no network rules; the agent needs provider egress. Sandbox egress policy covers sandbox exec only. A compromised agent can exfiltrate over its legitimate provider channel or any host route. Closing this needs a seccomp connect-filter + provider endpoint allowlist — `[UNKNOWN]` endpoints, future work, not claimed here.
- **Same-uid processes outside the SSH tree** (other shells/logins not using the forced key) are unaffected.
- **Writes inside the bound project root** are allowed by design (including committing a secret that lives there). Credential-path denial applies to Realm `write` only, not raw confined-child reads inside the root.
- **Audit tamper by a same-uid process outside the confined tree** remains possible; inside the tree Landlock denies write to the audit dir. Chain verification detects, never prevents.
- **Availability:** the tree can kill its own `realm mcp` child; that fails closed (`REALM_NOT_ACTIVE`) but is a DoS on itself only.

Probe status: P5, the decisive raw-bypass probe (confined writes outside the root, `setsid`/`env -i` and double-fork escapes, audit tamper, in-root positive control), has not yet run. Its hermetic leg (launcher or kernel ABI absent means the wrapper refuses) and its live kernel leg are both pending and live-gated; no live pass is claimed here.

Status honesty: doctor surfacing reports this host designated-not-active until a live presence marker exists. An install receipt alone never reads as active.

Open questions (`[UNKNOWN]`): whether a dedicated Unix user for Muse SSH is acceptable in place of the per-key forced command (cleaner; changes home/state-dir ownership); the host kernel Landlock ABI and whether unix-socket CONNECT (ABI 5 or later) is available for the daemon socket grant; the real `muse` binary's native tool set on this host, which determines the live probe surface; policy `roots` coverage for arbitrary per-project folders.

## Sandbox egress to the tailnet

The sandbox denies egress by default. To reach a service on this host's
tailnet from inside the sandbox, add an exact `egressAllow` rule to the
policy: the rule's host is the exact tailnet IPv4 literal in the shared
address space (100.64.0.0/10, written `100.x.x.x`) and its port is the exact
port. No CIDR range and no wildcard is admitted (owner decision, HITL
2026-12-10: an operator-named exact tailnet IP:port only). DNS name rules are
unchanged: a hostname rule is still a hostname rule, and a tailnet address is
admitted only as the literal IP you named, never resolved from a name. See
"egressAllow" in `docs/policy-reference.md`.

## Write hashes and rollback

A Realm write returns and logs the SHA-256 of the content it wrote
(post-write hash), so the caller can verify what landed without re-reading
the file. Rollback of a single write comes from the pre-image store: the
content a write replaced is kept, and restoring it is that store's operation,
not a re-write of the new content. Whole-workspace checkpoint and restore is
a separate, CLI-only surface (`realm checkpoint`; see
`docs/checkpoint.md`): it is not an MCP tool in this snippet, so an
app-driven session cannot checkpoint the whole workspace by a tool call.

## Evidence reached

Tier: `config-only`, unproven live. The recipe writes the one forced command
line; the fixture suites that run it for this host are the ones the support
matrix names for `muse-ssh` (`docs/integration/host-support-matrix.md`). No dated
validator (T2) result and no live (T3) result is recorded for this host: on
the matrix its T2 reads `not run` and its T3 is `none-defined` (a config-only
host has no production tier defined, OQ-25-09). Nothing here claims that the
Muse app, an SSH transport over Tailscale, or a live Realm session through
either has been observed.

## Not documented

ACP: not documented in the pages read for the local agent, and no app-side
page was read for this host, so this snippet gives no ACP configuration.

## Open questions

- The Muse app side: which official page, if any, documents SSH-over-
  Tailscale sessions and per-project folders for this flow, and what app-side
  setup (host entry, key selection, folder binding) it requires. No product
  URL is asserted here because none was read.
- How the per-project cwd binding is chosen when the app opens several
  folders, and whether it can change mid-session.
- Whether the app's SSH transport forwards stdio unchanged to the local
  agent, or needs a wrapper command on this host.
- A live run: a dated T2/T3 result for `muse-ssh` against a real app SSH
  session, which the config-only tier does not yet define (OQ-25-09).
