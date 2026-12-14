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

Two environment variables, read once at the entry edges only (`src/cli/main.ts` for
the daemon it spawns, `src/daemon/main.ts` for the daemon itself, both through
`resolveSubstrateConfig`); no other module reads them:

- `REALM_SUBSTRATE_MCP_URL` — the `/mcp` endpoint. It must be an http(s) loopback URL
  (`127.0.0.1`, `localhost` or `::1`); anything else resolves to not configured, so
  the token is never sent off this machine.
- `REALM_SUBSTRATE_TOKEN` — the bearer substrate's `/mcp` requires. The CLI hands
  both names to a daemon it spawns through the spawn allowlist
  (`src/daemon/spawn-env.ts`), where the token is the one named credential exception.
  The token is sent only in the `Authorization` header to that loopback URL. It is
  never logged, audited or put in an error: the client logs nothing, the dispatcher
  audits no parameter summary for knowledge calls, and every failure is a catalogue
  `RealmError`, which by construction carries no runtime text.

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
| URL unset or not a loopback http(s) URL (substrate not configured) | `POLICY_DENIED` | — |
| Substrate answers 401/403 | `REALM_NOT_ACTIVE` | `POLICY_DENIED` |
| Exchange exceeds 5 s | `REALM_NOT_ACTIVE` | `TOOL_TIMEOUT` |
| Substrate down, other non-2xx, oversize (> 256 KiB), malformed or tool-error reply | `REALM_NOT_ACTIVE` | `MCP_INPUT_FAILED` |

"Substrate not configured" is the meaning of the first row, not surfaced text: a
`RealmError`'s reason always comes from the catalogue, so callers read the code.

## Tests

`test/knowledge/substrate.test.ts` runs the client and the dispatcher path against a
fake substrate (`node:http` on a loopback ephemeral port): the two-POST wire shape
and hit mapping (caps included), an SSE reply, 401, timeout, oversize, a down
endpoint, the unconfigured refusal, and a token-leak assertion over the audit log.
No test contacts a real substrate.

## Open questions

- Live proof against a running substrate on `:7410` is not yet recorded; the fake
  server pins the contract as read from the substrate source on 2026-12-14, and the
  pin must be re-verified if substrate's `memory_search` registration changes.
- Whether `kb_search` should ever gain a `docs_search`-backed substrate source is
  undecided; it would search shared datasets, which is a different promise from the
  bound workspace, so Phase 97 leaves it local.
