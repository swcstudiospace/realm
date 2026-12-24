// The published binding-receipt contract (Realm 20, E1, SPE-51387). A Realm
// pre-flight PASS issues a scoped, expiring capability — the binding receipt —
// that a loop presents at every phase seam: no live binding, no phase start.
// This module is the versioned, citable form of that credential: the receipt
// shape, its canonical content digest (a recomputable self-consistency check,
// not an issuance proof), the Ed25519 signature over that digest (the
// issuance proof: only the holder of the signing key can produce a receipt
// the seam accepts), the binding instance the receipt names (the session's
// epoch and lease fencing counter, so a down/up, a reap, a reset or a fence
// invalidates it), the issuance invariants, and the seam verdict a
// presentation earns. It is pure: it reads no environment, no clock and no
// filesystem. The live facts a verdict needs (the current time, whether the
// named binding is still live, the binding instance now, the public key the
// verifier trusts) arrive in the presentation; the callable service that
// gathers them is src/cli/preflight.ts (E6, SPE-51390).

import { Buffer } from "node:buffer";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { HOST_IDS } from "../host/types.js";

// The stable identifier of this contract, cited by receipts and seam verdicts.
export const BINDING_RECEIPT_CONTRACT_ID = "realm-binding-receipt";

// The contract version. Bump only with a change to the receipt shape, the
// digest body, or the refusal vocabulary below; verifiers accept exactly the
// version they publish, so a receipt of another version is malformed here.
export const BINDING_RECEIPT_VERSION = "1.1";

// The one seam a version 1 receipt credentials: the start of a loop phase.
// A receipt is scoped to exactly one workspace, one session and one host.
export const BINDING_RECEIPT_PURPOSE = "phase-start";

// The host a pre-flight evaluates when none is named: the muse-ssh designated-session binding. A receipt names its host, and
// the checks it carries are that host's (bindingCheckIdsFor).
export const BINDING_RECEIPT_DEFAULT_HOST = "muse-ssh";

const MUSE_SSH_CHECK_IDS: readonly string[] = Object.freeze(["daemon-session-active", "designated-broker-live"]);
const MCP_HOST_CHECK_IDS: readonly string[] = Object.freeze(["daemon-session-active", "host-presence-live"]);

// The exact check set a version 1 receipt of one host must carry, in order: the two live probes a pre-flight evaluates
// (src/cli/preflight.ts). muse-ssh is bound by its designated session broker, every other host by a live Realm session of that
// host. The digest is a self-consistency check anyone can recompute, so requiring this exact set at the verifier keeps the
// credential bound to the evaluation it claims.
export function bindingCheckIdsFor(host: string): readonly string[] {
  if (!(HOST_IDS as readonly string[]).includes(host)) {
    return Object.freeze([]);
  }
  return host === BINDING_RECEIPT_DEFAULT_HOST ? MUSE_SSH_CHECK_IDS : MCP_HOST_CHECK_IDS;
}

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
// The clock-skew leeway a seam applies to a receipt's window when it names none: a verifier on another host, or after a clock
// step, must not refuse a fresh receipt or honour a stale one by more than this. The window is widened by it on both sides.
export const BINDING_RECEIPT_DEFAULT_SKEW_SECONDS = 30;
// The largest leeway a presentation may carry: a larger value is clamped to it, so a verifier cannot widen the window without bound.
export const BINDING_RECEIPT_MAX_SKEW_SECONDS = 300;

// The same bounded id shape the session paths and capability tokens validate
// locally (a local copy, as in src/session/paths.ts and src/cli/ssh-broker.ts:
// the pattern is never shared, so no consumer can drift another's rule).
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_CHECKS = 16;
const SIGNER_PATTERN = /^[0-9a-f]{64}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/;
// The domain the signature covers ahead of the receipt digest, so a signature over a receipt digest is never a signature over
// another document's bytes from the same key (the anchor key signs other documents).
const SIGNATURE_DOMAIN = "realm-binding-receipt-signature\n";
// The fixed prefix of the SPKI DER of an Ed25519 public key; the 32 raw key bytes follow it.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// One evaluated binding check the PASS rests on. A receipt carries only the
// checks of its own evaluation, each with its outcome; a receipt is issued
// only when every carried check passed (see issueBindingReceipt).
export interface BindingCheck {
  readonly id: string;
  readonly outcome: "pass" | "fail";
}

// The binding instance a receipt names: which life of the session it credentials. epoch identifies the session's current runner
// (a digest, never a process id), and fencingCounter is the session's lease fencing counter when the receipt was issued, so a
// down and up, a wedge reap, a reset recreate or a fence (each starts a new runner or advances the counter) leaves a receipt
// issued before it naming a binding that no longer exists.
export interface BindingInstance {
  readonly epoch: string;
  readonly fencingCounter: number;
}

// The signing half of the issuance proof: an Ed25519 key as the anchor keypair exposes it (src/audit/anchor.ts Ed25519Signer).
export interface ReceiptSigner {
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

// What the issuer's own register says of one receipt digest (FF-R-11). registered is false when the register holds no record that
// the issuer issued it (a forged receipt signed with a leaked key, a receipt older than the register's retention). Otherwise
// elapsedMs is the time since issuance on the monotonic clock of the issuer's host, a clock that never steps, or undefined when the
// record was made in another boot, whose readings are not comparable: the receipt's wall-clock window then stands alone.
export type IssuanceReading =
  | { readonly registered: false }
  | { readonly registered: true; readonly elapsedMs: number | undefined };

// The lookup of a register: the reading for one receipt digest of the session the lookup was made for.
export type IssuanceLookup = (digest: string) => IssuanceReading;

// What the verifier trusts independently of the receipt: the hex of the Ed25519 public key receipts are accepted from (absent when
// the verifier holds none, which refuses every receipt as unauthenticated) and the session's binding instance now (absent when it
// cannot be read, which refuses as superseded: fail closed). issuance, when the verifier holds the issuer's register, is the
// lookup that bounds a receipt's window on the issuer's monotonic clock; absent (an offline verifier), only the wall-clock window
// is judged.
export interface ReceiptAuthority {
  readonly signerPublicKey: string | undefined;
  readonly instance: BindingInstance | undefined;
  readonly issuance?: IssuanceLookup | undefined;
}

// The binding receipt: the loop credential a pre-flight PASS issues. The
// digest covers every field except the digest itself, in the canonical form
// below, so a consumer can recompute it and prove the body has not been
// altered since issuance. The digest proves self-consistency, not issuance:
// anyone can recompute it over a forged body, so a passing digest alone is
// never a credential: signature is the issuer's Ed25519 signature over the
// digest (domain-separated), made with the key whose public half is signer,
// and the seam accepts a receipt only when signer is the key it trusts and
// the signature verifies. The seam verdict must still check the host, the
// window, the binding instance and the caller's live binding. checksDigest
// covers the check set alone, so a verdict provenance graph can cite the
// evidence a PASS rested on without citing the whole credential.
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
  readonly epoch: string;
  readonly fencingCounter: number;
  readonly signer: string;
  readonly digest: string;
  readonly signature: string;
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

// The fields the receipt digest covers: everything except the digest itself and the signature over it.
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
    epoch: receipt.epoch,
    fencingCounter: receipt.fencingCounter,
    signer: receipt.signer,
  };
}

// The digest a receipt body must carry (the body excludes the digest and the signature). Exported so consumers (and the seam)
// verify a presented receipt by the same rule the issuer used. The digest
// proves only that the body is unchanged since the last recomputation: a
// forged body with a freshly recomputed digest still passes this check, so
// the digest alone never proves the pre-flight ever ran; the signature does.
export function bindingReceiptDigest(receipt: BindingReceipt): string {
  return digestOf("realm-binding-receipt", receiptBody(receipt));
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

// A canonical absolute path spelling: it starts with a slash, names at least one segment, has no empty, `.` or `..` segment (so no
// `//` and no trailing slash) and no control character. A receipt carries the realpath of its workspace, so one session has one
// spelling and the boundary compares it byte for byte; a non-canonical spelling is not a receipt workspace.
function isWorkspaceRoot(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.length <= 1) {
    return false;
  }
  if (value.split("/").slice(1).some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isFencingCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// The signature a signer makes over a receipt digest: Ed25519 over the domain and the digest, as lowercase hex.
function signDigest(signer: ReceiptSigner, digest: string): string {
  return Buffer.from(signer.sign(Buffer.from(`${SIGNATURE_DOMAIN}${digest}`, "utf8"))).toString("hex");
}

// Whether signature is a valid signature over digest by the Ed25519 public key given as 64 hex characters. A key or signature
// that is not well-formed verifies nothing.
function signatureHolds(publicKeyHex: string, digest: string, signature: string): boolean {
  if (!SIGNER_PATTERN.test(publicKeyHex) || !SIGNATURE_PATTERN.test(signature)) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    return verifySignature(null, Buffer.from(`${SIGNATURE_DOMAIN}${digest}`, "utf8"), key, Buffer.from(signature, "hex"));
  } catch {
    // A key the crypto library cannot load is not a key that verified.
    return false;
  }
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
// fail-carrying receipt must not pass even the shape gate), a canonical
// workspace spelling, and digests, instance, signer and signature of the
// right shape. The digest and signature VALUES are not compared here; that
// is verifyBindingReceipt's step, so a tampered receipt is refused as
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
    "epoch",
    "expiresAt",
    "fencingCounter",
    "host",
    "issuedAt",
    "purpose",
    "sessionId",
    "signature",
    "signer",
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
  if (typeof record["host"] !== "string" || !HOST_ID_PATTERN.test(record["host"]) || !(HOST_IDS as readonly string[]).includes(record["host"])) {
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
    DIGEST_PATTERN.test(record["digest"]) &&
    typeof record["epoch"] === "string" &&
    DIGEST_PATTERN.test(record["epoch"]) &&
    isFencingCounter(record["fencingCounter"]) &&
    typeof record["signer"] === "string" &&
    SIGNER_PATTERN.test(record["signer"]) &&
    typeof record["signature"] === "string" &&
    SIGNATURE_PATTERN.test(record["signature"])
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
  // The binding instance the PASS was evaluated against, and the key that signs the receipt.
  readonly instance: BindingInstance;
  readonly signer: ReceiptSigner;
}

// Issues the receipt for one evaluated PASS. The invariants are the
// contract's, and a violation throws: a receipt is never issued on a failed
// or empty check set, never for a malformed host id or binding identity, and never with a lifetime outside the
// published bounds. The returned receipt and its check set are frozen.
export function issueBindingReceipt(input: BindingReceiptInput): BindingReceipt {
  if (!isWorkspaceRoot(input.workspace)) {
    throw new Error("binding receipt: the workspace must be an absolute path without a .. segment");
  }
  if (!SESSION_ID_PATTERN.test(input.sessionId)) {
    throw new Error("binding receipt: the session id is outside the bounded id shape");
  }
  if (!HOST_ID_PATTERN.test(input.host) || !(HOST_IDS as readonly string[]).includes(input.host)) {
    throw new Error("binding receipt: the host id is not a known host");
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
  if (!DIGEST_PATTERN.test(input.instance.epoch) || !isFencingCounter(input.instance.fencingCounter)) {
    throw new Error("binding receipt: the binding instance is malformed");
  }
  const signerHex = Buffer.from(input.signer.publicKey).toString("hex");
  if (!SIGNER_PATTERN.test(signerHex)) {
    throw new Error("binding receipt: the signer must be an Ed25519 public key");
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
    epoch: input.instance.epoch,
    fencingCounter: input.instance.fencingCounter,
    signer: signerHex,
    digest: "",
    signature: "",
  };
  const digest = bindingReceiptDigest(partial);
  return Object.freeze({ ...partial, digest, signature: signDigest(input.signer, digest) });
}

// Why a seam presentation was refused. The order verifyBindingReceipt
// applies them is part of the contract: shape first (malformed), then the
// self-verifying digest (digest-mismatch), then the issuance proof
// (unauthenticated: the signer is not the key the verifier trusts, the
// signature does not verify, or the verifier holds the issuer's register and
// it has no record of issuing this receipt), then the binding the receipt names against the
// seam's binding (binding-mismatch), then the binding instance
// (binding-superseded: the session's epoch or fencing counter moved on since
// issuance), then the receipt's own window (not-yet-valid, expired), then
// the live fact (binding-not-live). The window is also measured on the
// issuer's monotonic clock when the register gives it: a receipt older than
// its ttl plus the leeway by that clock is expired whatever the wall clock
// says, so a rewound clock cannot extend it.
export type ReceiptRefusal =
  | "malformed"
  | "digest-mismatch"
  | "unauthenticated"
  | "binding-mismatch"
  | "binding-superseded"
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
// seam's clock, the verifier's own authority (the key it trusts and the
// binding instance now), and whether the named binding is live at
// presentation time. The liveness fact is the seam's own live re-evaluation,
// never the receipt's claim: an unexpired receipt over a dead binding is
// refused. skewSeconds widens the window on both sides (a verifier on another
// host, or after a clock step); absent it is zero, and it is clamped to
// BINDING_RECEIPT_MAX_SKEW_SECONDS.
export interface ReceiptPresentation {
  readonly workspace: string;
  readonly sessionId: string;
  // The host the seam guards. Absent, the seam guards the session whichever host's binding the pre-flight evaluated.
  readonly host?: string;
  readonly now: Date;
  readonly bindingLive: boolean;
  readonly authority: ReceiptAuthority;
  readonly skewSeconds?: number;
}

// What the phase-boundary seam presents: the same binding and clock, and the key the verifier trusts. The boundary snapshot
// runs only while the session is stopped, so there is no live binding or current instance to compare; everything else the full
// seam checks still holds.
export interface BoundaryPresentation {
  readonly workspace: string;
  readonly sessionId: string;
  // As ReceiptPresentation.host.
  readonly host?: string | undefined;
  readonly now: Date;
  readonly signerPublicKey: string | undefined;
  readonly skewSeconds?: number;
  // The issuer's register lookup for this session, as ReceiptAuthority.issuance.
  readonly issuance?: IssuanceLookup | undefined;
}

function verdict(reason: "accepted" | ReceiptRefusal): ReceiptVerdict {
  return Object.freeze({
    accepted: reason === "accepted",
    contractId: BINDING_RECEIPT_CONTRACT_ID,
    contractVersion: BINDING_RECEIPT_VERSION,
    reason,
  });
}

function skewMs(skewSeconds: number | undefined): number {
  if (skewSeconds === undefined || !Number.isFinite(skewSeconds) || skewSeconds <= 0) {
    return 0;
  }
  return Math.min(skewSeconds, BINDING_RECEIPT_MAX_SKEW_SECONDS) * 1000;
}

// A receipt that passed the shared steps, and the time since its issuance on the issuer's monotonic clock when the register gave it.
interface Judged {
  readonly receipt: BindingReceipt;
  readonly elapsedMs: number | undefined;
}

// The facts every seam shares, in the contract's order: shape, digest, issuance proof, binding. Returns a refusal reason, or the
// checked receipt when all passed. The instance, window and liveness steps differ per seam and run after the binding step.
function judgeCommon(
  receipt: unknown,
  seam: {
    readonly workspace: string;
    readonly sessionId: string;
    readonly host?: string | undefined;
    readonly signerPublicKey: string | undefined;
    readonly issuance?: IssuanceLookup | undefined;
  },
): Judged | ReceiptRefusal {
  if (!isBindingReceipt(receipt)) {
    return "malformed";
  }
  if (bindingReceiptDigest(receipt) !== receipt.digest || bindingChecksDigest(receipt.checks) !== receipt.checksDigest) {
    return "digest-mismatch";
  }
  // The digest is an unkeyed sha256 anyone can recompute over a forged body. The issuance proof is the signature: the receipt
  // must name the key the verifier trusts, and that key must have signed this digest.
  if (seam.signerPublicKey === undefined || receipt.signer !== seam.signerPublicKey || !signatureHolds(receipt.signer, receipt.digest, receipt.signature)) {
    return "unauthenticated";
  }
  // The issuer's own record of the issuance (FF-R-11): a signed receipt the issuer never issued, or no longer remembers, is not a
  // credential it stands behind.
  const issued = seam.issuance?.(receipt.digest);
  if (issued !== undefined && !issued.registered) {
    return "unauthenticated";
  }
  // The check set must be exactly the live probes of the receipt's host, and the host the one the seam names, when it names
  // one: binding evidence that does not name this binding is a binding mismatch, never a pass.
  const seamHost = seam.host ?? BINDING_RECEIPT_DEFAULT_HOST;
  const expected = bindingCheckIdsFor(seamHost);
  if (receipt.checks.length !== expected.length || receipt.checks.some((check, index) => check.id !== expected[index])) {
    return "binding-mismatch";
  }
  if (receipt.host !== seamHost) {
    return "binding-mismatch";
  }
  if (receipt.workspace !== seam.workspace || receipt.sessionId !== seam.sessionId) {
    return "binding-mismatch";
  }
  return { receipt, elapsedMs: issued?.elapsedMs };
}

// The window step: the seam's clock inside the receipt's window widened by the leeway on both sides, and, when the issuer's register
// gave the time since issuance on its monotonic clock, that time inside the ttl widened by the leeway. The second bound is the one a
// stepped wall clock cannot move: a backward step extends the wall window, never the monotonic one.
function judgeWindow(judged: Judged, now: Date, skewSeconds: number | undefined): ReceiptRefusal | undefined {
  const { receipt, elapsedMs } = judged;
  const nowMs = now.getTime();
  const leewayMs = skewMs(skewSeconds);
  if (Number.isNaN(nowMs) || nowMs < Date.parse(receipt.issuedAt) - leewayMs) {
    return "not-yet-valid";
  }
  if (nowMs >= Date.parse(receipt.expiresAt) + leewayMs) {
    return "expired";
  }
  if (elapsedMs !== undefined && elapsedMs >= receipt.ttlSeconds * 1000 + leewayMs) {
    return "expired";
  }
  return undefined;
}

// Verifies one presented receipt at a phase seam. The receipt is accepted
// only when it is a well-formed version 1.1 receipt (which carries only pass
// checks), its digest recomputes over its own body, the signature over that
// digest verifies under the key the verifier trusts, it carries its host's
// check set (and names the seam's host, when given), it names the seam's workspace and current session, it names the
// session's binding instance as it is now (same epoch and fencing counter),
// the seam's clock is inside its window (with the stated leeway), and the
// named binding is still live. The digest proves only self-consistency; the
// signature is the issuance proof.
export function verifyBindingReceipt(receipt: unknown, presentation: ReceiptPresentation): ReceiptVerdict {
  const common = judgeCommon(receipt, {
    workspace: presentation.workspace,
    sessionId: presentation.sessionId,
    host: presentation.host,
    signerPublicKey: presentation.authority.signerPublicKey,
    issuance: presentation.authority.issuance,
  });
  if (typeof common === "string") {
    return verdict(common);
  }
  const accepted = common.receipt;
  const { instance } = presentation.authority;
  if (instance === undefined || accepted.epoch !== instance.epoch || accepted.fencingCounter !== instance.fencingCounter) {
    return verdict("binding-superseded");
  }
  const window = judgeWindow(common, presentation.now, presentation.skewSeconds);
  if (window !== undefined) {
    return verdict(window);
  }
  if (!presentation.bindingLive) {
    return verdict("binding-not-live");
  }
  return verdict("accepted");
}

// Verifies a receipt at the phase-boundary snapshot (Realm 20 E2): the full seam minus the two facts a stopped session cannot
// give, the binding instance and the live binding. A forged, mismatched, expired or other-host receipt is refused, so the
// digest the lineage records is the digest of a receipt the issuer signed for this project.
export function verifyBindingReceiptAtBoundary(receipt: unknown, presentation: BoundaryPresentation): ReceiptVerdict {
  const common = judgeCommon(receipt, presentation);
  if (typeof common === "string") {
    return verdict(common);
  }
  const window = judgeWindow(common, presentation.now, presentation.skewSeconds);
  return verdict(window ?? "accepted");
}
