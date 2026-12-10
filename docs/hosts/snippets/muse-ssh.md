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

`realm host install muse-ssh` registers this host by merging the entry below
into the local agent's user settings. It does not provision Tailscale, the SSH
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

`realm host install muse-ssh` writes this entry for you (it adds
`schema_version` only to a file it creates, and refuses while an old
`mcp_servers` entry is present). To merge it by hand, add this inside the
top-level object of `~/.config/muse/settings.json`. It is a snippet to merge
by hand, not a file to copy over an existing one:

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
the audit names that host. If an older `mcp_servers` realm entry exists,
remove it first; the installer refuses with `foreign-content` while it is
present.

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

Tier: `config-only`, unproven live. The recipe (json-merge into
`settings.json`, key `mcpServers.realm`, seed `schema_version: 1`, refusing a
file that holds `mcp_servers`) is the same recipe shape as `muse-code`; the
fixture suites that run it for this host are the ones the support matrix
names for `muse-ssh` (`docs/integration/host-support-matrix.md`). No dated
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
