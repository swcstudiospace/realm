// Substrate knowledge bridge (Phase 97, V15-KNOW): the read-only client behind
// lessons_search with source "substrate". It runs on the daemon side only, never inside
// the sandbox, and reads no process environment: the endpoint and its bearer token
// arrive as a SubstrateConfig an entry edge resolved (resolveSubstrateConfig takes the
// environment as a value, like resolveSkillDirs in ./local.js).
//
// Contract, verified against agent-substrate packages/mcp-server/src/mcp.ts on
// 2026-12-14: POST <REALM_SUBSTRATE_MCP_URL> (production: http://127.0.0.1:7410/mcp) is
// stateless streamable HTTP MCP with no session id; each search is two POSTs, an
// initialize then a tools/call, under Content-Type application/json, Accept
// application/json and text/event-stream, and Authorization: Bearer <token> (a missing
// or unknown token is a plain-JSON 401). The one tool this bridge calls is
// memory_search{query, limit} (limit 1..100; the reply's text content is a JSON
// MemorySearchReply whose entries carry subject and text). Substrate also exposes
// docs_search{question, datasets?, ...}; it is deliberately not called here, because
// kb_search stays a search of the bound workspace, not of shared datasets.
//
// Decision reversal (owner HITL, 2026-12-14): src/session/graph-mapping.ts recorded
// "Realm has no Substrate/Swarm/ledger client". That no-client rule is reversed for
// this one read-only search; the graph-state mapping itself stays pure data with no
// runtime dependency (see docs/integration/substrate-bridge.md).
//
// Bounds are constants, mirroring ./local.js: at most 20 hits with a 200-character
// excerpt each, a 5-second bound on the whole exchange, and a 256 KiB cap on each
// response body. Failures are catalogue errors only — no response text, no endpoint
// and above all no token ever enters an error, a log line or an audit line (this
// module logs nothing): an unconfigured bridge is POLICY_DENIED ("substrate not
// configured" — that is this refusal's meaning; the surfaced reason text is the
// catalogue's, as for every RealmError), and a down, refusing or malformed substrate
// is REALM_NOT_ACTIVE with a catalogue causeCode (POLICY_DENIED for a 401/403,
// TOOL_TIMEOUT for a timeout, MCP_INPUT_FAILED for anything else unusable).

import { makeRealmError, RealmError } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import { withTimeout } from "../core/timeout.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { KnowledgeSearchHit, KnowledgeSearchValue } from "./local.js";

// The daemon-side substrate endpoint one search runs against. The token is the
// loopback bearer substrate's /mcp requires; it is sent only in the Authorization
// header and is never copied into an error, a log or an audit line. It is sent
// only after the operator explicitly acknowledges the loopback peer-identity
// residual risk (REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER="1"): plain loopback HTTP
// cannot authenticate the listener, so without that opt-in the bridge resolves
// to not configured and the token is never sent. timeoutMs is a test seam;
// production resolution always uses DEFAULT_TIMEOUT_MS.
export interface SubstrateConfig {
  readonly url: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  // The operator opted this daemon into the substrate data plane (REALM_SUBSTRATE_DATAPLANE="1"): its write, push and
  // credential gates then ask substrate and refuse when it does not answer (src/knowledge/dataplane.ts).
  readonly dataplane?: boolean;
  // The substrate surface of the agent whose writes this daemon makes (REALM_SUBSTRATE_WRITER_SURFACE). A change held
  // for review may not be approved by it; unset, only an operator may approve.
  readonly writerSurface?: string;
  // The operator opted this daemon into reporting a tool receipt per finished call (REALM_SUBSTRATE_RECEIPTS="1",
  // src/knowledge/receipts.ts).
  readonly receipts?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const RESPONSE_MAX_BYTES = 256 * 1024;
const SEARCH_MAX_HITS = 20;
const EXCERPT_CHARS = 200;
const NAME_MAX_CHARS = 256;
// The loopback hosts a substrate endpoint may name. The token is a credential, so it
// is never sent off this machine: a non-loopback URL resolves to "not configured".
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  "127.0.0.1": true,
  localhost: true,
  "::1": true,
  "[::1]": true,
};

// The explicit operator acknowledgement for the loopback peer-identity residual
// risk (F-8): the bearer is sent over plain loopback HTTP to whatever listener
// answers on the configured port, so resolving the bridge without this opt-in
// would treat an unauthenticated peer as the intended service. Absent or not
// "1", resolveSubstrateConfig returns undefined and nothing is sent.
const SUBSTRATE_ALLOW_LOOPBACK_BEARER_ENV = "REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER";

// The substrate endpoint of one host, resolved from the environment an entry edge
// read. REALM_SUBSTRATE_MCP_URL unset, empty, unparsable, not http(s), not loopback
// or carrying URL userinfo is undefined (not configured). REALM_SUBSTRATE_TOKEN is
// required with the URL: substrate's /mcp refuses a missing bearer with 401, so a
// tokenless endpoint could never answer, and resolving it anyway would send query
// text to whatever loopback listener held the port. An unset or empty token is
// therefore also "not configured", refused locally before anything is sent.
// REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER must be exactly "1" as well (F-8): plain
// loopback HTTP cannot authenticate the listener, so without that explicit
// operator acknowledgement the endpoint stays not configured and the token is
// never sent to whoever happens to hold the port.
export function resolveSubstrateConfig(env: EnvironmentLike): SubstrateConfig | undefined {
  const raw = env["REALM_SUBSTRATE_MCP_URL"]?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || LOOPBACK_HOSTS[parsed.hostname] !== true) {
    return undefined;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }
  const token = env["REALM_SUBSTRATE_TOKEN"]?.trim();
  if (token === undefined || token === "") {
    return undefined;
  }
  if (env[SUBSTRATE_ALLOW_LOOPBACK_BEARER_ENV] !== "1") {
    return undefined;
  }
  const base: SubstrateConfig = { url: parsed.href, token, ...(env["REALM_SUBSTRATE_RECEIPTS"]?.trim() === "1" ? { receipts: true } : {}) };
  if (env["REALM_SUBSTRATE_DATAPLANE"]?.trim() !== "1") {
    return base;
  }
  const writerSurface = env["REALM_SUBSTRATE_WRITER_SURFACE"]?.trim();
  return { ...base, dataplane: true, ...(writerSurface === undefined || writerSurface === "" ? {} : { writerSurface }) };
}

// One lessons search against substrate memory: tools/call memory_search{query, limit: 20}, normalized to the local
// search hit shape (at most 20 hits, 200-character whitespace-collapsed excerpts). Throws only catalogue RealmErrors.
export async function searchSubstrateLessons(
  config: SubstrateConfig | undefined,
  query: string,
): Promise<KnowledgeSearchValue> {
  if (config === undefined || config.url.trim() === "") {
    // Substrate not configured: the operator never opted this daemon into the bridge.
    throw makeRealmError("POLICY_DENIED");
  }
  if (query.trim() === "") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { hits: hitsOf(await callSubstrateTool(config, "memory_search", { query, limit: SEARCH_MAX_HITS })) };
}

// One tool call against substrate: initialize, then tools/call, returning the tool result. The whole exchange is bound
// by the config timeout (5 s in production) through withTimeout, with an abort of the underlying fetch at the same
// deadline. Throws only catalogue RealmErrors.
export async function callSubstrateTool(config: SubstrateConfig, name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    return await withTimeout(exchange(config, name, args, controller.signal), timeoutMs, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    if (error instanceof RealmError && error.code === "TOOL_TIMEOUT") {
      throw makeRealmError("REALM_NOT_ACTIVE", "TOOL_TIMEOUT");
    }
    if (error instanceof RealmError) {
      throw error;
    }
    // Include the aborted fetch when it wins the race against withTimeout: a
    // deadline abort is a timeout, any other raw failure is an unusable substrate.
    // The raw error itself is dropped either way.
    throw controller.signal.aborted
      ? makeRealmError("REALM_NOT_ACTIVE", "TOOL_TIMEOUT")
      : makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  } finally {
    clearTimeout(abortTimer);
  }
}

// The two-POST stateless exchange. No session id is read from the initialize reply
// or sent back: substrate's streamable HTTP transport is stateless per request.
async function exchange(config: SubstrateConfig, name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  await rpc(config, signal, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "realm", version: packageVersion() },
    },
  });
  return rpc(config, signal, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

// One JSON-RPC POST, returning the reply's result. HTTP 401/403, a JSON-RPC error
// member, an oversize or unparsable body and any other non-2xx are each the mapped
// catalogue refusal; the body is read under the 256 KiB cap and never surfaced.
async function rpc(config: SubstrateConfig, signal: AbortSignal, body: unknown): Promise<unknown> {
  const response = await fetch(config.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(config.token === undefined ? {} : { authorization: `Bearer ${config.token}` }),
    },
    body: JSON.stringify(body),
    redirect: "manual",
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    await discard(response);
    throw makeRealmError("REALM_NOT_ACTIVE", "POLICY_DENIED");
  }
  const text = await readCapped(response);
  if (!response.ok) {
    throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  const payload = parsePayload(text, response.headers.get("content-type") ?? "");
  if (!isRecord(payload) || "error" in payload || !("result" in payload)) {
    throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  return payload["result"];
}

// Reads a response body under the byte cap; past the cap the exchange refuses
// as an unusable substrate reply. The body is streamed chunk by chunk so the
// 256 KiB cap bounds the memory held, not just the length already buffered.
async function readCapped(response: Response): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > RESPONSE_MAX_BYTES) {
      await discard(response);
      throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
    }
  }
  if (response.body === null) {
    return "";
  }
  // undici-types types fetch bodies as ReadableStream<any>; fetch bodies are byte streams.
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > RESPONSE_MAX_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // A cancel that fails needs no recovery: the cap refusal stands either way.
        }
        throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

// Cancels a body nobody will read (the 401 path), so the socket settles at once.
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A cancel that fails needs no recovery: the response is dropped either way.
  }
}

// A reply is one JSON document, or SSE data frames carrying JSON documents (the
// streamable HTTP transport's other shape). For SSE the last parsable data payload
// is the reply. An unparsable body yields undefined and the caller refuses.
function parsePayload(text: string, contentType: string): unknown {
  if (contentType.includes("text/event-stream") || text.startsWith("data:") || text.startsWith("event:")) {
    let payload: unknown;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) {
        continue;
      }
      const data = line.slice("data:".length).trim();
      if (data === "" || data === "[DONE]") {
        continue;
      }
      try {
        payload = JSON.parse(data) as unknown;
      } catch {
        // A frame that is not JSON (a priming or keep-alive frame) is not the reply.
        continue;
      }
    }
    return payload;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// Normalizes a tools/call result to search hits. Substrate's memory_search answers
// {content: [{type: "text", text: "<json>"}]} whose JSON is a MemorySearchReply:
// {entries: [{subject?, text, ...}]} (a bare entry array is accepted too, as is a
// structuredContent twin). A hit's name is the entry's subject (else its id), its
// excerpt the entry text whitespace-collapsed at 200 characters. A tool-level
// isError, or a result with no readable payload at all, is an unusable reply;
// entries without text are skipped, never invented.
function hitsOf(result: unknown): KnowledgeSearchHit[] {
  if (!isRecord(result) || result["isError"] === true) {
    throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  const payload = toolPayload(result);
  const entries = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload["entries"])
      ? payload["entries"]
      : undefined;
  if (entries === undefined) {
    throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  const hits: KnowledgeSearchHit[] = [];
  for (const entry of entries) {
    if (hits.length >= SEARCH_MAX_HITS) {
      break;
    }
    if (!isRecord(entry)) {
      continue;
    }
    const text = firstString(entry, ["text", "excerpt", "snippet", "body"]);
    if (text === undefined || text.trim() === "") {
      continue;
    }
    const name = firstString(entry, ["subject", "name", "title", "id"]) ?? "substrate";
    hits.push({
      name: name.slice(0, NAME_MAX_CHARS),
      excerpt: text.replace(/\s+/g, " ").trim().slice(0, EXCERPT_CHARS),
    });
  }
  return hits;
}

// The JSON a tools/call result carries: the first text content block parsed as JSON,
// else a structuredContent member. Text that is not JSON is no payload.
export function toolPayload(result: Record<string, unknown>): unknown {
  const content = result["content"];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
        try {
          return JSON.parse(block["text"]) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return result["structuredContent"];
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
