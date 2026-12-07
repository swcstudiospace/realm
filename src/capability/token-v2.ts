// Capability token v2 (rcap2): a UCAN-shaped Ed25519 delegation chain, minted and verified with Node built-ins
// only. Wire form: the prefix rcap2, a dot, base64url of the payload bytes, a dot, base64url of the Ed25519
// signature over the domain separator, a zero byte and the payload bytes.
//
// The payload is a JSON object with exactly the keys v, iss, aud, sub, sid, host, kid, cmd, caps, pol, nonce,
// iat, nbf, exp in that order, plus a final prf key on a delegated token holding the one parent token text.
// iss, aud and sub are did:keys (./did-key.ts); cmd is always "/realm/tool" and pol is always the session and
// host binding [["==",".sid",sid],["==",".host",host]]. A root token is issued by the keyring-derived issuer:
// the keyring secret named by kid is run through HMAC-SHA256 under the realm-capt-v2-issuer-seed domain to get
// the issuer's Ed25519 seed, so no keyring secret ever signs directly and sub is iss is that issuer DID. A
// delegated token is signed by the parent token's aud and may only attenuate: caps a subset, exp no later,
// iat and nbf no earlier than the parent's beyond the clock skew, and sub, sid, host, kid, cmd and pol
// unchanged.
//
// verifyUcanToken runs a fixed order (format, kid known, signature, payload schema and canonical form,
// version, chain binding and attenuation, time window, session, capability), so a refusal is deterministic.
// The refusal classes are the rcap1 internal names (a bad signature is "bad-mac"); a later layer maps every one
// of them to POLICY_DENIED and puts no class on the wire. The principal is returned only once the complete
// chain has authenticated, never for an earlier refusal.
//
// Privacy rule: nothing here logs, and no result, error or refusal carries a key, a seed, the token text or
// the payload text. Success claims omit prf, which is token text. This module imports no audit code.

import { Buffer } from "node:buffer";
import { createHmac, createPrivateKey, createPublicKey, sign as ed25519Sign } from "node:crypto";
import { makeRealmError } from "../core/errors.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import { didKeyOf, publicKeyOfDidKey, verifyEd25519Signature } from "./did-key.js";
import {
  KEY_BYTES,
  TOKEN_CAPABILITIES,
  type RefusalClass,
  type TokenCapability,
  type TokenPrincipal,
} from "./token.js";

export const UCAN_TOKEN_PREFIX = "rcap2";
export const MAX_UCAN_CHAIN_DEPTH = 4;
export const MAX_UCAN_TOKEN_CHARS = 8192;

// An Ed25519 signer under a did:key. sign covers raw message bytes and returns the 64-byte signature; the
// private key stays inside the closure that built the signer and is never a property of it.
export interface UcanSigner {
  readonly did: string;
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

// The full claim set a verified token carries, prf aside. nonce is the decoded 16 bytes.
export interface UcanClaims {
  readonly v: 2;
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly sid: string;
  readonly host: HostId;
  readonly kid: string;
  readonly cmd: "/realm/tool";
  readonly caps: readonly TokenCapability[];
  readonly pol: readonly (readonly ["==", string, string])[];
  readonly nonce: Uint8Array;
  readonly iat: number;
  readonly nbf: number;
  readonly exp: number;
}

// What a caller gives the minters: v, iss, sub, cmd and pol are derived, caps are sorted by the minter.
type MintClaims = Omit<UcanClaims, "v" | "iss" | "sub" | "cmd" | "pol">;

// The root token's host and key id plus the final token's aud DID, all authentic once the chain verifies.
export interface UcanPrincipal extends TokenPrincipal {
  readonly did: string;
}

export type UcanVerifyResult =
  | { readonly ok: true; readonly claims: UcanClaims; readonly principal: UcanPrincipal }
  | { readonly ok: false; readonly refusal: RefusalClass; readonly principal?: UcanPrincipal };

// A keyring-key lookup from kid. undefined stands for an unknown kid and for a revoked one.
export type IssuerKeyLookup = (kid: string) => Uint8Array | undefined;

const COMMAND = "/realm/tool";
const SIGN_DOMAIN = "realm-capt-v2\u0000";
const ISSUER_SEED_DOMAIN = "realm-capt-v2-issuer-seed\u0000";
const FIELD_ORDER = Object.freeze([
  "v",
  "iss",
  "aud",
  "sub",
  "sid",
  "host",
  "kid",
  "cmd",
  "caps",
  "pol",
  "nonce",
  "iat",
  "nbf",
  "exp",
]);
const KID_PATTERN = /^[a-z0-9]{1,16}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]+$/;
const CLOCK_SKEW_SECONDS = 60;
const MAX_LIFETIME_SECONDS = 86400;
const NONCE_BYTES = 16;
const SEED_BYTES = 32;
const SIGNATURE_BYTES = 64;
// PKCS8 header for an Ed25519 private key (RFC 8410): the fixed DER bytes before the 32-byte seed.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

interface Fields {
  readonly v: number;
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly sid: string;
  readonly host: HostId;
  readonly kid: string;
  readonly caps: readonly TokenCapability[];
  readonly nonce: Uint8Array;
  readonly iat: number;
  readonly nbf: number;
  readonly exp: number;
  readonly prf?: string;
}

interface Level {
  readonly payload: Buffer;
  readonly signature: Buffer;
  readonly record: Readonly<Record<string, unknown>>;
}

// UTF-16 code unit order, the order the payload schema demands of caps.
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function signingInput(payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(SIGN_DOMAIN, "utf8"), Buffer.from(payload)]);
}

// Strict base64url: the alphabet only, and the decoded bytes must re-encode to the same text.
function decodeStrict(text: string): Buffer | null {
  if (!BASE64URL_ALPHABET.test(text)) {
    return null;
  }
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : null;
}

function capsOf(value: unknown): readonly TokenCapability[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: readonly unknown[] = value;
  const caps: TokenCapability[] = [];
  for (const item of items) {
    const capability = TOKEN_CAPABILITIES.find((known) => known === item);
    const previous = caps.at(-1);
    if (capability === undefined || (previous !== undefined && previous >= capability)) {
      return null;
    }
    caps.push(capability);
  }
  return caps;
}

function polOf(value: unknown, sid: unknown, host: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 2) {
    return false;
  }
  const expected: readonly (readonly unknown[])[] = [
    ["==", ".sid", sid],
    ["==", ".host", host],
  ];
  return expected.every((clause, index) => {
    const actual: unknown = value[index];
    return (
      Array.isArray(actual) &&
      actual.length === clause.length &&
      clause.every((part, partIndex) => actual[partIndex] === part)
    );
  });
}

function nonceOf(value: unknown): Uint8Array | null {
  if (typeof value !== "string") {
    return null;
  }
  const bytes = decodeStrict(value);
  return bytes !== null && bytes.length === NONCE_BYTES ? new Uint8Array(bytes) : null;
}

// The payload schema stage: exactly the canonical keys in order (prf last when present), and a valid value for
// each. The version is checked for its type only; a version other than 2 is its own stage.
function fieldsOf(record: Readonly<Record<string, unknown>>): Fields | null {
  const keys = Object.keys(record);
  const hasPrf = keys.length === FIELD_ORDER.length + 1 && keys.at(-1) === "prf";
  if (
    !(keys.length === FIELD_ORDER.length || hasPrf) ||
    !FIELD_ORDER.every((name, index) => keys[index] === name)
  ) {
    return null;
  }
  const { v, iss, aud, sub, sid, host: hostValue, kid, cmd, caps: capsValue, pol, nonce, iat, nbf, exp } = record;
  const host = HOST_IDS.find((id) => id === hostValue);
  const caps = capsOf(capsValue);
  const nonceBytes = nonceOf(nonce);
  const prf = record["prf"];
  const prfText = Array.isArray(prf) && prf.length === 1 && typeof prf[0] === "string" ? prf[0] : undefined;
  if (
    typeof v !== "number" ||
    !Number.isSafeInteger(v) ||
    typeof iss !== "string" ||
    publicKeyOfDidKey(iss) === null ||
    typeof aud !== "string" ||
    publicKeyOfDidKey(aud) === null ||
    typeof sub !== "string" ||
    publicKeyOfDidKey(sub) === null ||
    typeof sid !== "string" ||
    !SESSION_ID_PATTERN.test(sid) ||
    host === undefined ||
    typeof kid !== "string" ||
    !KID_PATTERN.test(kid) ||
    cmd !== COMMAND ||
    caps === null ||
    !polOf(pol, sid, host) ||
    nonceBytes === null ||
    typeof iat !== "number" ||
    !Number.isSafeInteger(iat) ||
    typeof nbf !== "number" ||
    !Number.isSafeInteger(nbf) ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    (hasPrf && (prfText === undefined || prfText.length === 0))
  ) {
    return null;
  }
  const fields: Fields = {
    v,
    iss,
    aud,
    sub,
    sid,
    host,
    kid,
    caps,
    nonce: nonceBytes,
    iat,
    nbf,
    exp,
    ...(hasPrf ? { prf: prfText as string } : {}),
  };
  return fields;
}

// The one canonical serialization of a schema-valid claim set, in payload order.
function canonicalPayload(fields: Fields): Buffer {
  const record: Record<string, unknown> = {
    v: fields.v,
    iss: fields.iss,
    aud: fields.aud,
    sub: fields.sub,
    sid: fields.sid,
    host: fields.host,
    kid: fields.kid,
    cmd: COMMAND,
    caps: fields.caps,
    pol: [
      ["==", ".sid", fields.sid],
      ["==", ".host", fields.host],
    ],
    nonce: Buffer.from(fields.nonce).toString("base64url"),
    iat: fields.iat,
    nbf: fields.nbf,
    exp: fields.exp,
  };
  if (fields.prf !== undefined) {
    record["prf"] = [fields.prf];
  }
  return Buffer.from(JSON.stringify(record), "utf8");
}

function plainObject(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Readonly<Record<string, unknown>>;
}

// One token's structural parse, or null. Signature and schema are later stages.
function parseLevel(text: unknown): Level | null {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_UCAN_TOKEN_CHARS) {
    return null;
  }
  const parts = text.split(".");
  const [prefix, payloadText, signatureText] = parts;
  if (parts.length !== 3 || prefix !== UCAN_TOKEN_PREFIX || payloadText === undefined || signatureText === undefined) {
    return null;
  }
  const payload = decodeStrict(payloadText);
  const signature = decodeStrict(signatureText);
  if (payload === null || signature === null || signature.length !== SIGNATURE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    return null;
  }
  const record = plainObject(parsed);
  return record === null ? null : { payload, signature, record };
}

// The chain from the presented token down to its root, or null when the prf linkage is not token text or the
// chain runs past the depth cap. Depth counts tokens: a root alone is depth one.
function parseChain(text: unknown): Level[] | null {
  const levels: Level[] = [];
  let current: unknown = text;
  for (;;) {
    const level = parseLevel(current);
    if (level === null) {
      return null;
    }
    levels.push(level);
    if (levels.length > MAX_UCAN_CHAIN_DEPTH) {
      return null;
    }
    const prf = level.record["prf"];
    if (prf === undefined) {
      return levels;
    }
    if (!(Array.isArray(prf) && prf.length === 1 && typeof prf[0] === "string" && prf[0].length > 0)) {
      return null;
    }
    current = prf[0];
  }
}

// Builds a signer from a 32-byte Ed25519 seed. A seed of any other size is SCHEMA_INVALID.
export function signerFromSeed(seed: Uint8Array): UcanSigner {
  if (!(seed instanceof Uint8Array) || seed.length !== SEED_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return Object.freeze({
    did: didKeyOf(publicKey),
    publicKey,
    sign(message: Uint8Array): Uint8Array {
      return new Uint8Array(ed25519Sign(null, Buffer.from(message), privateKey));
    },
  });
}

// The issuer signer a keyring key names: the HMAC of the issuer-seed domain under the key is the Ed25519 seed.
export function issuerSignerFromKeyringKey(key: Uint8Array): UcanSigner {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return signerFromSeed(createHmac("sha256", key).update(ISSUER_SEED_DOMAIN).digest());
}

// The issuer's raw Ed25519 public key, for DID and address derivation without holding a signer.
export function issuerPublicKeyFromKeyringKey(key: Uint8Array): Uint8Array {
  return new Uint8Array(issuerSignerFromKeyringKey(key).publicKey);
}

function assertSigner(signer: UcanSigner): void {
  const derived = publicKeyOfDidKey(signer.did);
  if (
    derived === null ||
    !(signer.publicKey instanceof Uint8Array) ||
    signer.publicKey.length !== derived.length ||
    !derived.every((byte, index) => signer.publicKey[index] === byte) ||
    typeof signer.sign !== "function"
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Serializes, signs and checks one token. A claim set the schema stage would refuse is SCHEMA_INVALID, so a
// minted token is always schema-valid and canonical. Lifetime is the caller's business, as in rcap1.
function sealToken(signer: UcanSigner, fields: Fields): string {
  const payload = canonicalPayload(fields);
  const record = plainObject(JSON.parse(payload.toString("utf8")) as unknown);
  if (record === null || fieldsOf(record) === null || fields.v !== 2) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const signature = signer.sign(signingInput(payload));
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const text = `${UCAN_TOKEN_PREFIX}.${payload.toString("base64url")}.${Buffer.from(signature).toString("base64url")}`;
  if (text.length > MAX_UCAN_TOKEN_CHARS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return text;
}

function mintFields(claims: MintClaims): Omit<Fields, "v" | "iss" | "sub" | "prf"> {
  if (!(claims.nonce instanceof Uint8Array) || claims.nonce.length !== NONCE_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    aud: claims.aud,
    sid: claims.sid,
    host: claims.host,
    kid: claims.kid,
    caps: [...claims.caps].sort(byCodeUnit),
    nonce: new Uint8Array(claims.nonce),
    iat: claims.iat,
    nbf: claims.nbf,
    exp: claims.exp,
  };
}

// Mints a root token under the issuer the keyring key names. sub is iss is that issuer DID.
export function mintRootToken(key: Uint8Array, claims: MintClaims): string {
  const signer = issuerSignerFromKeyringKey(key);
  return sealToken(signer, { v: 2, iss: signer.did, sub: signer.did, ...mintFields(claims) });
}

// The schema-valid, canonical, signature-checked fields of a parent chain, or null. The root issuer binding
// to a keyring key cannot be checked here (no lookup), so delegation from a forged root still fails at verify.
function parentChainFields(parentText: string): Fields[] | null {
  const levels = parseChain(parentText);
  if (levels === null) {
    return null;
  }
  const chain: Fields[] = [];
  for (const level of levels) {
    const fields = fieldsOf(level.record);
    if (fields === null || fields.v !== 2 || !canonicalPayload(fields).equals(level.payload)) {
      return null;
    }
    const issuerKey = publicKeyOfDidKey(fields.iss);
    if (issuerKey === null || !verifyEd25519Signature(issuerKey, signingInput(level.payload), level.signature)) {
      return null;
    }
    chain.push(fields);
  }
  return chain;
}

function attenuates(child: Fields, parent: Fields): boolean {
  return (
    child.iss === parent.aud &&
    child.sub === parent.sub &&
    child.sid === parent.sid &&
    child.host === parent.host &&
    child.kid === parent.kid &&
    child.caps.every((capability) => parent.caps.includes(capability)) &&
    child.exp <= parent.exp &&
    child.iat >= parent.iat - CLOCK_SKEW_SECONDS &&
    child.nbf >= parent.nbf - CLOCK_SKEW_SECONDS
  );
}

// Delegates a parent token: signer must be the parent token's aud, and the claims may only attenuate the
// parent's. Any widening (capability, expiry, session, host or kid) is SCHEMA_INVALID; sub, cmd and pol are
// inherited, so they cannot be expressed at all. A parent chain already at the depth cap cannot delegate.
export function delegateToken(parent: string, signer: UcanSigner, claims: MintClaims): string {
  assertSigner(signer);
  const chain = parentChainFields(parent);
  const parentFields = chain?.[0];
  if (chain === null || parentFields === undefined || chain.length >= MAX_UCAN_CHAIN_DEPTH) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const fields: Fields = {
    v: 2,
    iss: signer.did,
    sub: parentFields.sub,
    ...mintFields(claims),
    prf: parent,
  };
  if (!attenuates(fields, parentFields)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return sealToken(signer, fields);
}

function refuse(refusal: RefusalClass, principal?: UcanPrincipal): UcanVerifyResult {
  return principal === undefined ? { ok: false, refusal } : { ok: false, refusal, principal };
}

// Verifies a chain for the expected session and the capability the call needs (null when it needs none), at
// nowSeconds. Never throws, never returns a key or token text. The needed capability is checked against the
// final token's caps only; the principal (root host and kid, final aud DID) rides only on refusals after the
// complete chain has authenticated.
export function verifyUcanToken(
  text: unknown,
  lookup: IssuerKeyLookup,
  sessionId: string,
  needed: TokenCapability | null,
  nowSeconds: number,
): UcanVerifyResult {
  // Stage 1: format, the whole prf chain within the depth cap.
  const levels = parseChain(text);
  const rootLevel = levels?.at(-1);
  if (levels === null || rootLevel === undefined) {
    return refuse("format");
  }
  const rootKid = rootLevel.record["kid"];
  if (typeof rootKid !== "string") {
    return refuse("format");
  }
  // Stage 2: root kid known and not revoked. A lookup that throws or returns a key of the wrong size is unknown.
  let issuerKey: Uint8Array | undefined;
  try {
    issuerKey = lookup(rootKid);
  } catch {
    return refuse("unknown-kid");
  }
  if (issuerKey?.length !== KEY_BYTES) {
    return refuse("unknown-kid");
  }
  const issuer = issuerPublicKeyFromKeyringKey(issuerKey);
  const issuerDid = didKeyOf(issuer);
  // Stage 3: every signature. The root must be the keyring-derived issuer; the rest sign under their iss DID.
  for (const level of levels) {
    const isRoot = level === rootLevel;
    const iss = level.record["iss"];
    const publicKey = isRoot ? issuer : publicKeyOfDidKey(iss);
    if (
      (isRoot && iss !== issuerDid) ||
      publicKey === null ||
      !verifyEd25519Signature(publicKey, signingInput(level.payload), level.signature)
    ) {
      return refuse("bad-mac");
    }
  }
  // Stage 4: payload schema and canonical reconstruction of every level, before any claim is read.
  const chain: Fields[] = [];
  for (const level of levels) {
    const fields = fieldsOf(level.record);
    if (fields === null || !canonicalPayload(fields).equals(level.payload)) {
      return refuse("bad-payload");
    }
    chain.push(fields);
  }
  // Stage 5: version at every level.
  if (chain.some((fields) => fields.v !== 2)) {
    return refuse("bad-version");
  }
  // Stage 6: chain binding and attenuation. The root's sub is its iss; each child only narrows its parent.
  const finalFields = chain[0] as Fields;
  const rootFields = chain.at(-1) as Fields;
  if (rootFields.sub !== rootFields.iss || rootFields.iss !== issuerDid) {
    return refuse("bad-payload");
  }
  for (let index = 0; index + 1 < chain.length; index++) {
    if (!attenuates(chain[index] as Fields, chain[index + 1] as Fields)) {
      return refuse("bad-payload");
    }
  }
  // The complete chain has authenticated: the principal is authentic from here on.
  const principal: UcanPrincipal = { host: rootFields.host, kid: rootFields.kid, did: finalFields.aud };
  // Stage 7: time window at every level. iat and nbf may lead the clock by the skew; exp allows none.
  for (const fields of chain) {
    const lifetime = fields.exp - fields.iat;
    if (
      fields.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      fields.nbf > nowSeconds + CLOCK_SKEW_SECONDS ||
      fields.exp <= nowSeconds ||
      fields.exp <= fields.nbf ||
      lifetime < 1 ||
      lifetime > MAX_LIFETIME_SECONDS
    ) {
      return refuse("time-window", principal);
    }
  }
  // Stage 8: session binding (every level carries the same sid by stage 6).
  if (finalFields.sid !== sessionId) {
    return refuse("wrong-session", principal);
  }
  // Stage 9: capability, against the final token's caps only.
  if (needed !== null && !finalFields.caps.includes(needed)) {
    return refuse("capability-not-granted", principal);
  }
  return {
    ok: true,
    claims: {
      v: 2,
      iss: finalFields.iss,
      aud: finalFields.aud,
      sub: finalFields.sub,
      sid: finalFields.sid,
      host: finalFields.host,
      kid: finalFields.kid,
      cmd: COMMAND,
      caps: [...finalFields.caps],
      pol: [
        ["==", ".sid", finalFields.sid],
        ["==", ".host", finalFields.host],
      ],
      nonce: new Uint8Array(finalFields.nonce),
      iat: finalFields.iat,
      nbf: finalFields.nbf,
      exp: finalFields.exp,
    },
    principal,
  };
}

// The presented token's exp without verification, for refresh timing only, or null when the text is not a
// token with an integer exp. Never throws; the value is unauthenticated.
export function ucanTokenExpiry(text: unknown): number | null {
  const level = parseLevel(text);
  const exp = level?.record["exp"];
  return typeof exp === "number" && Number.isSafeInteger(exp) ? exp : null;
}
