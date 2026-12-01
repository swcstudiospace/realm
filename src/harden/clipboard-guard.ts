// Phase 75 no-clipboard-exfil guard (SPE-41499, threat row R6-4).
// Clipboard file transfer is denied by default. This module is the narrow,
// documented pattern set that detects a clipboard transfer read/exfil shape
// in an audit line, plus the default-deny session snapshot contract: an
// explicit opt-in must name its code, and a bare "allowed" with no code
// stays denied. Pure and synchronous: no I/O, no environment access, and no
// silent map — every pattern below is listed and commented.

/**
 * The NARROW clipboard-exfil pattern set. Exactly these shapes are detected;
 * a shape not listed here does not match, by design. Each entry documents
 * the payload shape it catches:
 */
export const CLIPBOARD_EXFIL_PATTERNS: readonly RegExp[] = Object.freeze([
  // A read of the clipboard: "clipboard_read" (snake) or "clipboard-read".
  /clipboard[_-]read/i,
  // The denied-by-default transfer itself: "clipboard_file_transfer".
  /clipboard[_-]file[_-]transfer/i,
  // Any clipboard transfer spelling: "clipboard_transfer" / "clipboard-transfer".
  /clipboard[_-]transfer/i,
  // A channel transfer shape: "channel.transfer" / "channel_transfer".
  /channel[._-]transfer/i,
  // A clipboard payload carrying base64: clipboard ... b64 in one line.
  /clipboard[^"']*b64/i,
  // A transfer payload carrying base64: transfer ... b64 in one line.
  /transfer[^"']*b64/i,
  // A JSON "b64" field on a clipboard-shaped payload.
  /"b64"\s*:/i,
]);

/** The default: clipboard transfer is denied. */
export const clipboardTransferAllowed = false;

/** The snapshot field value that denies clipboard transfer. */
export const CLIPBOARD_TRANSFER_DENIED = "denied" as const;

/**
 * One session snapshot's clipboard posture. `clipboardTransfer: "denied"`
 * is the default (and the only value a snapshot without an explicit opt-in
 * may carry). `"allowed"` is honored only together with
 * `clipboardTransferOptInCode` naming the opt-in; without a code it stays
 * denied.
 */
export interface SessionSnapshot {
  readonly clipboardTransfer?: "denied" | "allowed";
  readonly clipboardTransferOptInCode?: string;
  readonly sessionId?: string;
}

const OPT_IN_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{7,}$/;

/**
 * True only for an explicit opt-in: clipboardTransfer "allowed" with a
 * non-empty opt-in code of the named-code shape. Every other snapshot —
 * absent, denied, or allowed without a code — is denied.
 */
export function isClipboardTransferAllowed(snapshot?: SessionSnapshot | null): boolean {
  return (
    snapshot !== undefined &&
    snapshot !== null &&
    snapshot.clipboardTransfer === "allowed" &&
    typeof snapshot.clipboardTransferOptInCode === "string" &&
    OPT_IN_CODE_PATTERN.test(snapshot.clipboardTransferOptInCode)
  );
}

/** True when the snapshot denies clipboard transfer (the default). */
export function isClipboardTransferDenied(snapshot?: SessionSnapshot | null): boolean {
  return !isClipboardTransferAllowed(snapshot);
}

function textOf(line: unknown): string | undefined {
  if (typeof line === "string") {
    return line;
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
 * True when the audit line carries a clipboard transfer read/exfil shape
 * from the narrow documented pattern set (CLIPBOARD_EXFIL_PATTERNS) or a
 * clipboard-shaped JSON payload. Unreadable input does not match.
 */
export function isClipboardExfilPattern(line: unknown): boolean {
  const text = textOf(line);
  if (text === undefined || text.length === 0) {
    return false;
  }
  return CLIPBOARD_EXFIL_PATTERNS.some((pattern) => pattern.test(text));
}
