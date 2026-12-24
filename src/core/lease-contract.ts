// The published session-lease contract (Realm 20, E5, SPE-51389). One live driver per sandbox acts under a heartbeated
// lease: acquiring it issues a fencing token that is strictly increasing per session, and only the holder's current token
// may mutate. A driver that stops heartbeating while its runner stops answering is fenced (the counter advances, so every
// token it holds is stale) and its session is reaped; the reap leaves a self-verifying receipt in the audit chain.
// This module is the versioned, citable form of that contract: the lease records, the pure fence decision, the status view
// and the reap receipt with its canonical content digest (a recomputable self-consistency check, not an issuance proof,
// in the idiom of src/core/binding-receipt.ts). It is pure: it reads no environment, no clock and no filesystem. The
// store that persists the records is src/session/lease.ts; the service that applies them is src/daemon/lease-service.ts.

import { createHash } from "node:crypto";
import type { LeaseMode, LeasePolicy, Policy } from "../contract/validate.js";
import { LIFECYCLE_CONTRACT_ID, LIFECYCLE_CONTRACT_VERSION } from "./lifecycle-contract.js";
import { STATES, type State } from "./states.js";

// The stable identifier of this contract, cited by reap receipts.
const LEASE_CONTRACT_ID = "realm-session-lease";

// The contract version. Bump only with a change to the record shapes, the fence decision table or the receipt digest body
// below; a verifier accepts exactly the version it publishes.
export const LEASE_CONTRACT_VERSION = "1.0";

// The policy applied when a hand-built Policy carries no leases member. A validated policy always has one (the schema
// fills the same values): the loader requires heartbeatMs < ttlMs <= wedgeAfterMs, and these satisfy it.
const DEFAULT_LEASE_POLICY: LeasePolicy = Object.freeze({
  mode: "enforce",
  ttlMs: 30_000,
  heartbeatMs: 10_000,
  wedgeAfterMs: 60_000,
});

// The leases policy of a loaded policy, or the default.
export function leasePolicyOf(policy: Policy): LeasePolicy {
  return policy.leases ?? DEFAULT_LEASE_POLICY;
}

// The longest a lease lives from its acquire when the policy names no maxLifeMs: renewals extend a lease only up to this age, so a
// holder that heartbeats forever (or a stray acquire no host ever releases) ends by itself and the next acquire takes the session.
const DEFAULT_LEASE_MAX_LIFE_MS = 4 * 60 * 60 * 1000;

// The most a lease may live from its acquire under a policy: its maxLifeMs, or the contract default.
export function leaseMaxLifeMs(policy: LeasePolicy): number {
  return policy.maxLifeMs ?? DEFAULT_LEASE_MAX_LIFE_MS;
}

const HOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const KNOWN_STATES: readonly string[] = STATES;

// A holder is a bounded label naming the driver that holds a lease. It is a label, not a credential: the fencing token is
// what authorises a call.
export function isLeaseHolder(value: unknown): value is string {
  return typeof value === "string" && HOLDER_PATTERN.test(value);
}

// A fencing token is a positive safe integer; the counter that issues them starts at zero, so the first token is 1.
export function isFencingToken(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

// held: a driver acquired the lease and may still be heartbeating. fenced: the wedge detector advanced the counter; the
// record stays until the reap ends the session, so a late call from the old driver is told why it was refused.
export type LeaseRecordStatus = "held" | "fenced";

// The monotonic stamp of a lease's last heartbeat: the boot the reading belongs to and the reading itself, in milliseconds of
// a clock that never steps (CLOCK_MONOTONIC). A reading means something only against another reading of the same boot.
export interface LeaseMonotonic {
  readonly bootId: string;
  readonly heartbeatMs: number;
}

// One reading of the monotonic source: the boot it belongs to and the milliseconds.
export interface MonotonicReading {
  readonly bootId: string;
  readonly ms: number;
}

// A boot id is a bounded label (a UUID in production).
const BOOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** True when the value is a bounded boot-id label (a UUID in production). */
export function isBootId(value: unknown): value is string {
  return typeof value === "string" && BOOT_ID_PATTERN.test(value);
}

// One lease. Timestamps are ISO-8601 UTC strings. expiresAt is lastHeartbeatAt plus ttlMs. monotonic stamps the last heartbeat on
// the monotonic clock when the daemon had one; a record without it (one written before the stamp, or by a daemon with no source)
// is judged on the wall clock.
export interface LeaseRecord {
  readonly holder: string;
  readonly token: number;
  readonly status: LeaseRecordStatus;
  readonly ttlMs: number;
  readonly acquiredAt: string;
  readonly lastHeartbeatAt: string;
  readonly expiresAt: string;
  readonly monotonic?: LeaseMonotonic;
}

// Pure. The instant, in the frame of the lease's own wall stamps, at which the lease is judged. A wall clock can step (NTP, a
// VM resume): a backward step would keep a dead driver's lease live and read its overdue age as zero, a forward step would
// expire every lease at once. When the lease carries a monotonic stamp of the same boot as the reading, the time that passed
// since its last heartbeat is the monotonic difference, so the lease is judged at lastHeartbeatAt plus that difference whatever
// the wall clock did. Otherwise (no stamp, no source, another boot, a reading that went backwards) the wall clock is all there is.
export function leaseNowMs(lease: LeaseRecord | null, wallNowMs: number, reading: MonotonicReading | null): number {
  if (lease === null || lease.monotonic === undefined || reading === null || lease.monotonic.bootId !== reading.bootId) {
    return wallNowMs;
  }
  const elapsed = reading.ms - lease.monotonic.heartbeatMs;
  return elapsed < 0 ? wallNowMs : Date.parse(lease.lastHeartbeatAt) + elapsed;
}

// The persisted state of one session's lease. counter is the highest fencing token ever issued for the session; it only
// grows, and it outlives the lease and every daemon restart, so a token is never issued twice.
export interface LeaseState {
  readonly schema: 1;
  readonly sessionId: string;
  readonly counter: number;
  readonly lease: LeaseRecord | null;
}

// What the fence decides for one call that wants to mutate a session.
export type FenceDecision = "ok" | "LEASE_HELD" | "LEASE_STALE_TOKEN" | "SESSION_FENCED";

// Pure. The one fence decision, from the persisted state, the clock and the token the call presented (or undefined).
// - No lease: a call with no token is not a lease participant and proceeds; a call with a token holds one that no longer
//   exists (released, reaped or never issued), so it is stale.
// - A fenced lease: a call with no token is refused as fenced; a call with any token is stale.
// - A held lease that has expired: nobody holds it. A call with no token proceeds; a call with a token is stale (an
//   expired lease must be acquired again, never revived).
// - A held, unexpired lease: the holder's current token proceeds; a different token is stale; no token is refused as held.
export function decideFence(state: LeaseState | null, nowMs: number, presented: number | undefined): FenceDecision {
  const lease = state?.lease ?? null;
  if (lease === null) {
    return presented === undefined ? "ok" : "LEASE_STALE_TOKEN";
  }
  if (lease.status === "fenced") {
    return presented === undefined ? "SESSION_FENCED" : "LEASE_STALE_TOKEN";
  }
  if (nowMs >= Date.parse(lease.expiresAt)) {
    return presented === undefined ? "ok" : "LEASE_STALE_TOKEN";
  }
  if (presented === undefined) {
    return "LEASE_HELD";
  }
  return presented === lease.token ? "ok" : "LEASE_STALE_TOKEN";
}

// True while a held lease has not expired at nowMs.
export function isLeaseLive(lease: LeaseRecord | null, nowMs: number): lease is LeaseRecord {
  return lease !== null && lease.status === "held" && nowMs < Date.parse(lease.expiresAt);
}

// What a driver receives when it acquires or renews: its token and the cadence it must keep.
export interface LeaseGrant {
  readonly sessionId: string;
  readonly holder: string;
  readonly token: number;
  readonly ttlMs: number;
  readonly heartbeatMs: number;
  readonly acquiredAt: string;
  readonly lastHeartbeatAt: string;
  readonly expiresAt: string;
}

// One lease request of a driver for its own session: read the policy cadence, take the lease, heartbeat it, release it.
export type LeaseClientRequest =
  | { readonly op: "status" }
  | { readonly op: "acquire"; readonly holder: string }
  | { readonly op: "renew" | "release"; readonly holder: string; readonly token: number };

// What the daemon answers, by op. status carries the cadence of the leases policy and whether it asks hosts to take the lease
// (`leases.hostAcquire`); acquire and renew carry the grant; release acknowledges.
export type LeaseClientReply =
  | { readonly op: "status"; readonly hostAcquire: boolean; readonly ttlMs: number; readonly heartbeatMs: number }
  | { readonly op: "acquire" | "renew"; readonly grant: LeaseGrant }
  | { readonly op: "release"; readonly released: true };

// The lease as status reports it. The fencing token is deliberately absent: it is the credential of the holder, and the
// holder already has it.
export type LeaseDisplayState = "free" | "held" | "expired" | "fenced" | "unreadable";

// The status view of one session's lease: its display state, the cadence the policy sets, the holder and heartbeat times
// while a lease exists, and the receipt of the session's last wedge reap.
export interface LeaseView {
  readonly mode: LeaseMode;
  readonly state: LeaseDisplayState;
  readonly holder?: string;
  readonly acquiredAt?: string;
  readonly lastHeartbeatAt?: string;
  readonly expiresAt?: string;
  readonly ttlMs: number;
  readonly heartbeatMs: number;
  readonly wedgeAfterMs: number;
  // The receipt of the last wedge reap of this session, when there was one.
  readonly lastReap?: ReapReceipt;
  // Present, and true, only when the leases policy asks hosts to take the lease themselves (`leases.hostAcquire`).
  readonly hostAcquire?: true;
}

// Pure. The status view of a persisted state: free when there is no lease, held while it is live, expired once its ttl
// ran out without a heartbeat, fenced once the wedge detector advanced the counter.
export function leaseViewOf(state: LeaseState | null, policy: LeasePolicy, nowMs: number, lastReap?: ReapReceipt): LeaseView {
  const lease = state?.lease ?? null;
  const base = {
    mode: policy.mode,
    ttlMs: policy.ttlMs,
    heartbeatMs: policy.heartbeatMs,
    wedgeAfterMs: policy.wedgeAfterMs,
    ...(policy.hostAcquire === true ? { hostAcquire: true as const } : {}),
  };
  const tail = lastReap === undefined ? {} : { lastReap };
  if (lease === null) {
    return { ...base, state: "free", ...tail };
  }
  const displayed: LeaseDisplayState = lease.status === "fenced" ? "fenced" : isLeaseLive(lease, nowMs) ? "held" : "expired";
  return {
    ...base,
    state: displayed,
    holder: lease.holder,
    acquiredAt: lease.acquiredAt,
    lastHeartbeatAt: lease.lastHeartbeatAt,
    expiresAt: lease.expiresAt,
    ...tail,
  };
}

// ---- The reap receipt -------------------------------------------------------

// The one reason a version 1 receipt records: a session whose lease heartbeat was overdue beyond the wedge bound and whose
// runner did not answer.
const REAP_REASON = "wedged";

// One wedge reap. fencedToken is the counter after the fence (every token at or below it is stale); previousToken is the
// token the fenced driver held. stateBefore is the lifecycle state the reap found; stateAfter is always unbound, the state
// the lifecycle contract reaches once the session is destroyed. lifecycleContractVersion names the contract that judged
// those transitions.
export interface ReapReceipt {
  readonly contractId: typeof LEASE_CONTRACT_ID;
  readonly contractVersion: typeof LEASE_CONTRACT_VERSION;
  readonly reason: typeof REAP_REASON;
  readonly sessionId: string;
  readonly holder: string;
  readonly previousToken: number;
  readonly fencedToken: number;
  readonly lastHeartbeatAt: string;
  readonly overdueMs: number;
  readonly runner: "unresponsive";
  readonly stateBefore: State;
  readonly stateAfter: "unbound";
  readonly lifecycleContractId: typeof LIFECYCLE_CONTRACT_ID;
  readonly lifecycleContractVersion: string;
  readonly reapedAt: string;
  readonly digest: string;
}

// Canonical JSON: object keys sorted at every depth, no whitespace, undefined read as null. The digest of a receipt must be
// reproducible by any consumer from the receipt alone, so the serialisation is part of the contract. A local copy, as in
// src/core/binding-receipt.ts: the rule is never shared, so no consumer can drift another's.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  if (value === undefined) {
    return "null";
  }
  return JSON.stringify(value);
}

// The fields the digest covers: everything except the digest itself.
function receiptBody(receipt: ReapReceipt): Record<string, unknown> {
  return Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== "digest"));
}

// The digest a receipt body must carry: a domain-separated sha256 over the canonical form, so a reap digest can never be
// confused with a digest of another family over the same bytes. It proves only that the body is unchanged since it was
// issued; the audit chain line that carries the same digest is what places the receipt in the session's history.
export function reapReceiptDigest(receipt: ReapReceipt): string {
  return createHash("sha256")
    .update(canonicalJson({ kind: "realm-reap-receipt", ...receiptBody(receipt) }), "utf8")
    .digest("hex");
}

// Everything a reap supplies; the contract id, version, reason, runner verdict, final state and digest are fixed here.
export interface ReapReceiptInput {
  readonly sessionId: string;
  readonly holder: string;
  readonly previousToken: number;
  readonly fencedToken: number;
  readonly lastHeartbeatAt: string;
  readonly overdueMs: number;
  readonly stateBefore: State;
  readonly reapedAt: string;
}

// Issues the receipt of one wedge reap. A malformed input is a programming error (the service built it from a validated
// lease), so it throws a plain Error rather than a catalogue code.
export function issueReapReceipt(input: ReapReceiptInput): ReapReceipt {
  const unsigned: Omit<ReapReceipt, "digest"> = {
    contractId: LEASE_CONTRACT_ID,
    contractVersion: LEASE_CONTRACT_VERSION,
    reason: REAP_REASON,
    sessionId: input.sessionId,
    holder: input.holder,
    previousToken: input.previousToken,
    fencedToken: input.fencedToken,
    lastHeartbeatAt: input.lastHeartbeatAt,
    overdueMs: input.overdueMs,
    runner: "unresponsive",
    stateBefore: input.stateBefore,
    stateAfter: "unbound",
    lifecycleContractId: LIFECYCLE_CONTRACT_ID,
    lifecycleContractVersion: LIFECYCLE_CONTRACT_VERSION,
    reapedAt: input.reapedAt,
  };
  const receipt: ReapReceipt = { ...unsigned, digest: "" };
  const issued: ReapReceipt = { ...unsigned, digest: reapReceiptDigest(receipt) };
  if (!isReapReceipt(issued)) {
    throw new Error("reap receipt input is malformed");
  }
  return issued;
}

const RECEIPT_KEYS = [
  "contractId",
  "contractVersion",
  "digest",
  "fencedToken",
  "holder",
  "lastHeartbeatAt",
  "lifecycleContractId",
  "lifecycleContractVersion",
  "overdueMs",
  "previousToken",
  "reapedAt",
  "reason",
  "runner",
  "sessionId",
  "stateAfter",
  "stateBefore",
].join(",");

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

// The strict shape guard: exactly the receipt's key set, every field of its type and pattern, the version this contract
// publishes. A receipt of another version, an extra key or a missing key is malformed.
export function isReapReceipt(value: unknown): value is ReapReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== RECEIPT_KEYS) {
    return false;
  }
  return (
    fields["contractId"] === LEASE_CONTRACT_ID &&
    fields["contractVersion"] === LEASE_CONTRACT_VERSION &&
    fields["reason"] === REAP_REASON &&
    typeof fields["sessionId"] === "string" &&
    SESSION_ID_PATTERN.test(fields["sessionId"]) &&
    isLeaseHolder(fields["holder"]) &&
    isFencingToken(fields["previousToken"]) &&
    isFencingToken(fields["fencedToken"]) &&
    fields["fencedToken"] > fields["previousToken"] &&
    isIso(fields["lastHeartbeatAt"]) &&
    typeof fields["overdueMs"] === "number" &&
    Number.isSafeInteger(fields["overdueMs"]) &&
    fields["overdueMs"] >= 0 &&
    fields["runner"] === "unresponsive" &&
    typeof fields["stateBefore"] === "string" &&
    KNOWN_STATES.includes(fields["stateBefore"]) &&
    fields["stateAfter"] === "unbound" &&
    fields["lifecycleContractId"] === LIFECYCLE_CONTRACT_ID &&
    typeof fields["lifecycleContractVersion"] === "string" &&
    fields["lifecycleContractVersion"].length > 0 &&
    fields["lifecycleContractVersion"].length <= 32 &&
    isIso(fields["reapedAt"]) &&
    typeof fields["digest"] === "string" &&
    DIGEST_PATTERN.test(fields["digest"])
  );
}

// Why a presented receipt was refused, or accepted.
export type ReapRefusal = "malformed" | "digest-mismatch" | "session-mismatch" | "audit-mismatch";

// The verdict a presented receipt earns: accepted, or the one reason it was refused.
export interface ReapVerdict {
  readonly accepted: boolean;
  readonly contractId: typeof LEASE_CONTRACT_ID;
  readonly contractVersion: typeof LEASE_CONTRACT_VERSION;
  readonly reason: "accepted" | ReapRefusal;
}

// What a verifier knows beyond the receipt: the session it expects and the digest the audit chain line carries.
export interface ReapExpectation {
  readonly sessionId?: string;
  readonly auditDigest?: string;
}

function reapVerdict(reason: "accepted" | ReapRefusal): ReapVerdict {
  return Object.freeze({
    accepted: reason === "accepted",
    contractId: LEASE_CONTRACT_ID,
    contractVersion: LEASE_CONTRACT_VERSION,
    reason,
  });
}

// Verifies one presented receipt: it is well formed, its digest recomputes over its own body, it names the expected
// session, and (when the verifier read the audit chain) its digest is the one the chain line carries. A tampered body
// fails the digest; a receipt re-digested after tampering fails the audit comparison.
export function verifyReapReceipt(receipt: unknown, expected: ReapExpectation = {}): ReapVerdict {
  if (!isReapReceipt(receipt)) {
    return reapVerdict("malformed");
  }
  if (reapReceiptDigest(receipt) !== receipt.digest) {
    return reapVerdict("digest-mismatch");
  }
  if (expected.sessionId !== undefined && receipt.sessionId !== expected.sessionId) {
    return reapVerdict("session-mismatch");
  }
  if (expected.auditDigest !== undefined && receipt.digest !== expected.auditDigest) {
    return reapVerdict("audit-mismatch");
  }
  return reapVerdict("accepted");
}
