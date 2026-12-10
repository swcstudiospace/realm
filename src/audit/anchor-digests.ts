// Phase 93 (V14-TEE) anchor digest builders: pure canonical-JSON -> sha256 hex over
// REDACTED inputs only (hashes, counts, closed vocabularies, pseudonyms, public keys).
// No builder accepts content, paths, session ids or free text beyond the doctor detail
// strings doctor already publishes, and every builder validates its shapes, throwing
// AnchorError SCHEMA_INVALID on malformed input. A digest is published as the
// rootSha256 of a version-3 anchor record through the Phase 92 queue (see
// checkpoint-chain.ts enqueueAnchorDigest): the memo payload shape is unchanged and
// stays far below MEMO_MAX_BYTES; the job `kind` discriminator is queue-local, so an
// on-chain observer verifies by recomputing the candidate digest for a kind and
// comparing roots. Distinguishing kinds on-chain would need a memo schema change
// (flagged in the Phase 93 report), which this module deliberately does not make.

import { createHash } from "node:crypto";
import { AnchorError } from "./anchor.js";
import type { MetricsSnapshot } from "../observe/metrics.js";

// The queue-local discriminator of one anchor job. "audit" is the Phase 92
// checkpoint-chain job over an audit prefix; the rest are the Phase 93 cadence
// digests below, plus equivocation evidence (event-driven, not periodic).
export const ANCHOR_JOB_KINDS = [
  "audit",
  "heartbeat",
  "head-pin",
  "metrics",
  "doctor",
  "host-boot",
  "binary-digests",
  "rollback",
  "principal-batch",
  "equivocation",
] as const;
export type AnchorJobKind = (typeof ANCHOR_JOB_KINDS)[number];

const HEX64 = /^[0-9a-f]{64}$/;
const PSEUDONYM = /^[0-9a-f]{16}$/;
const BINARY_NAME = /^[a-z][a-z0-9-]{0,63}$/;
// The did:key shape src/audit/log.ts stamps per line (duplicated, that pattern is not exported).
const DID_KEY = /^did:key:z[1-9A-HJ-NP-Za-km-z]{32,64}$/;

function schemaError(message: string): AnchorError {
  return new AnchorError(message, "SCHEMA_INVALID");
}

function requireHex64(value: string, field: string): string {
  if (typeof value !== "string" || !HEX64.test(value)) {
    throw schemaError(`${field} must be 64 lowercase hex characters`);
  }
  return value;
}

function requireSeq(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw schemaError(`${field} must be a positive safe integer`);
  }
  return value;
}

// Canonical JSON: object keys sorted at every depth (same rule as checkpoint-chain.ts
// and rollback/replay.ts, whose copies are private there).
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

function digestOf(domain: string, payload: unknown): string {
  return createHash("sha256").update(canonicalJson({ kind: domain, ...payload as Record<string, unknown> }), "utf8").digest("hex");
}

export function isAnchorJobKind(value: unknown): value is AnchorJobKind {
  return typeof value === "string" && (ANCHOR_JOB_KINDS as readonly string[]).includes(value);
}

// Feature 1: heartbeat. {seq, headSha, pseudonym} of the audit head at tick time.
export function heartbeatDigest(input: {
  readonly seq: number;
  readonly headSha256: string;
  readonly pseudonym: string;
}): string {
  const seq = requireSeq(input.seq, "heartbeat seq");
  const headSha256 = requireHex64(input.headSha256, "heartbeat headSha256");
  if (!PSEUDONYM.test(input.pseudonym)) {
    throw schemaError("heartbeat pseudonym must be 16 lowercase hex characters");
  }
  return digestOf("heartbeat", { seq, headSha256, pseudonym: input.pseudonym });
}

// Feature 2: head pin. The pinned text is the checkpoint "<seq>:<sha256>" a caller
// stores (chain.ts formatAuditCheckpoint); the published digest commits to that text,
// so tail truncation against the pinned seq is publicly detectable.
export function headPinDigest(input: { readonly seq: number; readonly hash: string }): string {
  const seq = requireSeq(input.seq, "head-pin seq");
  const hash = requireHex64(input.hash, "head-pin hash");
  return digestOf("head-pin", { pin: `${String(seq)}:${hash}` });
}

// Feature 4: signed metrics digest. The canonical MetricsSnapshot minus the volatile
// startedAt/now/uptimeMs keys; every remaining counter is closed-vocabulary.
export function metricsDigest(snapshot: MetricsSnapshot): string {
  const candidate: unknown = snapshot;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw schemaError("metrics snapshot must be an object");
  }
  const stable = Object.fromEntries(
    Object.entries(candidate).filter(([key]) => key !== "startedAt" && key !== "now" && key !== "uptimeMs"),
  );
  return digestOf("metrics", { snapshot: stable });
}

// One doctor result as the digest sees it. Structural on purpose: doctor/checks.ts
// CheckResult satisfies it, and this module takes no doctor import.
export interface DoctorDigestEntry {
  readonly id: string;
  readonly status: string;
  readonly detail: string;
}

// Feature 5: doctor attestation. Hash of id+status+detail rows sorted by id; the
// doctor detail strings are the redacted, counts-only strings doctor publishes.
export function doctorDigest(checks: readonly DoctorDigestEntry[]): string {
  if (checks.length === 0) {
    throw schemaError("doctor digest needs at least one check");
  }
  const seen = new Set<string>();
  const rows = checks.map((check) => {
    if (typeof check.id !== "string" || check.id.length === 0 || typeof check.detail !== "string") {
      throw schemaError("doctor digest entries need an id and a detail string");
    }
    if (check.status !== "pass" && check.status !== "warn" && check.status !== "fail") {
      throw schemaError("doctor digest status must be pass, warn or fail");
    }
    if (seen.has(check.id)) {
      throw schemaError("doctor digest entries must not repeat an id");
    }
    seen.add(check.id);
    return { id: check.id, status: check.status, detail: check.detail };
  });
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return digestOf("doctor", { checks: rows });
}

// Feature 7: host-boot chain head. lineSha256 is the sha256 of the last host-boot
// chain line (chain.ts AuditHead.hash over audit/host-boot.jsonl).
export function hostBootHeadDigest(lineSha256: string): string {
  return digestOf("host-boot", { headSha256: requireHex64(lineSha256, "host-boot head") });
}

// One host binary's full digest, as doctor/checks-host.ts computes it (the doctor
// detail shows only a 12-char prefix; the full sha256 stays in the inspection).
export interface BinaryDigestPair {
  readonly name: string;
  readonly sha256: string;
}

// Feature 8: binary-digest attestation over name+full-sha256 pairs, sorted by name.
export function binaryDigestsDigest(pairs: readonly BinaryDigestPair[]): string {
  if (pairs.length === 0) {
    throw schemaError("binary digests need at least one pair");
  }
  const seen = new Set<string>();
  const rows = pairs.map((pair) => {
    if (!BINARY_NAME.test(pair.name)) {
      throw schemaError("binary digest name is not a safe name");
    }
    if (seen.has(pair.name)) {
      throw schemaError("binary digest pairs must not repeat a name");
    }
    seen.add(pair.name);
    return { name: pair.name, sha256: requireHex64(pair.sha256, "binary sha256") };
  });
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return digestOf("binary-digests", { binaries: rows });
}

// The rollback receipt facts the digest commits to (rollback/replay.ts
// RollbackReceipt minus completedAt, which is volatile wall-clock). Structural:
// RollbackReceipt satisfies the receipt half, planDigest is RollbackPlan.digest.
export interface RollbackReceiptDigestInput {
  readonly planDigest: string;
  readonly done: readonly { readonly seq: number; readonly kind: string }[];
  readonly blockedAt: {
    readonly seq: number;
    readonly correlationId: string;
    readonly tool: string;
    readonly reason: string;
  } | null;
  readonly pending: readonly number[];
}

// Feature 9: rollback receipt anchoring. receiptSha256 is computed here over the
// receipt facts (planDigest, done, blockedAt, pending); the published digest commits
// to both the plan digest and that receipt hash. Inputs are hashed, never published.
export function rollbackReceiptDigest(input: RollbackReceiptDigestInput): string {
  const planDigest = requireHex64(input.planDigest, "rollback planDigest");
  for (const step of input.done) {
    requireSeq(step.seq, "rollback done seq");
    if (typeof step.kind !== "string" || step.kind.length === 0) {
      throw schemaError("rollback done kind must be a non-empty string");
    }
  }
  for (const seq of input.pending) {
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw schemaError("rollback pending seq must be a non-negative safe integer");
    }
  }
  const receiptSha256 = digestOf("rollback-receipt", {
    planDigest,
    done: input.done,
    blockedAt: input.blockedAt,
    pending: input.pending,
  });
  return digestOf("rollback", { planDigest, receiptSha256 });
}

// One principal's segment commitment: the did:key stamped per audit line mapped to
// the Merkle root of that principal's segment (anchor.ts roots over line bytes).
export interface PrincipalBatchEntry {
  readonly principal: string;
  readonly rootSha256: string;
}

// Feature 6: principal-attested batch. Hash of the did principal -> segment root
// map, sorted by principal; a repeated principal is malformed, never merged.
export function principalBatchDigest(entries: readonly PrincipalBatchEntry[]): string {
  if (entries.length === 0) {
    throw schemaError("principal batch needs at least one entry");
  }
  const seen = new Set<string>();
  const rows = entries.map((entry) => {
    if (!DID_KEY.test(entry.principal)) {
      throw schemaError("principal batch principal must be a did:key");
    }
    if (seen.has(entry.principal)) {
      throw schemaError("principal batch must not repeat a principal");
    }
    seen.add(entry.principal);
    return { principal: entry.principal, rootSha256: requireHex64(entry.rootSha256, "principal segment root") };
  });
  rows.sort((a, b) => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0));
  return digestOf("principal-batch", { principals: rows });
}

// Feature 10: equivocation evidence. Two competing successors at one seq: the same
// seq with different line hashes. Sides are ordered by lineSha256 so the evidence
// is byte-stable whichever copy a verifier read first.
export interface EquivocationSide {
  readonly prev: string;
  readonly lineSha256: string;
}

export interface EquivocationEvidence {
  readonly kind: "equivocation";
  readonly seq: number;
  readonly a: EquivocationSide;
  readonly b: EquivocationSide;
}

export function buildEquivocationEvidence(input: {
  readonly seq: number;
  readonly a: EquivocationSide;
  readonly b: EquivocationSide;
}): EquivocationEvidence {
  const seq = requireSeq(input.seq, "equivocation seq");
  const side = (value: EquivocationSide): EquivocationSide => ({
    prev: requireHex64(value.prev, "equivocation prev"),
    lineSha256: requireHex64(value.lineSha256, "equivocation lineSha256"),
  });
  const left = side(input.a);
  const right = side(input.b);
  if (left.lineSha256 === right.lineSha256) {
    throw schemaError("equivocation needs two different line hashes at one seq");
  }
  const [a, b] = left.lineSha256 < right.lineSha256 ? [left, right] : [right, left];
  return { kind: "equivocation", seq, a, b };
}

export function equivocationDigest(evidence: EquivocationEvidence): string {
  // Rebuild through the validator so a hand-made evidence object cannot smuggle
  // unvalidated fields into the digest.
  const rebuilt = buildEquivocationEvidence({ seq: evidence.seq, a: evidence.a, b: evidence.b });
  return digestOf("equivocation", { seq: rebuilt.seq, a: rebuilt.a, b: rebuilt.b });
}

// The offline verify half of every cadence feature: recompute a kind's digest from
// its redacted source facts with the builders above and compare it with the
// rootSha256 of the queued/published record. Malformed input is false, never a throw.
export function verifyAnchorDigest(
  kind: AnchorJobKind,
  recomputedDigest: string,
  record: { readonly rootSha256: string },
): boolean {
  if (!isAnchorJobKind(kind) || kind === "audit") {
    return false;
  }
  if (!HEX64.test(recomputedDigest) || !HEX64.test(record.rootSha256)) {
    return false;
  }
  return recomputedDigest === record.rootSha256;
}
