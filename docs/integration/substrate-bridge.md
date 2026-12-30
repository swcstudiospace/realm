# Substrate knowledge bridge (Phase 97)

`lessons_search` can search one of two sources. The default, `"local"` (also when
`source` is absent), is the host-local lessons of Phase 96. With `"source":
"substrate"`, the daemon runs the same search against substrate memory through
`src/knowledge/substrate.ts` and returns the same hit shape: at most 20 hits, a
200-character whitespace-collapsed excerpt each. `kb_search` has no substrate source:
it stays a search of the bound workspace.

## Decision reversal (owner HITL, 2026-12-14)

`src/session/graph-mapping.ts` recorded that Realm has no Substrate/Swarm/ledger
client and that the graph/loop binding is host-supplied data. The owner reversed the
no-client part of that rule on 2026-12-14 for this one read-only search. The reversal
is narrow:

- the only client is the daemon-side search in `src/knowledge/substrate.ts`, reached
  only through the one shared tool dispatcher; nothing runs inside the sandbox, and
  no write of any kind goes to substrate;
- the graph-state mapping stays pure data with no runtime dependency, and there is
  still no Swarm or ledger client.

## Contract

Verified against the substrate source, read 2026-12-14:
`agent-substrate/packages/mcp-server/src/mcp.ts` (tool registrations) and
`agent-substrate/packages/mcp-server/src/planning/steering-tools.ts` (the
`docs_search` input shape). Production endpoint: `POST http://127.0.0.1:7410/mcp`.

- Transport: stateless streamable HTTP MCP. No session id is issued or sent; one
  search is two POSTs — `initialize`, then `tools/call`.
- Headers on both POSTs: `Content-Type: application/json`, `Accept:
  application/json, text/event-stream`, `Authorization: Bearer <token>`. A missing
  or unknown token is a plain-JSON 401.
- The one tool called is `memory_search` with arguments `{query, limit}` (limit
  1..100; the bridge sends 20). Its result is one text content block holding a JSON
  `MemorySearchReply`; the bridge reads `entries[].subject` (else `id`) as the hit
  name and `entries[].text` as the excerpt source.
- Substrate also exposes `docs_search` with arguments `{question, datasets?,
  session_id?, steering_session_id?, session_binding?, repo_id?, steering?,
  planning_hash?, context?}`. The bridge does not call it: `kb_search` remains the
  bound workspace's own markdown, not shared datasets.
- A reply may arrive as one JSON document or as SSE `data:` frames; the bridge
  parses both.

## Configuration

Three environment variables, read once at the entry edges only (`src/cli/main.ts` for
the daemon it spawns, `src/daemon/main.ts` for the daemon itself, both through
`resolveSubstrateConfig`); no other module reads them. All three are required:
without any one of them the bridge resolves to not configured.

- `REALM_SUBSTRATE_MCP_URL` — the `/mcp` endpoint. It must be an http(s) loopback URL
  (`127.0.0.1`, `localhost` or `::1`) without URL userinfo; anything else resolves to
  not configured, so the token is never sent off this machine.
- `REALM_SUBSTRATE_TOKEN` — the bearer substrate's `/mcp` requires; it is required
  alongside the URL. An unset or empty token also resolves to not configured:
  substrate refuses a missing bearer with 401, so a tokenless endpoint could never
  answer, and resolving it anyway would send query text to whatever loopback
  listener held the port. The CLI hands both names to a daemon it spawns through
  the spawn allowlist (`src/daemon/spawn-env.ts`), where the token is the one named
  credential exception. The token is sent only in the `Authorization` header to that
  loopback URL. It is never logged, audited or put in an error: the client logs
  nothing, the dispatcher audits no parameter summary for knowledge calls, and every
  failure is a catalogue `RealmError`, which by construction carries no runtime text.
- `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER` — must be exactly `1`. Plain loopback HTTP
  cannot authenticate the listener, so without this explicit acknowledgement the
  bearer would be sent to whoever happens to hold the port; absent or not `1`, the
  endpoint stays not configured and the token is never sent. An operator enabling
  the bridge must set all three variables; the CLI forwards the acknowledgement to
  a daemon it spawns only when it is already `1` in the CLI environment, and the
  spawn allowlist keeps its name for the daemon entry.

An already-running daemon keeps the endpoint its own entry resolved; changing the
variables takes effect on the next daemon start, exactly as for `REALM_SKILL_DIRS`.

## Bounds and refusals

Bounds are constants in `src/knowledge/substrate.ts`, mirroring the local knowledge
reader: a 5-second bound on the whole exchange (`withTimeout`, with the fetch aborted
at the same deadline), a 256 KiB cap on each response body, and the 20-hit /
200-character result caps. Redirects are not followed.

Every failure is a structured refusal from the one dispatcher, with no fallback to
the local source:

| Condition | Code | causeCode |
| --- | --- | --- |
| URL unset, not a loopback http(s) URL, carrying URL userinfo, token unset/empty, or `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER` not exactly `1` (substrate not configured) | `POLICY_DENIED` | — |
| Substrate answers 401/403 | `REALM_NOT_ACTIVE` | `POLICY_DENIED` |
| Exchange exceeds 5 s | `REALM_NOT_ACTIVE` | `TOOL_TIMEOUT` |
| Substrate down, other non-2xx, oversize (> 256 KiB), malformed or tool-error reply | `REALM_NOT_ACTIVE` | `MCP_INPUT_FAILED` |

"Substrate not configured" is the meaning of the first row, not surfaced text: a
`RealmError`'s reason always comes from the catalogue, so callers read the code.

## Trust boundary and residual risk

The bridge is operator opt-in: it exists only on a daemon whose entry edge was given
the three variables above, it runs daemon-side only, and it can call exactly one read-only
tool (`memory_search`), whose excerpts are capped at 20 hits of 200 characters before
they reach a caller. Three review findings (Muse, PR 357) record what that does and
does not contain:

- **The capability grant covers both lesson sources (F-5).** `lessons_search` maps
  to `knowledge.read` whatever its `source`, so a host granted `knowledge.read` can
  read substrate memory excerpts through the daemon-held bearer, not only host-local
  lessons. There is no per-source capability split. The consent point is the
  operator's: the substrate source refuses `POLICY_DENIED` until the operator
  configures the endpoint and token on that daemon, so configuring them is the act
  that extends every `knowledge.read` profile on that daemon to substrate excerpts.
  A host that must not see substrate memory must not hold `knowledge.read` on a
  daemon configured for the bridge.
- **The loopback listener is not authenticated (F-6, F-7).** `resolveSubstrateConfig`
  validates the URL string (loopback http(s), no userinfo, token required); it does
  not and cannot authenticate the process answering on that port, and plain
  loopback HTTP with a bearer has no peer authentication to check. A local
  principal who binds the configured port while substrate is down can therefore
  capture the bearer from the daemon's next search, replay it against the real
  substrate, and return forged lesson-shaped excerpts. Realm's controls bound
  where the token can go — loopback only, never to a redirect target (redirects
  are not followed, and a refused redirect is pinned by test), never into an
  error, log or audit line — but they do not prove who received it. This is the
  same trust shape as any loopback bearer service, and weaker than the control
  socket's same-user boundary (directory 0700, socket 0600): an unprivileged
  loopback TCP port can be bound by a different local user, so the token must be
  treated as a machine-local secret, not a per-user one. Operators who enable the
  bridge should keep substrate resident so its port stays bound, prefer an IP
  literal (`127.0.0.1` or `::1`) over `localhost` so no resolver sits between the
  daemon and the port, and rotate the token if either is in doubt. Forged replies
  are confined to `lessons_search` hit text — untrusted content in the same class
  as a local lesson file — because the bridge has no write or exec surface.

`kb_search` sits outside this boundary and follows the `read` tool exactly (Muse
F-4): both map to `fs.read`, both serve the bound workspace from the host with no
lifecycle state gate, and `kb_search` returns capped markdown excerpts where `read`
returns whole files, so it exposes strictly less than the `read` its capability
already grants. That parity is deliberate and pinned by test; gating `kb_search`
alone would add no containment.

## Tool receipts

With the bridge configured, `REALM_SUBSTRATE_RECEIPTS=1` (off by default, independent of the data plane) reports every
tool call that passes validation to substrate as a `tool.receipt` event (a call refused before that, such as a malformed
one, is not reported): the tool (`realm_<tool>`), its outcome, start and duration,
the argument key names, and sha256 digests of the arguments and the result, never their values. The receipt's `call_id`
is `<correlation id>.<random UUID>`, so calls that reuse a correlation id keep separate receipts. Reporting runs in the
background and never fails or delays a call; at most 256 receipts wait,
and the number that could not be delivered is printed when the session closes. Substrate stores receipt rows only with
`SUBSTRATE_TOOL_RECEIPTS` on.

## Data plane gates

With the bridge configured, `REALM_SUBSTRATE_DATAPLANE=1` also asks substrate (which must run with its data plane
on) before the daemon acts. The gates fail closed: an unreachable or refusing substrate stops the operation.

- A write or edit is refused when the session failed a narrowing policy epoch, or falls outside the epoch's write paths.
  Under one of its review paths the change is held: the call is refused until another surface approves that exact change,
  then the same call writes it. The new content (up to 64,000 characters) is sent to substrate for the reviewer. Set
  `REALM_SUBSTRATE_WRITER_SURFACE` to the substrate surface of the agent that writes, so it cannot approve its own change;
  unset, only an operator may approve. While any path is held for review, `exec` and services are refused: a command's
  writes cannot be held.
- A crew member's write claims its path; a path another member holds refuses with `LOCK_CONFLICT`. If claims cannot be
  made the write proceeds with a warning. A handoff releases the outgoing member's claims.
- `git push` is journalled with its remote, ref and old and new commits, and `rollback` lists such effects with its plan.
  A push that left the remote as it was is voided.
- A file-token broker credential is released only against a single-use lease for a secret the active policy epoch declares.

Secret values are never sent.

The daemon also runs a pass every 15 seconds and serves the `dataplane` control method:

- A broken or truncated audit chain is fenced (`<state>/audit/<session>.fence`): nothing is appended to it, so every
  action that needs an audit line is refused. The daemon proposes a new segment in a `realm.audit.prepared` event
  (head digest, segment root, gap) and writes it only after an operator reseals the case with that root. The damaged file
  is kept as `<session>.jsonl.sealed-<head>`.
- To make `git push` reversible, install an executable at `<state>/compensators/git-push` (owned by the daemon's user,
  not writable by others). An executed rollback runs it with `REALM_EFFECT_TOKEN`, `REALM_EFFECT`, `REALM_SESSION_ID`
  and `REALM_CALL_SEQ`; it must not undo twice for one token.
- When a disk or exec limit refuses work, the daemon asks for an extension and raises the limit once an operator grants
  it. It declares the host's spare disk and idle cores as `realm.host.capacity`.
- `{op: "fork", checkpointId, raceKey, workers, judge}` copies an unchanged checkpoint into sibling workspaces and brings a
  sandbox up on each. The siblings must lie inside the policy's workspace roots, so the forked workspace cannot be the
  root itself. `{op: "finish", argv}` on a fork's selection reports its verdict. The adopted fork replaces the origin's
  workspace only while the origin is unchanged; the others are destroyed and deleted.
- `{op: "export", path, destination}` copies a workspace file into quarantine, scans the copy for secret shapes and
  executables, and delivers only those bytes to an absolute destination the policy allows. A flagged file waits for an
  operator.

### Live controls

The same opt-in keeps a running sandbox in step with substrate.

- Exec steering: each `exec` is registered and can be listed, paused, resumed or stopped through the control method
  `dataplane` (`exec-list`, `exec-pause`, `exec-resume`, `exec-stop` with the exec id and a newer sequence number). After
  a daemon restart a paused command stays paused and a running one is reported lost.
- Policy epochs: once in-flight writes and execs finish, the epoch's egress list is applied to the running sandbox with
  `openshell policy set`, its write paths bound the file tools and its commands bound `exec`. A session that cannot apply a
  narrowing epoch refuses further writes and execs. The sandbox's filesystem policy is fixed until it is recreated.
- Egress tickets: a granted destination is opened in the running sandbox; a revoked or expired one is closed and the
  processes holding connections to it are killed. A host name is matched on its port and the sandbox resolver's synthetic
  address range, so a connection to another allowed name on the same port is cut with it.
- Services: `service-declare` (name, argv, optional port) runs a command that is probed, restarted within its budget and
  adopted after a daemon restart; `service-stop` ends it for good, `service-list` reports it.
- Crews: the daemon records each crew it creates, so the crew's leader can revoke a member's path claim.
- Swarm dispatch: with `REALM_SWARM_REALM`, `REALM_SWARM_ROOT` (the swarm checkout) and `SWARM_REALM_KEY_<REALM>` (at
  least 32 characters) set, the daemon announces itself to the swarm and takes dispatches with `swarm-accept`,
  `swarm-bind` and `swarm-return` (`dispatchId`, `epoch`; a return adds `summary` and `evidence`).


## Tests

`test/knowledge/substrate.test.ts` runs the client and the dispatcher path against a
fake substrate (`node:http` on a loopback ephemeral port): endpoint resolution
(loopback-only, https and `::1`, userinfo and tokenless endpoints refused as not
configured), the two-POST wire shape and hit mapping (caps, key fallbacks,
bare-array and `structuredContent` payloads, empty entries), JSON and SSE framing
(priming frames, last frame wins, frames under a JSON content type), a JSON-RPC
error at either POST, malformed/scalar/empty replies, 401/403, other non-2xx, an
unfollowed redirect, timeout, declared-length and chunked oversize, a down
endpoint, the unconfigured refusal, and a token-leak assertion over errors and the
audit log. `test/knowledge/dispatch.test.ts` pins the `kb_search`/`read` parity in a
non-active state. No test contacts a real substrate.

## Open questions

- Live proof against a running substrate on `:7410` is not yet recorded; the fake
  server pins the contract as read from the substrate source on 2026-12-14, and the
  pin must be re-verified if substrate's `memory_search` registration changes.
- Whether `kb_search` should ever gain a `docs_search`-backed substrate source is
  undecided; it would search shared datasets, which is a different promise from the
  bound workspace, so Phase 97 leaves it local.
