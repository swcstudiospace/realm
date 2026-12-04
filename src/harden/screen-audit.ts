// Phase 75 screen-exfiltration audit predicate (SPE-41499, threat row R6-3).
// Proves a log/audit line carries no screenshot bytes, screenshot hash, or
// base64 fragment of either. The semantics are reused by reference from
// src/validate/redact.ts (redactForLog: an allowlisted single line that never
// carries a payload value) and src/audit/redact.ts (redactValue: credential
// shapes replaced, never passed through) — this module takes only a type-only
// import from the validate leaf and implements the screen predicate itself,
// so a line that carries screen content fails closed instead of being
// silently passed through. Pure and synchronous: no I/O, no environment.

import type { MachineInput } from "../validate/machine-input.js";

/** Optional knowns for the line under audit. */
export interface ScreenAuditContext {
  /** The machine input the line describes, if any (type-only reference). */
  readonly machine?: MachineInput;
  /** The exact hex hash of the screenshot, when the caller knows it. */
  readonly imageHash?: string;
  /** A known base64 fragment of the screenshot bytes, when known. */
  readonly imageB64Fragment?: string;
}

// Narrow, documented marker set. Each entry is a screenshot carrier shape:
// PNG/JPEG base64 prefixes, data-URI image payloads, the raw PNG signature,
// and JSON payload shapes that name screen bytes. A marker hit always fails
// the predicate; absence of a marker is not proof by itself, which is why
// the hash/b64-fragment checks below also run when knowns are supplied.
const SCREEN_MARKERS: readonly string[] = Object.freeze([
  "iVBORw0KGgo", // base64 of the PNG signature
  "/9j/", // base64 prefix of a JPEG stream
  "data:image/png",
  "data:image/jpeg",
  "data:image/jpg",
  "screenshot_bytes",
  "screenshotBytes",
  "pixel_bytes",
  "pixelBytes",
  "frame_bytes",
  "frameBytes",
  "screen_pixels",
  "screenPixels",
  "pixels_b64",
  "pixelsB64",
]);

const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";

// A sha256 hex digest carried under a screen/image/pixel/frame key.
const SCREEN_HASH_PATTERN = /(?:image|pixel|screen|screenshot|frame)[A-Za-z0-9_-]{0,16}[^a-f0-9]{0,8}[a-f0-9]{64}/i;
// A long base64 run carried under a b64/bytes/pixels/frame key.
const SCREEN_B64_PATTERN = /(?:b64|bytes|pixels|frame)[^A-Za-z0-9+/]{0,24}[A-Za-z0-9+/]{64,}={0,2}/i;

function textOf(line: unknown): string | undefined {
  if (typeof line === "string") {
    return line;
  }
  if (line instanceof Uint8Array) {
    // Raw bytes: decode latin1 so the PNG signature check can run on them.
    return Array.from(line, (byte) => String.fromCharCode(byte)).join("");
  }
  if (typeof line === "object" && line !== null) {
    try {
      const text = JSON.stringify(line);
      return typeof text === "string" ? text : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * True when the audit/log line carries no screenshot bytes, hash, or base64
 * fragment. Returns false (fails) on any marker, on a screen-keyed hash or
 * long b64 run, on the raw PNG signature, or when a caller-supplied known
 * hash/fragment appears in the line. Unreadable input fails closed.
 */
export function isScreenContentAbsent(line: unknown, context?: ScreenAuditContext): boolean {
  const text = textOf(line);
  if (text === undefined || text.length === 0) {
    return false;
  }
  if (text.includes(PNG_SIGNATURE)) {
    return false;
  }
  for (const marker of SCREEN_MARKERS) {
    if (text.includes(marker)) {
      return false;
    }
  }
  if (SCREEN_HASH_PATTERN.test(text) || SCREEN_B64_PATTERN.test(text)) {
    return false;
  }
  if (context?.imageHash !== undefined && context.imageHash.length > 0 && text.toLowerCase().includes(context.imageHash.toLowerCase())) {
    return false;
  }
  if (context?.imageB64Fragment !== undefined && context.imageB64Fragment.length > 0 && text.includes(context.imageB64Fragment)) {
    return false;
  }
  return true;
}

/** ScreenExfiltrationAudit helper: assertScreenAbsent is isScreenContentAbsent. */
export function assertScreenAbsent(line: unknown, context?: ScreenAuditContext): boolean {
  return isScreenContentAbsent(line, context);
}

/** The audit helper shape: a named predicate over one log/audit line. */
export interface ScreenExfiltrationAudit {
  assertScreenAbsent(line: unknown, context?: ScreenAuditContext): boolean;
}

export const screenExfiltrationAudit: ScreenExfiltrationAudit = Object.freeze({ assertScreenAbsent });
