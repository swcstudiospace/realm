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
