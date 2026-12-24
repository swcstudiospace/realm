// The outcome a wire surface (MCP, ACP) shows for a tool call. Every outcome passes through unchanged except a found
// read, whose frozen byte `content` is presented as a string: valid UTF-8 as `content` itself (`encoding: "utf8"`),
// any other content base64-encoded in `content` (`encoding: "base64"`). The same string is also carried in the
// additive `text` field for clients that read it there. Clients must read `content` as that string, not as bytes.

import { Buffer } from "node:buffer";
import { makeRealmError } from "../core/errors.js";
import type { ToolOutcome } from "../tools/dispatch.js";

type ReadValue = Extract<ToolOutcome, { readonly tool: "read" }>["value"];
type FoundRead = Extract<ReadValue, { readonly status: "found" }>;

interface PresentedRead {
  readonly outcome: "done";
  readonly tool: "read";
  readonly value: Omit<FoundRead, "content"> & {
    readonly content: string;
    readonly text: string;
    readonly encoding: "utf8" | "base64";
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

// The text of the bytes, or null when they are not UTF-8. A capped read may end inside a character: that incomplete
// tail is held back (stream decode) whether or not `truncated` was set, e.g. after a daemon-side cap. A leading BOM
// is consumed by the decoder (ignoreBOM defaults to false), so `text` never carries a stray U+FEFF.
function utf8Of(bytes: Uint8Array, truncated: boolean): string | null {
  const decode = (stream: boolean): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream });
  try {
    return decode(truncated);
  } catch (error: unknown) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    if (!truncated) {
      try {
        return decode(true);
      } catch (retryError: unknown) {
        if (!(retryError instanceof TypeError)) {
          throw retryError;
        }
      }
    }
    return null;
  }
}

export function presentOutcome(outcome: ToolOutcome): PresentedOutcome {
  if (outcome.outcome !== "done" || outcome.tool !== "read" || outcome.value.status !== "found") {
    return outcome;
  }
  const bytes = bytesOf(outcome.value.content);
  const text = utf8Of(bytes, outcome.value.truncated);
  const shown = text ?? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  return {
    outcome: "done",
    tool: "read",
    value: {
      ...outcome.value,
      content: shown,
      text: shown,
      encoding: text === null ? "base64" : "utf8",
    },
  };
}
