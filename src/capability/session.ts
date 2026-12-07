// The verified-session registry (Anda programme n2-2): the gate's record of the one live verified session per
// (sessionId, host) pair. Attach establishes a record, a re-attach rekeys it (the previous token is superseded at
// once), check consults it after the token verifies, and the daemon closes it when the session is destroyed.
// "On = verified" is this record: a token that verifies cryptographically but is not the session's current token
// authorises nothing.
//
// Privacy rule: the registry holds a SHA-256 fingerprint of the current token, never the token itself, and no
// key material. A fingerprint names a token the way a kid names a key: enough to recognise it, useless to replay.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { HostId } from "../host/types.js";

// One live verified session. Times are whole seconds, the token modules' clock.
export interface VerifiedSessionRecord {
  readonly sessionId: string;
  readonly host: HostId;
  readonly fingerprint: string;
  readonly kid: string;
  readonly did?: string;
  readonly issuedAtSeconds: number;
  readonly expiresAtSeconds: number;
  // 1 for the first establish of the pair, +1 on every rekey.
  readonly generation: number;
  // True on a tombstone: close() replaces the live record with one that recognises no token, so an ended
  // session refuses until an attach establishes it again. The tombstone keeps the expiry so it can be pruned
  // by time exactly as a live record is.
  readonly closed: boolean;
}

export type SessionConsult =
  | { readonly state: "current"; readonly record: VerifiedSessionRecord }
  | { readonly state: "superseded"; readonly record: VerifiedSessionRecord }
  | { readonly state: "expired"; readonly record: VerifiedSessionRecord }
  | { readonly state: "closed"; readonly record: VerifiedSessionRecord }
  | { readonly state: "none" };

export interface VerifiedSessionRegistry {
  // Inserts the record, or rekeys the pair's live record (generation +1). Returns the stored record.
  establish(input: Omit<VerifiedSessionRecord, "generation" | "closed">): VerifiedSessionRecord;
  // The standing of a presented token fingerprint for the pair at a moment. An expired live record is reported
  // expired whatever fingerprint is presented; a live record whose fingerprint differs is superseded.
  consult(sessionId: string, host: HostId, fingerprint: string, nowSeconds: number): SessionConsult;
  // Ends every live record of the session (all hosts), leaving tombstones. Returns how many live records ended.
  close(sessionId: string): number;
  // The pair's live record, or undefined. A test and diagnostics seam.
  recordOf(sessionId: string, host: HostId): VerifiedSessionRecord | undefined;
}

// The fingerprint a token is recognised by. Deterministic over the exact token string.
export function fingerprintOfToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createVerifiedSessionRegistry(): VerifiedSessionRegistry {
  const records = new Map<string, VerifiedSessionRecord>();
  const keyOf = (sessionId: string, host: HostId): string => `${sessionId}\u0000${host}`;

  return {
    establish: (input) => {
      const key = keyOf(input.sessionId, input.host);
      const previous = records.get(key);
      const record: VerifiedSessionRecord = Object.freeze({
        ...input,
        generation: previous === undefined || previous.closed ? 1 : previous.generation + 1,
        closed: false,
      });
      records.set(key, record);
      return record;
    },

    consult: (sessionId, host, fingerprint, nowSeconds) => {
      const key = keyOf(sessionId, host);
      // Opportunistic pruning: evict every record whose expiry has passed so
      // expired records and expired closed tombstones never leak.
      for (const [otherKey, other] of records) {
        if (otherKey !== key && nowSeconds >= other.expiresAtSeconds) {
          records.delete(otherKey);
        }
      }
      const record = records.get(key);
      if (record === undefined) {
        return { state: "none" };
      }
      // Expiry reports by time for live records and closed tombstones alike; the
      // expired record is evicted so expired records never leak, while this
      // consult still reports expired once.
      if (nowSeconds >= record.expiresAtSeconds) {
        records.delete(key);
        return { state: "expired", record };
      }
      if (record.closed) {
        return { state: "closed", record };
      }
      return record.fingerprint === fingerprint
        ? { state: "current", record }
        : { state: "superseded", record };
    },

    close: (sessionId) => {
      let dropped = 0;
      for (const [key, record] of records) {
        if (record.sessionId === sessionId && !record.closed) {
          records.set(key, Object.freeze({ ...record, fingerprint: "", closed: true }));
          dropped += 1;
        }
      }
      return dropped;
    },

    recordOf: (sessionId, host) => {
      const record = records.get(keyOf(sessionId, host));
      return record !== undefined && !record.closed ? record : undefined;
    },
  };
}

// The fingerprint a presented token is recognised by: its own, or — for an rcap2 delegated token — its chain
// root's. A delegated token carries its ancestor token texts in the payload's prf key, root first, so the
// root is reachable directly (the walk stays bounded by the same depth cap token-v2 enforces). This runs only on tokens that
// have already verified, and any malformed step falls back to the token's own fingerprint: fail closed. The
// payload is decoded, never trusted — the fingerprint is a recognition key, not a claim.
const MAX_CHAIN_DEPTH = 4;

export function lineageFingerprintOfToken(token: string): string {
  let current = token;
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    const parent = parentTokenTextOf(current);
    if (parent === undefined) {
      break;
    }
    current = parent;
  }
  return fingerprintOfToken(current);
}

function parentTokenTextOf(token: string): string | undefined {
  const segments = token.split(".");
  const payloadSegment = segments.length === 3 && segments[0] === "rcap2" ? segments[1] : undefined;
  if (payloadSegment === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const prf: unknown = (parsed as { readonly prf?: unknown }).prf;
    // prf is the proof chain: the ancestor token texts, root first. The root is the lineage anchor.
    if (Array.isArray(prf) && typeof prf[0] === "string") {
      return prf[0];
    }
    return typeof prf === "string" ? prf : undefined;
  } catch {
    return undefined;
  }
}
