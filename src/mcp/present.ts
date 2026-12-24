// The outcome a wire surface (MCP, ACP) shows for a tool call. Every outcome passes through unchanged except a found
// read: its bytes become text, so a host receives the file content and not a list of byte values. Content that is valid
// UTF-8 is emitted as it is (`encoding: "utf8"`); any other content is emitted as base64 (`encoding: "base64"`).

import { Buffer } from "node:buffer";
import { ERROR_CATALOGUE, makeRealmError, RealmError } from "../core/errors.js";
import type { ToolOutcome } from "../tools/dispatch.js";

interface PresentedRead {
  readonly outcome: "done";
  readonly tool: "read";
  readonly value: {
    readonly status: "found";
    readonly content: string;
    readonly encoding: "utf8" | "base64";
    readonly sha256: string;
    readonly truncated: boolean;
  };
}

export type PresentedOutcome = ToolOutcome | PresentedRead;

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

// The largest content a read can carry (the read schema's maxBytes maximum, src/mcp/server.ts). A wire
// {type:"Buffer",data} past it is refused before any byte is copied.
const MAX_READ_BYTES = 1048576;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// In process the bytes are a Uint8Array. Across the daemon connection they arrive in Node's JSON form of a Buffer,
// { type: "Buffer", data: number[] }. Any other shape is refused.
function bytesOf(content: unknown): Uint8Array {
  if (content instanceof Uint8Array) {
    if (content.length > MAX_READ_BYTES) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return content;
  }
  if (isRecord(content) && Object.keys(content).length === 2 && Object.keys(content).includes("type") && Object.keys(content).includes("data")) {
    const { type, data } = content;
    if (type === "Buffer" && Array.isArray(data) && data.length <= MAX_READ_BYTES && data.every(isByte)) {
      return Buffer.from(data);
    }
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// Whether tail is the start of a multi-byte sequence that a capped read cut short: a valid lead byte expecting more
// bytes than are present, followed only by valid continuation bytes (with the second-byte range its lead demands).
function isIncompleteTail(tail: Uint8Array): boolean {
  const lead = tail[0];
  if (lead === undefined) {
    return false;
  }
  let expected: number;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expected = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expected = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expected = 4;
  } else {
    return false;
  }
  if (tail.length >= expected) {
    return false;
  }
  for (let index = 1; index < tail.length; index += 1) {
    const byte = tail[index];
    if (byte === undefined || byte < 0x80 || byte > 0xbf) {
      return false;
    }
  }
  if (tail.length > 1) {
    const second = tail[1];
    if (second === undefined) {
      return false;
    }
    if (lead === 0xe0 && second < 0xa0) return false;
    if (lead === 0xed && second > 0x9f) return false;
    if (lead === 0xf0 && second < 0x90) return false;
    if (lead === 0xf4 && second > 0x8f) return false;
  }
  return true;
}

// The text of the bytes, or null when they are not UTF-8. A capped read may end inside a character: that incomplete tail
// is left out of the text (the read already says it is truncated). Validation is a fatal non-stream pass; only when
// that fails and the read was truncated is a trailing incomplete sequence alone stripped, so invalid bytes anywhere
// else still refuse the text form instead of silently dropping bytes.
function utf8Of(bytes: Uint8Array, truncated: boolean): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return decoder.decode(bytes);
  } catch (error: unknown) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
  }
  if (!truncated) {
    return null;
  }
  for (let trim = 1; trim <= 3 && trim <= bytes.length; trim += 1) {
    if (!isIncompleteTail(bytes.subarray(bytes.length - trim))) {
      continue;
    }
    try {
      return decoder.decode(bytes.subarray(0, bytes.length - trim));
    } catch {
      // The invalid bytes are not only the tail: keep looking for a shorter strip, then give up.
    }
  }
  return null;
}

export function presentOutcome(outcome: ToolOutcome): PresentedOutcome {
  if (outcome.outcome !== "done" || outcome.tool !== "read" || outcome.value.status !== "found") {
    return outcome;
  }
  const { content, sha256, truncated } = outcome.value;
  let bytes: Uint8Array;
  try {
    bytes = bytesOf(content);
  } catch (error: unknown) {
    // A malformed or oversized wire Buffer is a structured refusal, never a throw out of a surface
    // (MCP toolCallResult, ACP handleLine): both callers turn this into a reply carrying the catalogue code.
    if (!(error instanceof RealmError)) {
      throw error;
    }
    const entry = ERROR_CATALOGUE[error.code];
    return {
      outcome: "refused",
      tool: "read",
      code: error.code,
      retryable: entry.retryable,
      state: "refused",
      reason: entry.reason,
    };
  }
  const text = utf8Of(bytes, truncated);
  return {
    outcome: "done",
    tool: "read",
    value: {
      status: "found",
      content: text ?? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
      encoding: text === null ? "base64" : "utf8",
      sha256,
      truncated,
    },
  };
}
