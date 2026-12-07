import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  base58Decode,
  base58Encode,
  didKeyOf,
  isDidKey,
  publicKeyOfDidKey,
  publicKeyOfSolanaAddress,
  solanaAddressOf,
  verifyEd25519Signature,
} from "../../src/capability/did-key.js";
import {
  MAX_UCAN_CHAIN_DEPTH,
  UCAN_TOKEN_PREFIX,
  delegateToken,
  issuerPublicKeyFromKeyringKey,
  issuerSignerFromKeyringKey,
  mintRootToken,
  signerFromSeed,
  ucanTokenExpiry,
  verifyUcanToken,
  type IssuerKeyLookup,
  type UcanSigner,
  type UcanVerifyResult,
} from "../../src/capability/token-v2.js";
import type { RefusalClass, TokenCapability } from "../../src/capability/token.js";
import { RealmError } from "../../src/core/errors.js";
import type { HostId } from "../../src/host/types.js";

// Deterministic rcap2 matrix: fixed keys and seeds, no randomness. Every forged row carries a genuinely valid
// signature for its signer unless the row is the signature row, so each refusal is the stage it names.

const NOW = 1_700_000_000;
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const lookup: IssuerKeyLookup = (kid) => (kid === "k1" ? KEY : undefined);

const issuer = issuerSignerFromKeyringKey(KEY);
const hostSigner = signerFromSeed(Buffer.alloc(32, 11));
const subSigner = signerFromSeed(Buffer.alloc(32, 12));
const otherSigner = signerFromSeed(Buffer.alloc(32, 13));

const NONCE = Buffer.alloc(16, 3);
const ROOT_CLAIMS = {
  aud: hostSigner.did,
  sid: "s1",
  host: "cursor" as HostId,
  kid: "k1",
  caps: ["fs.read", "fs.list"] as TokenCapability[],
  nonce: NONCE,
  iat: NOW,
  nbf: NOW,
  exp: NOW + 3600,
};
const CHILD_CLAIMS = {
  aud: subSigner.did,
  sid: "s1",
  host: "cursor" as HostId,
  kid: "k1",
  caps: ["fs.read"] as TokenCapability[],
  nonce: Buffer.alloc(16, 4),
  iat: NOW + 10,
  nbf: NOW + 10,
  exp: NOW + 1800,
};

const ROOT = mintRootToken(KEY, ROOT_CLAIMS);
const CHILD = delegateToken(ROOT, hostSigner, CHILD_CLAIMS);

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function partsOf(token: string): { payload: string; signature: string } {
  const [, payload, signature] = token.split(".");
  assert.ok(payload !== undefined && signature !== undefined);
  return { payload, signature };
}

function payloadTextOf(token: string): string {
  return Buffer.from(partsOf(token).payload, "base64url").toString("utf8");
}

// Test-only forger: signs the payload text exactly as given, canonical or not.
function forgeRaw(signer: UcanSigner, payloadText: string): string {
  const payload = Buffer.from(payloadText, "utf8");
  const signature = signer.sign(Buffer.concat([Buffer.from("realm-capt-v2\u0000", "utf8"), payload]));
  return `${UCAN_TOKEN_PREFIX}.${payload.toString("base64url")}.${Buffer.from(signature).toString("base64url")}`;
}

function forge(signer: UcanSigner, payloadObject: Readonly<Record<string, unknown>>): string {
  return forgeRaw(signer, JSON.stringify(payloadObject));
}

// The canonical root payload, with the given members replaced (key order is kept).
function canonRoot(over: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    v: 2,
    iss: issuer.did,
    aud: hostSigner.did,
    sub: issuer.did,
    sid: "s1",
    host: "cursor",
    kid: "k1",
    cmd: "/realm/tool",
    caps: ["fs.list", "fs.read"],
    pol: [
      ["==", ".sid", "s1"],
      ["==", ".host", "cursor"],
    ],
    nonce: b64(NONCE),
    iat: NOW,
    nbf: NOW,
    exp: NOW + 3600,
    ...over,
  };
}

// The canonical child payload over ROOT, with the given members replaced.
function canonChild(over: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    v: 2,
    iss: hostSigner.did,
    aud: subSigner.did,
    sub: issuer.did,
    sid: "s1",
    host: "cursor",
    kid: "k1",
    cmd: "/realm/tool",
    caps: ["fs.read"],
    pol: [
      ["==", ".sid", "s1"],
      ["==", ".host", "cursor"],
    ],
    nonce: b64(Buffer.alloc(16, 4)),
    iat: NOW + 10,
    nbf: NOW + 10,
    exp: NOW + 1800,
    prf: [ROOT],
    ...over,
  };
}

function flipSignatureByte(token: string): string {
  const { payload, signature } = partsOf(token);
  const bytes = Buffer.from(signature, "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  return `${UCAN_TOKEN_PREFIX}.${payload}.${bytes.toString("base64url")}`;
}

interface Context {
  readonly sid?: string;
  readonly capability?: TokenCapability | null;
  readonly now?: number;
  readonly lookup?: IssuerKeyLookup;
}

function verify(text: unknown, context: Context = {}): UcanVerifyResult {
  const capability = context.capability === undefined ? "fs.read" : context.capability;
  return verifyUcanToken(text, context.lookup ?? lookup, context.sid ?? "s1", capability, context.now ?? NOW + 10);
}

function refusalOf(result: UcanVerifyResult): RefusalClass | "accepted" {
  return result.ok ? "accepted" : result.refusal;
}

function assertSchemaInvalid(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
}
function accepted(result: UcanVerifyResult): Extract<UcanVerifyResult, { readonly ok: true }> {
  if (!result.ok) {
    assert.fail(`expected acceptance, got ${result.refusal}`);
  }
  return result;
}


void test("did:key and Solana address are the same key in both canonical forms", () => {
  const publicKey = hostSigner.publicKey;
  const did = didKeyOf(publicKey);
  const address = solanaAddressOf(publicKey);
  assert.equal(did, hostSigner.did);
  assert.ok(did.startsWith("did:key:z6Mk"));
  assert.deepEqual(publicKeyOfDidKey(did), new Uint8Array(publicKey));
  assert.deepEqual(publicKeyOfSolanaAddress(address), new Uint8Array(publicKey));
  assert.equal(isDidKey(did), true);
  // The all-zero key is the known base58 vector of thirty-two "1" characters.
  const zero = new Uint8Array(32);
  assert.equal(solanaAddressOf(zero), "1".repeat(32));
  assert.deepEqual(base58Decode("1".repeat(32)), zero);
  assert.equal(base58Encode(base58Decode(address) as Uint8Array), address);
});

void test("base58 and DID decoding refuse non-canonical or wrong-shape text", () => {
  assert.equal(base58Decode(""), null);
  assert.equal(base58Decode(42), null);
  assert.equal(base58Decode(null), null);
  for (const bad of ["0", "O", "I", "l", "ab c", "ab=c"]) {
    assert.equal(base58Decode(bad), null);
  }
  const address = solanaAddressOf(hostSigner.publicKey);
  // An extra leading "1" is a 33-byte key under another spelling.
  assert.equal(publicKeyOfSolanaAddress(`1${address}`), null);
  assert.equal(publicKeyOfSolanaAddress(base58Encode(new Uint8Array(31))), null);
  assert.equal(publicKeyOfSolanaAddress(hostSigner.did), null);
  // A did:key with a non-Ed25519 multicodec prefix, a missing z, or a truncated body is not a key here.
  const wrongCodec = new Uint8Array([0xec, 0x01, ...hostSigner.publicKey]);
  assert.equal(publicKeyOfDidKey(`did:key:z${base58Encode(wrongCodec)}`), null);
  assert.equal(publicKeyOfDidKey(hostSigner.did.replace("did:key:z", "did:key:")), null);
  assert.equal(publicKeyOfDidKey(hostSigner.did.slice(0, -1)), null);
  assert.equal(publicKeyOfDidKey(address), null);
  assert.equal(isDidKey("did:web:example"), false);
  assertSchemaInvalid(() => didKeyOf(new Uint8Array(31)));
  assertSchemaInvalid(() => solanaAddressOf(new Uint8Array(33)));
  assertSchemaInvalid(() => signerFromSeed(new Uint8Array(31)));
});

void test("Ed25519 verification accepts its signer and refuses everything else without throwing", () => {
  const message = Buffer.from("hello", "utf8");
  const signature = hostSigner.sign(message);
  assert.equal(signature.length, 64);
  assert.equal(verifyEd25519Signature(hostSigner.publicKey, message, signature), true);
  assert.equal(verifyEd25519Signature(hostSigner.publicKey, Buffer.from("hellp"), signature), false);
  assert.equal(verifyEd25519Signature(subSigner.publicKey, message, signature), false);
  assert.equal(verifyEd25519Signature(new Uint8Array(31), message, signature), false);
  assert.equal(verifyEd25519Signature(hostSigner.publicKey, message, new Uint8Array(63)), false);
});

void test("the issuer DID derives from the keyring key alone", () => {
  assert.equal(issuerPublicKeyFromKeyringKey(KEY).length, 32);
  assert.equal(didKeyOf(issuerPublicKeyFromKeyringKey(KEY)), issuer.did);
  assert.notEqual(issuerSignerFromKeyringKey(OTHER_KEY).did, issuer.did);
  assertSchemaInvalid(() => issuerSignerFromKeyringKey(new Uint8Array(16)));
});

void test("a minted root is canonical in exact payload order and verifies", () => {
  const text = payloadTextOf(ROOT);
  assert.equal(text, JSON.stringify(canonRoot()));
  assert.deepEqual(Object.keys(JSON.parse(text) as Record<string, unknown>), [
    "v", "iss", "aud", "sub", "sid", "host", "kid", "cmd", "caps", "pol", "nonce", "iat", "nbf", "exp",
  ]);
  const result = accepted(verify(ROOT));
  assert.deepEqual(result.claims.caps, ["fs.list", "fs.read"]);
  assert.deepEqual(new Uint8Array(result.claims.nonce), new Uint8Array(NONCE));
  assert.equal(result.claims.iss, issuer.did);
  assert.equal(result.claims.sub, issuer.did);
  assert.equal(result.claims.aud, hostSigner.did);
  assert.equal(result.claims.cmd, "/realm/tool");
  assert.deepEqual(result.principal, { host: "cursor", kid: "k1", did: hostSigner.did });
  assert.equal(ucanTokenExpiry(ROOT), NOW + 3600);
  assert.equal(ucanTokenExpiry("not a token"), null);
  assert.equal(ucanTokenExpiry(42), null);
  // No token or payload text rides in a successful result beyond the claims themselves.
  assert.ok(!JSON.stringify(result).includes(partsOf(ROOT).payload));
});

void test("format refusals: shape, encoding and the character cap", () => {
  const { payload, signature } = partsOf(ROOT);
  const cases: unknown[] = [
    42,
    null,
    "",
    `${UCAN_TOKEN_PREFIX}.${payload}`,
    `rcap1.${payload}.${signature}`,
    `${UCAN_TOKEN_PREFIX}.${payload}!.${signature}`,
    `${UCAN_TOKEN_PREFIX}.${payload}.${signature.slice(0, -2)}`,
    `${UCAN_TOKEN_PREFIX}.${payload}.${signature}.extra`,
    ROOT + "x".repeat(8192),
    // Validly shaped but the payload is not JSON at all.
    `${UCAN_TOKEN_PREFIX}.${Buffer.from("not json").toString("base64url")}.${b64(new Uint8Array(64))}`,
  ];
  for (const text of cases) {
    const result = verify(text);
    assert.equal(refusalOf(result), "format");
    assert.ok(!result.ok && result.principal === undefined);
  }
});

void test("unknown kid, bad signature and wrong issuer key refusals carry no principal", () => {
  const unknownKid = mintRootToken(KEY, { ...ROOT_CLAIMS, kid: "k2" });
  assert.equal(refusalOf(verify(unknownKid)), "unknown-kid");
  assert.equal(refusalOf(verify(ROOT, { lookup: () => new Uint8Array(31) })), "unknown-kid");
  assert.equal(
    refusalOf(verify(ROOT, { lookup: () => { throw new Error("boom"); } })),
    "unknown-kid",
  );
  const flipped = verify(flipSignatureByte(ROOT));
  assert.equal(refusalOf(flipped), "bad-mac");
  assert.ok(!flipped.ok && flipped.principal === undefined);
  // Payload swapped under the original signature.
  const { signature } = partsOf(ROOT);
  const swapped = `${UCAN_TOKEN_PREFIX}.${Buffer.from(payloadTextOf(ROOT).replace('"s1"', '"s2"'), "utf8").toString("base64url")}.${signature}`;
  assert.equal(refusalOf(verify(swapped)), "bad-mac");
  // A root minted under a different keyring key: its issuer DID is not the one kid k1 derives.
  const foreign = mintRootToken(OTHER_KEY, ROOT_CLAIMS);
  assert.equal(refusalOf(verify(foreign)), "bad-mac");
  // An iss that is not the derived issuer DID, even signed by the derived issuer.
  assert.equal(refusalOf(verify(forge(issuer, canonRoot({ iss: hostSigner.did })))), "bad-mac");
});

void test("signature-valid non-canonical payloads are bad-payload, never accepted", () => {
  const canonical = payloadTextOf(ROOT);
  const spaced = canonical.replace('{"v":2,', '{ "v": 2,');
  const duplicated = `${canonical.slice(0, -1)},"v":2}`;
  const exponent = canonical.replace(`"iat":${String(NOW)}`, '"iat":1.7e9');
  const reorderedObject: Record<string, unknown> = {};
  for (const key of Object.keys(canonRoot()).reverse()) {
    reorderedObject[key] = canonRoot()[key];
  }
  for (const text of [spaced, duplicated, exponent]) {
    const result = verify(forgeRaw(issuer, text));
    assert.equal(refusalOf(result), "bad-payload");
    assert.ok(!result.ok && result.principal === undefined);
  }
  assert.equal(refusalOf(verify(forge(issuer, reorderedObject))), "bad-payload");
});

void test("schema refusals on a signature-valid root are bad-payload with no principal", () => {
  const cases: Record<string, unknown>[] = [
    canonRoot({ cmd: "/realm/other" }),
    canonRoot({ pol: [["==", ".sid", "s1"], ["==", ".host", "claude"]] }),
    canonRoot({ pol: [["==", ".sid", "s1"]] }),
    canonRoot({ sub: hostSigner.did }),
    canonRoot({ aud: "not-a-did" }),
    canonRoot({ sub: solanaAddressOf(hostSigner.publicKey) }),
    canonRoot({ caps: ["fs.read", "fs.list"] }),
    canonRoot({ caps: ["fs.read", "fs.read"] }),
    canonRoot({ caps: ["net.egress"] }),
    canonRoot({ caps: "fs.read" }),
    canonRoot({ host: "nope", pol: [["==", ".sid", "s1"], ["==", ".host", "nope"]] }),
    canonRoot({ sid: "bad sid!" }),
    canonRoot({ nonce: b64(new Uint8Array(8)) }),
    canonRoot({ nonce: `${b64(NONCE)}=` }),
    canonRoot({ iat: NOW + 0.5 }),
    canonRoot({ exp: "soon" }),
  ];
  for (const payloadObject of cases) {
    const result = verify(forge(issuer, payloadObject));
    assert.equal(refusalOf(result), "bad-payload", JSON.stringify(payloadObject.caps ?? payloadObject.cmd ?? ""));
    assert.ok(!result.ok && result.principal === undefined);
  }
  // A kid outside the pattern reaches the schema stage only under an any-kid lookup.
  const badKid = forge(issuer, canonRoot({ kid: "K1" }));
  assert.equal(refusalOf(verify(badKid, { lookup: () => KEY })), "bad-payload");
  // An extra key anywhere breaks the exact field order.
  assert.equal(refusalOf(verify(forge(issuer, { ...canonRoot(), extra: 1 }))), "bad-payload");
});

void test("version, time, session and capability stages run in order after authentication", () => {
  for (const v of [1, 3]) {
    const result = verify(forge(issuer, canonRoot({ v })));
    assert.equal(refusalOf(result), "bad-version");
    assert.ok(!result.ok && result.principal === undefined);
  }
  const expired = verify(ROOT, { now: NOW + 3600 });
  assert.equal(refusalOf(expired), "time-window");
  assert.ok(!expired.ok && expired.principal?.did === hostSigner.did);
  assert.equal(refusalOf(verify(forge(issuer, canonRoot({ iat: NOW + 3600, nbf: NOW + 3600, exp: NOW + 7200 })))), "time-window");
  assert.equal(refusalOf(verify(forge(issuer, canonRoot({ nbf: NOW + 3600 })))), "time-window");
  assert.equal(refusalOf(verify(forge(issuer, canonRoot({ exp: NOW + 86401 })))), "time-window");
  assert.equal(refusalOf(verify(forge(issuer, canonRoot({ nbf: NOW + 3600, exp: NOW + 3600 })))), "time-window");
  const wrongSession = verify(ROOT, { sid: "s2" });
  assert.equal(refusalOf(wrongSession), "wrong-session");
  assert.ok(!wrongSession.ok && wrongSession.principal?.host === "cursor");
  const noCapability = verify(ROOT, { capability: "fs.write" });
  assert.equal(refusalOf(noCapability), "capability-not-granted");
  assert.ok(!noCapability.ok && noCapability.principal?.kid === "k1");
  assert.ok(verify(ROOT, { capability: null }).ok);
});

void test("minting refuses malformed claim sets", () => {
  assertSchemaInvalid(() => mintRootToken(new Uint8Array(31), ROOT_CLAIMS));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, nonce: new Uint8Array(15) }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, nonce: new Uint8Array(17) }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, aud: "did:web:example" }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, aud: solanaAddressOf(hostSigner.publicKey) }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, host: "nope" as HostId }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, caps: ["fs.read", "fs.read"] }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, caps: ["net.egress" as TokenCapability] }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, kid: "K1" }));
  assertSchemaInvalid(() => mintRootToken(KEY, { ...ROOT_CLAIMS, sid: "bad sid" }));
});

void test("a delegated token verifies and its principal is the final aud under the root host and kid", () => {
  const result = accepted(verify(CHILD));
  assert.equal(result.claims.aud, subSigner.did);
  assert.equal(result.claims.iss, hostSigner.did);
  assert.equal(result.claims.sub, issuer.did);
  assert.deepEqual(result.claims.caps, ["fs.read"]);
  assert.deepEqual(result.principal, { host: "cursor", kid: "k1", did: subSigner.did });
  // The needed capability is read from the final caps only: fs.list was dropped by the delegation.
  assert.equal(refusalOf(verify(CHILD, { capability: "fs.list" })), "capability-not-granted");
  // The parent token text never rides in the result.
  assert.ok(!JSON.stringify(result).includes(ROOT));
  assert.equal(ucanTokenExpiry(CHILD), NOW + 1800);
});

void test("delegation refuses any widening at mint time", () => {
  assertSchemaInvalid(() => delegateToken(ROOT, otherSigner, CHILD_CLAIMS));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, caps: ["fs.read", "fs.write"] }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, exp: NOW + 3601 }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, sid: "s2" }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, host: "claude" }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, kid: "k9" }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, iat: NOW - 120 }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, nbf: NOW - 120 }));
  assertSchemaInvalid(() => delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, nonce: new Uint8Array(8) }));
  assertSchemaInvalid(() => delegateToken(flipSignatureByte(ROOT), hostSigner, CHILD_CLAIMS));
  assertSchemaInvalid(() => delegateToken("not a token", hostSigner, CHILD_CLAIMS));
  // A signer whose DID does not match its public key cannot delegate either.
  assertSchemaInvalid(() =>
    delegateToken(ROOT, { did: subSigner.did, publicKey: hostSigner.publicKey, sign: (message) => hostSigner.sign(message) }, CHILD_CLAIMS),
  );
});

void test("forged delegation widening is refused at verify with no principal", () => {
  const cases: Record<string, unknown>[] = [
    canonChild({ caps: ["fs.read", "fs.write"] }),
    canonChild({ exp: NOW + 3601 }),
    canonChild({ sid: "s2", pol: [["==", ".sid", "s2"], ["==", ".host", "cursor"]] }),
    canonChild({ host: "claude", pol: [["==", ".sid", "s1"], ["==", ".host", "claude"]] }),
    canonChild({ sub: hostSigner.did }),
    canonChild({ cmd: "/realm/other" }),
    canonChild({ pol: [["==", ".sid", "s1"], ["==", ".host", "claude"]] }),
    canonChild({ kid: "k9" }),
    canonChild({ iat: NOW - 120 }),
    canonChild({ nbf: NOW - 120 }),
  ];
  for (const payloadObject of cases) {
    const result = verify(forge(hostSigner, payloadObject));
    assert.equal(refusalOf(result), "bad-payload");
    assert.ok(!result.ok && result.principal === undefined);
  }
  // Child times within the skew of the parent's still verify.
  const withinSkew = forge(hostSigner, canonChild({ iat: NOW - 30, nbf: NOW - 30 }));
  assert.ok(verify(withinSkew).ok);
});

void test("wrong delegate signer and tampered links are refused", () => {
  // iss names one signer while another actually signed.
  assert.equal(refusalOf(verify(forge(otherSigner, canonChild()))), "bad-mac");
  // A self-consistent signer who is not the parent token's aud.
  const stranger = forge(otherSigner, canonChild({ iss: otherSigner.did }));
  assert.equal(refusalOf(verify(stranger)), "bad-payload");
  // Tampered child signature, and a tampered parent carried inside an otherwise good child.
  assert.equal(refusalOf(verify(flipSignatureByte(CHILD))), "bad-mac");
  const tamperedParent = forge(hostSigner, canonChild({ prf: [flipSignatureByte(ROOT)] }));
  assert.equal(refusalOf(verify(tamperedParent)), "bad-mac");
  // A child over a parent whose payload was rewritten and resigned by the wrong issuer key.
  const foreignParent = mintRootToken(OTHER_KEY, ROOT_CLAIMS);
  const childOfForeign = forge(hostSigner, canonChild({
    iss: hostSigner.did,
    sub: issuerSignerFromKeyringKey(OTHER_KEY).did,
    prf: [foreignParent],
  }));
  assert.equal(refusalOf(verify(childOfForeign)), "bad-mac");
});

void test("chain depth is capped at four tokens", () => {
  const thirdSigner = signerFromSeed(Buffer.alloc(32, 14));
  const fourthSigner = signerFromSeed(Buffer.alloc(32, 15));
  const level3 = delegateToken(CHILD, subSigner, {
    ...CHILD_CLAIMS,
    aud: thirdSigner.did,
    nonce: Buffer.alloc(16, 5),
    iat: NOW + 20,
    nbf: NOW + 20,
    exp: NOW + 900,
  });
  const level4 = delegateToken(level3, thirdSigner, {
    ...CHILD_CLAIMS,
    aud: fourthSigner.did,
    nonce: Buffer.alloc(16, 6),
    iat: NOW + 30,
    nbf: NOW + 30,
    exp: NOW + 600,
  });
  assert.equal(MAX_UCAN_CHAIN_DEPTH, 4);
  assert.ok(verify(level4).ok);
  assertSchemaInvalid(() =>
    delegateToken(level4, fourthSigner, { ...CHILD_CLAIMS, aud: hostSigner.did, iat: NOW + 40, nbf: NOW + 40, exp: NOW + 300 }),
  );
  const level5 = forge(fourthSigner, {
    v: 2,
    iss: fourthSigner.did,
    aud: hostSigner.did,
    sub: issuer.did,
    sid: "s1",
    host: "cursor",
    kid: "k1",
    cmd: "/realm/tool",
    caps: ["fs.read"],
    pol: [
      ["==", ".sid", "s1"],
      ["==", ".host", "cursor"],
    ],
    nonce: b64(Buffer.alloc(16, 7)),
    iat: NOW + 40,
    nbf: NOW + 40,
    exp: NOW + 300,
    prf: [level4],
  });
  assert.equal(refusalOf(verify(level5)), "format");
});

void test("no refusal or error text carries a key, a token or a payload", () => {
  const { payload, signature } = partsOf(CHILD);
  for (const result of [verify(flipSignatureByte(CHILD)), verify(CHILD, { sid: "s2" }), verify("junk")]) {
    const text = JSON.stringify(result);
    assert.ok(!text.includes(payload));
    assert.ok(!text.includes(signature));
    assert.ok(!text.includes(ROOT));
    assert.ok(!text.includes(KEY.toString("hex")));
  }
  try {
    delegateToken(ROOT, hostSigner, { ...CHILD_CLAIMS, caps: ["fs.write"] });
    assert.fail("delegation should have thrown");
  } catch (error) {
    assert.ok(error instanceof RealmError);
    assert.ok(!error.message.includes(ROOT));
    assert.ok(!error.message.includes(payloadTextOf(ROOT)));
  }
});
