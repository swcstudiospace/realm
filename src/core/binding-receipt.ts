// The published binding-receipt contract (Realm 20, E1, SPE-51387). A Realm
// pre-flight PASS issues a scoped, expiring capability — the binding receipt —
// that a loop presents at every phase seam: no live binding, no phase start.
// This module is the versioned, citable form of that credential: the receipt
// shape, its canonical content digest (a recomputable self-consistency check,
// not an issuance proof), the issuance invariants, and the seam verdict a
// presentation earns. It is pure: it reads no environment, no clock and no
// filesystem. The live facts a verdict needs (the current time, whether the
// named binding is still live) arrive in the presentation; the callable
// service that gathers them is src/cli/preflight.ts (E6, SPE-51390).

import { createHash } from "node:crypto";

// The stable identifier of this contract, cited by receipts and seam verdicts.
export const BINDING_RECEIPT_CONTRACT_ID = "realm-binding-receipt";

// The contract version. Bump only with a change to the receipt shape, the
// digest body, or the refusal vocabulary below; verifiers accept exactly the
// version they publish, so a receipt of another version is malformed here.
export const BINDING_RECEIPT_VERSION = "1.0";

// The one seam a version 1 receipt credentials: the start of a loop phase.
// A receipt is scoped to exactly one workspace, one session and one host.
export const BINDING_RECEIPT_PURPOSE = "phase-start";

// The one host whose binding a version 1 receipt credentials. Any other host
// is a binding mismatch at the verifier, never a silent pass.
export const BINDING_RECEIPT_SUPPORTED_HOST = "muse-ssh";

// The exact check set a version 1 receipt must carry: the two live probes a
// pre-flight evaluates (src/cli/preflight.ts). The digest is a self-consistency
// check anyone can recompute, so a forged receipt with an arbitrary all-pass
// set and freshly recomputed digests would otherwise verify; requiring this
// exact set at the verifier keeps the credential bound to the evaluation it
// claims. Not exported: the seam owns the probe ids (preflight.ts), this is
// the contract's copy of the rule.
const BINDING_RECEIPT_EXPECTED_CHECK_IDS: readonly string[] = [
  "daemon-session-active",
  "designated-broker-live",
];

// Receipt lifetime bounds. The default is fifteen minutes: a phase seam is
// minutes away, and a credential that outlives its binding by hours would
// keep credentialing a loop whose binding died. The seam re-checks liveness
// on top of the expiry (see verifyBindingReceipt), so the TTL bounds the
// offline-verifiable window, not the trust placed in a stale fact.
export const BINDING_RECEIPT_DEFAULT_TTL_SECONDS = 900;
// The shortest lifetime a receipt may carry: below it the window is too
// small for a loop to present at a seam.
export const BINDING_RECEIPT_MIN_TTL_SECONDS = 30;
// The longest lifetime a receipt may carry: above it the credential
// outlives any plausible phase.
export const BINDING_RECEIPT_MAX_TTL_SECONDS = 3600;

// The same bounded id shape the session paths and capability tokens validate
// locally (a local copy, as in src/session/paths.ts and src/cli/ssh-broker.ts:
// the pattern is never shared, so no consumer can drift another's rule).
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_CHECKS = 16;

// One evaluated binding check the PASS rests on. A receipt carries only the
// checks of its own evaluation, each with its outcome; a receipt is issued
// only when every carried check passed (see issueBindingReceipt).
export interface BindingCheck {
  readonly id: string;
  readonly outcome: "pass" | "fail";
}

// The binding receipt: the loop credential a pre-flight PASS issues. The
// digest covers every field except the digest itself, in the canonical form
// below, so a consumer can recompute it and prove the body has not been
// altered since issuance. The digest proves self-consistency, not issuance:
// anyone can recompute it over a forged body, so a passing digest alone is
// never a credential — the seam verdict must still check the host, the
// window, and the caller's live binding. checksDigest covers the check set
// alone, so a verdict provenance graph can cite the evidence a PASS rested
// on without citing the whole credential.
export interface BindingReceipt {
  readonly contractId: typeof BINDING_RECEIPT_CONTRACT_ID;
  readonly contractVersion: typeof BINDING_RECEIPT_VERSION;
  readonly purpose: typeof BINDING_RECEIPT_PURPOSE;
  readonly workspace: string;
  readonly sessionId: string;
  readonly host: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly checks: readonly BindingCheck[];
  readonly checksDigest: string;
  readonly digest: string;
}

// Canonical JSON: object keys sorted at every depth (the same rule as
// src/audit/anchor-digests.ts and src/audit/checkpoint-chain.ts, whose copies
// are private there). The digest of a receipt must be reproducible by any
// consumer from the receipt alone, so the serialisation is part of the
// contract: sorted keys, no whitespace, undefined read as null.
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

// A domain-separated sha256 over the canonical form, in the anchor-digest
// idiom: the kind names the digest family, so a receipt digest can never be
// confused with a digest from another family over the same bytes.
function digestOf(domain: string, payload: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ kind: domain, ...(payload as Record<string, unknown>) }), "utf8")
    .digest("hex");
}

// The digest of one check set: the ids and outcomes a PASS rested on.
export function bindingChecksDigest(checks: readonly BindingCheck[]): string {
  return digestOf("realm-binding-receipt-checks", { checks });
}

// The fields the receipt digest covers: everything except the digest itself.
function receiptBody(receipt: BindingReceipt): Record<string, unknown> {
  return {
    contractId: receipt.contractId,
    contractVersion: receipt.contractVersion,
    purpose: receipt.purpose,
    workspace: receipt.workspace,
    sessionId: receipt.sessionId,
    host: receipt.host,
    issuedAt: receipt.issuedAt,
    expiresAt: receipt.expiresAt,
    ttlSeconds: receipt.ttlSeconds,
    checks: receipt.checks,
    checksDigest: receipt.checksDigest,
  };
}

// The digest a receipt body must carry. Exported so consumers (and the seam)
// verify a presented receipt by the same rule the issuer used. The digest
// proves only that the body is unchanged since the last recomputation: a
// forged body with a freshly recomputed digest still passes this check, so
// the digest alone never proves the pre-flight ever ran.
export function bindingReceiptDigest(receipt: BindingReceipt): string {
  return digestOf("realm-binding-receipt", receiptBody(receipt));
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

function isWorkspaceRoot(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    value.length > 1 &&
    !value.split("/").includes("..")
  );
}

function isCheck(value: unknown): value is BindingCheck {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    keys.length === 2 &&
    keys[0] === "id" &&
    keys[1] === "outcome" &&
    typeof record["id"] === "string" &&
    CHECK_ID_PATTERN.test(record["id"]) &&
    (record["outcome"] === "pass" || record["outcome"] === "fail")
  );
}

// Whether a parsed value is exactly one version 1 binding receipt: the exact
// key set, the published literals, bounded ids, ISO stamps whose difference
// is the stated TTL, every carried check a pass (a receipt is issued only on
// a pass; the digest is an unauthenticated sha256 anyone can recompute, so a
// fail-carrying receipt must not pass even the shape gate), and digests of
// the right shape. The digest VALUES are not compared here; that is
// verifyBindingReceipt's step, so a tampered receipt is refused as
// digest-mismatch, not as malformed.
export function isBindingReceipt(value: unknown): value is BindingReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = [
    "checks",
    "checksDigest",
    "contractId",
    "contractVersion",
    "digest",
    "expiresAt",
    "host",
    "issuedAt",
    "purpose",
    "sessionId",
    "ttlSeconds",
    "workspace",
  ];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    return false;
  }
  if (record["contractId"] !== BINDING_RECEIPT_CONTRACT_ID || record["contractVersion"] !== BINDING_RECEIPT_VERSION) {
    return false;
  }
  if (record["purpose"] !== BINDING_RECEIPT_PURPOSE) {
    return false;
  }
  if (!isWorkspaceRoot(record["workspace"])) {
    return false;
  }
  if (typeof record["sessionId"] !== "string" || !SESSION_ID_PATTERN.test(record["sessionId"])) {
    return false;
  }
  if (typeof record["host"] !== "string" || !HOST_ID_PATTERN.test(record["host"])) {
    return false;
  }
  if (!isIsoTimestamp(record["issuedAt"]) || !isIsoTimestamp(record["expiresAt"])) {
    return false;
  }
  const ttl = record["ttlSeconds"];
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < BINDING_RECEIPT_MIN_TTL_SECONDS || ttl > BINDING_RECEIPT_MAX_TTL_SECONDS) {
    return false;
  }
  if (Date.parse(record["expiresAt"]) - Date.parse(record["issuedAt"]) !== ttl * 1000) {
    return false;
  }
  const checks = record["checks"];
  if (
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.length > MAX_CHECKS ||
    !checks.every(isCheck) ||
    !(checks as readonly BindingCheck[]).every((check) => check.outcome === "pass")
  ) {
    return false;
  }
  return (
    typeof record["checksDigest"] === "string" &&
    DIGEST_PATTERN.test(record["checksDigest"]) &&
    typeof record["digest"] === "string" &&
    DIGEST_PATTERN.test(record["digest"])
  );
}

// The facts a PASS rests on, as the issuer evaluated them. issuedAt is a Date
// so the issuer's clock is explicit; the receipt carries its ISO form.
export interface BindingReceiptInput {
  readonly workspace: string;
  readonly sessionId: string;
  readonly host: string;
  readonly checks: readonly BindingCheck[];
  readonly issuedAt: Date;
  readonly ttlSeconds?: number;
}

// Issues the receipt for one evaluated PASS. The invariants are the
// contract's, and a violation throws: a receipt is never issued on a failed
// or empty check set, never for a host other than the supported one, never
// for a malformed binding identity, and never with a lifetime outside the
// published bounds. The returned receipt and its check set are frozen.
export function issueBindingReceipt(input: BindingReceiptInput): BindingReceipt {
  if (!isWorkspaceRoot(input.workspace)) {
    throw new Error("binding receipt: the workspace must be an absolute path without a .. segment");
  }
  if (!SESSION_ID_PATTERN.test(input.sessionId)) {
    throw new Error("binding receipt: the session id is outside the bounded id shape");
  }
  if (input.host !== BINDING_RECEIPT_SUPPORTED_HOST) {
    throw new Error("binding receipt: the host must be the supported host");
  }
  if (input.checks.length === 0 || input.checks.length > MAX_CHECKS || !input.checks.every(isCheck)) {
    throw new Error("binding receipt: the check set must carry between one and sixteen well-formed checks");
  }
  if (input.checks.some((check) => check.outcome !== "pass")) {
    throw new Error("binding receipt: a receipt is issued only on a pass; a failed check issues no credential");
  }
  const ttlSeconds = input.ttlSeconds ?? BINDING_RECEIPT_DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < BINDING_RECEIPT_MIN_TTL_SECONDS || ttlSeconds > BINDING_RECEIPT_MAX_TTL_SECONDS) {
    throw new Error("binding receipt: the ttl is outside the published bounds");
  }
  if (Number.isNaN(input.issuedAt.getTime())) {
    throw new Error("binding receipt: the issuance time is not a valid date");
  }
  const checks: readonly BindingCheck[] = Object.freeze(
    input.checks.map((check) => Object.freeze({ id: check.id, outcome: check.outcome })),
  );
  const issuedAt = input.issuedAt.toISOString();
  const expiresAt = new Date(input.issuedAt.getTime() + ttlSeconds * 1000).toISOString();
  const partial: BindingReceipt = {
    contractId: BINDING_RECEIPT_CONTRACT_ID,
    contractVersion: BINDING_RECEIPT_VERSION,
    purpose: BINDING_RECEIPT_PURPOSE,
    workspace: input.workspace,
    sessionId: input.sessionId,
    host: input.host,
    issuedAt,
    expiresAt,
    ttlSeconds,
    checks,
    checksDigest: bindingChecksDigest(checks),
    digest: "",
  };
  return Object.freeze({ ...partial, digest: bindingReceiptDigest(partial) });
}

// Why a seam presentation was refused. The order verifyBindingReceipt
// applies them is part of the contract: shape first (malformed), then the
// self-verifying digest (digest-mismatch), then the binding the receipt
// names against the seam's binding (binding-mismatch), then the receipt's
// own window (not-yet-valid, expired), then the live fact (binding-not-live).
export type ReceiptRefusal =
  | "malformed"
  | "digest-mismatch"
  | "binding-mismatch"
  | "not-yet-valid"
  | "expired"
  | "binding-not-live";

// The seam's verdict on one presented receipt, citing the contract that
// decided it. A verdict is a refusal unless every step passed.
export interface ReceiptVerdict {
  readonly accepted: boolean;
  readonly contractId: typeof BINDING_RECEIPT_CONTRACT_ID;
  readonly contractVersion: typeof BINDING_RECEIPT_VERSION;
  readonly reason: "accepted" | ReceiptRefusal;
}

// What a seam presents alongside the receipt: the binding the seam guards
// (the workspace and its current session, as the seam reads them now), the
// seam's clock, and whether the named binding is live at presentation time.
// The liveness fact is the seam's own live re-evaluation, never the
// receipt's claim: an unexpired receipt over a dead binding is refused.
export interface ReceiptPresentation {
  readonly workspace: string;
  readonly sessionId: string;
  readonly now: Date;
  readonly bindingLive: boolean;
}

function verdict(reason: "accepted" | ReceiptRefusal): ReceiptVerdict {
  return Object.freeze({
    accepted: reason === "accepted",
    contractId: BINDING_RECEIPT_CONTRACT_ID,
    contractVersion: BINDING_RECEIPT_VERSION,
    reason,
  });
}

// Verifies one presented receipt at a phase seam. The receipt is accepted
// only when it is a well-formed version 1 receipt (which carries only pass
// checks), its digest recomputes over its own body, it names the supported
// host, it names the seam's workspace and current session, the seam's clock
// is inside its window, and the named binding is still live. The digest
// proves only self-consistency, not issuance: the host check is what stops
// a forged digest-passing receipt for another host.
export function verifyBindingReceipt(receipt: unknown, presentation: ReceiptPresentation): ReceiptVerdict {
  if (!isBindingReceipt(receipt)) {
    return verdict("malformed");
  }
  if (bindingReceiptDigest(receipt) !== receipt.digest || bindingChecksDigest(receipt.checks) !== receipt.checksDigest) {
    return verdict("digest-mismatch");
  }
  // A fail-carrying receipt never reaches this line: the shape guard above
  // already refused it as malformed (a receipt is issued only on a pass).
  // The check set must be exactly the two live probes: an arbitrary all-pass
  // set with recomputed (unauthenticated) digests is a forged credential, not
  // evidence the pre-flight ran. Same step as the host check: binding evidence
  // that does not name this binding is a binding mismatch, never a pass.
  if (
    receipt.checks.length !== BINDING_RECEIPT_EXPECTED_CHECK_IDS.length ||
    receipt.checks.some((check, index) => check.id !== BINDING_RECEIPT_EXPECTED_CHECK_IDS[index])
  ) {
    return verdict("binding-mismatch");
  }
  if (receipt.host !== BINDING_RECEIPT_SUPPORTED_HOST) {
    return verdict("binding-mismatch");
  }
  if (receipt.workspace !== presentation.workspace || receipt.sessionId !== presentation.sessionId) {
    return verdict("binding-mismatch");
  }
  const nowMs = presentation.now.getTime();
  if (Number.isNaN(nowMs) || nowMs < Date.parse(receipt.issuedAt)) {
    return verdict("not-yet-valid");
  }
  if (nowMs >= Date.parse(receipt.expiresAt)) {
    return verdict("expired");
  }
  if (!presentation.bindingLive) {
    return verdict("binding-not-live");
  }
  return verdict("accepted");
}
