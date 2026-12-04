// U5 validation + redaction leaf (dual-host plan Step 2, n2 Unit 5, SPE-42344).
// redactForLog formats a refused-request descriptor as a single log line naming
// only the host, kid, session id, tool name and refusal class (the privacy rule
// at src/capability/gate.ts:7-8). It delegates all credential redaction to
// src/audit/redact.ts (redactValue) and then allowlists the five named fields,
// so a token, key or payload value is never carried into the line — whether it
// is shaped like a known credential or is an arbitrary string under a token,
// key, payload or material key. No other field of the descriptor, and no value
// from a skipped subtree, reaches the output. Never throws on hostile input:
// anything it cannot read as those five fields is reported as "unknown".

import { redactValue } from "../audit/redact.js";

const UNKNOWN = "unknown";

// Alias spellings, in priority order, for each of the five allowed fields.
// The canonical spellings come first: host, kid, sessionId, tool, refusalClass.
const ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  host: Object.freeze(["host", "hostId", "host_id", "hostname"]),
  kid: Object.freeze(["kid", "keyId", "key_id", "keyid"]),
  sessionId: Object.freeze(["sessionId", "session_id", "sid", "session"]),
  tool: Object.freeze(["tool", "toolName", "tool_name"]),
  refusalClass: Object.freeze([
    "refusalClass",
    "refusal_class",
    "refusal",
    "refusalCode",
    "refusal_code",
    "reasonCode",
    "reason_code",
  ]),
});

// Keys whose subtree is never descended into: their values are credential or
// payload material by name, even when the shared redactor's key layer would
// keep an arbitrary string under them (for example "payload" or "key").
const SKIPPED_SUBTREES: Readonly<Record<string, true>> = Object.freeze({
  token: true,
  key: true,
  keymaterial: true,
  key_material: true,
  material: true,
  payload: true,
  secret: true,
  password: true,
  passwd: true,
  credential: true,
  credentials: true,
  authorization: true,
  cookie: true,
  apikey: true,
  api_key: true,
  "api-key": true,
  privatekey: true,
  private_key: true,
  "private-key": true,
});

type Fields = {
  host: string;
  kid: string;
  sessionId: string;
  tool: string;
  refusalClass: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// One allowed value, as a single-line scalar, or UNKNOWN when absent or not
// scalar. The value has already passed through redactValue, so a credential
// shape embedded in it is replaced there; line breaks are flattened so a
// value cannot forge a second log line.
function scalarOf(value: unknown): string {
  if (typeof value === "string") {
    const flat = value.replace(/[\r\n]+/g, "_").trim();
    return flat.length > 0 ? flat : UNKNOWN;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return UNKNOWN;
}

// A tool given as { <toolName>: <args> } (the wire shape the capability gate
// accepts) names the tool by its single key; its arguments are payload and
// are never read. A record with a string name is named by that name.
function toolOf(value: unknown): string {
  if (!isRecord(value)) {
    return scalarOf(value);
  }
  for (const alias of ALIASES["tool"] ?? []) {
    const named = value[alias];
    if (typeof named === "string" && named.trim().length > 0) {
      return scalarOf(named);
    }
  }
  const keys = Object.keys(value);
  const only = keys[0];
  return keys.length === 1 && only !== undefined ? scalarOf(only) : UNKNOWN;
}

function isSkippedKey(key: string): boolean {
  return SKIPPED_SUBTREES[key.toLowerCase()] === true;
}

// Breadth-first scan of the redacted copy for the five fields, so a top-level
// spelling wins over a nested one (for example under principal, claims or
// request). Skipped subtrees are not descended into, and a tool record is
// consumed as a name only. Cycles cannot occur: redactValue already replaced
// every cycle with "[REDACTED]".
function collect(value: unknown): Fields {
  const found: Fields = {
    host: UNKNOWN,
    kid: UNKNOWN,
    sessionId: UNKNOWN,
    tool: UNKNOWN,
    refusalClass: UNKNOWN,
  };
  const queue: unknown[] = [value];
  for (let head = 0; head < queue.length; head += 1) {
    const node = queue[head];
    if (Array.isArray(node)) {
      queue.push(...(node as readonly unknown[]));
      continue;
    }
    if (!isRecord(node)) {
      continue;
    }
    for (const [field, aliases] of Object.entries(ALIASES)) {
      if (found[field as keyof Fields] !== UNKNOWN) {
        continue;
      }
      for (const alias of aliases) {
        if (!(alias in node)) {
          continue;
        }
        const raw = node[alias];
        found[field as keyof Fields] = field === "tool" ? toolOf(raw) : scalarOf(raw);
        if (found[field as keyof Fields] !== UNKNOWN) {
          break;
        }
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (isSkippedKey(key)) {
        continue;
      }
      if (ALIASES["tool"]?.includes(key) && isRecord(child)) {
        continue;
      }
      if (isRecord(child) || Array.isArray(child)) {
        queue.push(child);
      }
    }
  }
  return found;
}

export function redactForLog(value: unknown): string {
  // Delegate first: credential shapes are stripped by the shared redactor and
  // hostile values (getters, cycles, deep nesting) are neutralised there, so
  // the allowlist walk below only ever sees a safe, acyclic copy.
  let redacted: unknown = redactValue(value);
  if (typeof redacted === "string") {
    const trimmed = redacted.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        redacted = JSON.parse(trimmed) as unknown;
      } catch {
        // Not JSON after all: it carries no named fields, so report unknowns.
        redacted = null;
      }
    } else {
      // A bare string names none of the five fields; its text is not echoed,
      // because a string descriptor's text may itself be the token value.
      redacted = null;
    }
  }
  const fields = collect(redacted);
  return (
    `host=${fields.host} kid=${fields.kid} sessionId=${fields.sessionId} ` +
    `tool=${fields.tool} refusalClass=${fields.refusalClass}`
  );
}
