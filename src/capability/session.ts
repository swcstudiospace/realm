// The verified-session registry (Anda programme n2-2): the gate's record of the live verified sessions, one per
// client instance of a (sessionId, host) pair, or one per pair when the attach was signed (auth "siws"). Attach
// establishes a record, a re-attach of the same client rekeys it (that client's previous token is superseded at
// once; other label-auth clients keep theirs), check consults the records
// after the token verifies, and the daemon closes them when the session is destroyed. A pair holds at most
// MAX_CLIENTS_PER_PAIR records; the least recently established one is dropped beyond that. "On = verified" is
// such a record: a token that verifies cryptographically but is no client's current token authorises nothing.
//
// Privacy rule: the registry holds a SHA-256 fingerprint of the current token, never the token itself, and no
// key material. A fingerprint names a token the way a kid names a key: enough to recognise it, useless to replay.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { HostId } from "../host/types.js";

// The most client instances of one (sessionId, host) pair that hold a record at once.
const MAX_CLIENTS_PER_PAIR = 16;

// One live verified session. Times are whole seconds, the token modules' clock.
export interface VerifiedSessionRecord {
  readonly sessionId: string;
  readonly host: HostId;
  // The client instance that attached, "" for an attach that names none. All such attaches share one record.
  readonly clientId: string;
  readonly fingerprint: string;
  readonly kid: string;
  readonly did?: string;
  readonly issuedAtSeconds: number;
  readonly expiresAtSeconds: number;
  // 1 for the client's first establish, +1 on every rekey.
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
  // Inserts the client's record, or rekeys it (generation +1). Returns the stored record.
  establish(input: Omit<VerifiedSessionRecord, "generation" | "closed">): VerifiedSessionRecord;
  // The standing of a presented token fingerprint for the pair at a moment: that of the record holding the
  // fingerprint, else that of the pair's most recently established record (expired or closed as such, a live one
  // superseded).
  consult(sessionId: string, host: HostId, fingerprint: string, nowSeconds: number): SessionConsult;
  // Ends every live record of the session (all hosts), leaving tombstones. Returns how many live records ended.
  close(sessionId: string): number;
  // The client's live record, or undefined. A test and diagnostics seam.
  recordOf(sessionId: string, host: HostId, clientId?: string): VerifiedSessionRecord | undefined;
}

// The fingerprint a token is recognised by. Deterministic over the exact token string.
export function fingerprintOfToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createVerifiedSessionRegistry(): VerifiedSessionRegistry {
  // Per pair, the records by client instance, in order of establishment.
  const pairs = new Map<string, Map<string, VerifiedSessionRecord>>();
  const keyOf = (sessionId: string, host: HostId): string => `${sessionId}\u0000${host}`;

  return {
    establish: (input) => {
      const key = keyOf(input.sessionId, input.host);
      const clients = pairs.get(key) ?? new Map<string, VerifiedSessionRecord>();
      pairs.set(key, clients);
      const previous = clients.get(input.clientId);
      // A record with a DID was proven by a signature (auth "siws"), where rekey is how the host revokes a token it no
      // longer trusts: the new attach supersedes every client's token for the pair, so a stolen one dies with it.
      if (input.did !== undefined) {
        clients.clear();
      }
      const record: VerifiedSessionRecord = Object.freeze({
        ...input,
        generation: previous === undefined ? 1 : previous.generation + 1,
        closed: false,
      });
      clients.delete(input.clientId);
      clients.set(input.clientId, record);
      if (clients.size > MAX_CLIENTS_PER_PAIR) {
        const oldest = clients.keys().next().value;
        if (oldest !== undefined) {
          clients.delete(oldest);
        }
      }
      return record;
    },

    consult: (sessionId, host, fingerprint, nowSeconds) => {
      let latest: VerifiedSessionRecord | undefined;
      let match: VerifiedSessionRecord | undefined;
      for (const candidate of pairs.get(keyOf(sessionId, host))?.values() ?? []) {
        latest = candidate;
        if (candidate.fingerprint === fingerprint) {
          match = candidate;
        }
      }
      const record = match ?? latest;
      if (record === undefined) {
        return { state: "none" };
      }
      // Expiry reports by time for live records and closed tombstones alike; the
      // expired record is retained so repeated consults keep reporting expired.
      // Retention stays bounded by the pairs and the per-pair client cap.
      if (nowSeconds >= record.expiresAtSeconds) {
        return { state: "expired", record };
      }
      if (record.closed) {
        return { state: "closed", record };
      }
      return match === undefined ? { state: "superseded", record } : { state: "current", record };
    },

    close: (sessionId) => {
      let dropped = 0;
      for (const clients of pairs.values()) {
        for (const [clientId, record] of clients) {
          if (record.sessionId === sessionId && !record.closed) {
            clients.set(clientId, Object.freeze({ ...record, fingerprint: "", closed: true }));
            dropped += 1;
          }
        }
      }
      return dropped;
    },

    recordOf: (sessionId, host, clientId = "") => {
      const record = pairs.get(keyOf(sessionId, host))?.get(clientId);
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
