// The outcome a wire surface (MCP, ACP) shows for a tool call. Every outcome passes through unchanged except a found
// read: its bytes become text, so a host receives the file content and not a list of byte values. Content that is valid
// UTF-8 is emitted as it is (`encoding: "utf8"`); any other content is emitted as base64 (`encoding: "base64"`).

import { Buffer } from "node:buffer";
import { makeRealmError } from "../core/errors.js";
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

// In process the bytes are a Uint8Array. Across the daemon connection they arrive in Node's JSON form of a Buffer,
// { type: "Buffer", data: number[] }. Any other shape is refused.
function bytesOf(content: unknown): Uint8Array {
  if (content instanceof Uint8Array) {
    return content;
  }
  if (typeof content === "object" && content !== null && "type" in content && "data" in content) {
    const { type, data } = content;
    if (type === "Buffer" && Array.isArray(data) && data.every(isByte)) {
      return Buffer.from(data);
    }
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The text of the bytes, or null when they are not UTF-8. A capped read may end inside a character: that incomplete tail
// is left out of the text (the read already says it is truncated).
function utf8Of(bytes: Uint8Array, truncated: boolean): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated });
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return null;
    }
    throw error;
  }
}

export function presentOutcome(outcome: ToolOutcome): PresentedOutcome {
  if (outcome.outcome !== "done" || outcome.tool !== "read" || outcome.value.status !== "found") {
    return outcome;
  }
  const { content, sha256, truncated } = outcome.value;
  const bytes = bytesOf(content);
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
