import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { base58Decode, solanaAddressOf, verifyEd25519Signature } from "../../src/capability/did-key.js";
import {
  SIWS_CLUSTER,
  SIWS_DOMAIN,
  SIWS_STATEMENT,
  SIWS_URI,
  buildSiwsMessage,
  nonceFromBytes,
  parseSiwsMessage,
  verifySiwsSignature,
  type SiwsFields,
} from "../../src/capability/siws.js";
import { signerFromSeed } from "../../src/capability/token-v2.js";
import { RealmError } from "../../src/core/errors.js";

// The canonical SIWS attach message: exact build, exact-reconstruction parse, and signature checks. The signer
// is a fixed-seed Ed25519 key, so the address and signatures are deterministic where a row needs them.

const NOW = 1_700_000_000;
const SEED = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1));
const OTHER_SEED = Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index));
const SIGNER = signerFromSeed(SEED);
const NONCE_BYTES = Buffer.from(Array.from({ length: 16 }, (_, index) => index * 7 + 3));

const FIELDS: SiwsFields = {
  address: solanaAddressOf(SIGNER.publicKey),
  nonce: nonceFromBytes(NONCE_BYTES),
  issuedAtSeconds: NOW,
  expirationSeconds: NOW + 300,
  notBeforeSeconds: NOW,
  requestId: "req-0001",
  sessionId: "s1",
};

function isSchemaInvalid(error: unknown): boolean {
  return error instanceof RealmError && error.code === "SCHEMA_INVALID" && !("causeCode" in error);
}

function signatureText(message: string): string {
  return Buffer.from(SIGNER.sign(Buffer.from(message, "utf8"))).toString("base64url");
}

void test("the constants name the realm attach binding on devnet", () => {
  assert.equal(SIWS_DOMAIN, "realm.local");
  assert.equal(SIWS_URI, "realm://capability-attach");
  assert.equal(SIWS_STATEMENT, "Bind this Realm host to one capability session.");
  assert.equal(SIWS_CLUSTER, "devnet");
});

void test("build forms the exact canonical message and parse returns its fields", () => {
  const message = buildSiwsMessage(FIELDS);
  assert.equal(
    message,
    [
      "realm.local wants you to sign in with your Solana account:",
      FIELDS.address,
      "",
      "Bind this Realm host to one capability session.",
      "",
      "URI: realm://capability-attach",
      "Version: 1",
      "Chain ID: devnet",
      `Nonce: ${FIELDS.nonce}`,
      "Issued At: 2023-11-14T22:13:20.000Z",
      "Expiration Time: 2023-11-14T22:18:20.000Z",
      "Not Before: 2023-11-14T22:13:20.000Z",
      "Request ID: req-0001",
      "Resources:",
      "- realm://session/s1",
    ].join("\n"),
  );
  assert.deepEqual(parseSiwsMessage(message), FIELDS);
});

void test("nonceFromBytes is the base58 text of exactly its 16 bytes", () => {
  assert.deepEqual(Buffer.from(base58Decode(nonceFromBytes(NONCE_BYTES)) ?? []), NONCE_BYTES);
  assert.throws(() => nonceFromBytes(Buffer.alloc(15)), isSchemaInvalid);
  assert.throws(() => nonceFromBytes(Buffer.alloc(17)), isSchemaInvalid);
});

void test("a signature over the built message verifies under the signer's key", () => {
  const message = buildSiwsMessage(FIELDS);
  const signature = signatureText(message);
  assert.equal(verifySiwsSignature(message, signature, SIGNER.publicKey), true);
  // The same check through the did-key verifier the wallet side would use.
  assert.equal(
    verifyEd25519Signature(SIGNER.publicKey, Buffer.from(message, "utf8"), Buffer.from(signature, "base64url")),
    true,
  );
});

void test("an altered field keeps parsing but its original signature no longer verifies", () => {
  const message = buildSiwsMessage(FIELDS);
  const signature = signatureText(message);
  const later = buildSiwsMessage({ ...FIELDS, expirationSeconds: FIELDS.expirationSeconds + 60 });
  assert.notEqual(later, message);
  assert.deepEqual(parseSiwsMessage(later), { ...FIELDS, expirationSeconds: FIELDS.expirationSeconds + 60 });
  assert.equal(verifySiwsSignature(later, signature, SIGNER.publicKey), false);

  const otherSession = buildSiwsMessage({ ...FIELDS, sessionId: "s2" });
  assert.equal(verifySiwsSignature(otherSession, signature, SIGNER.publicKey), false);
});

void test("an altered signature, a padded signature and a wrong key all fail verification", () => {
  const message = buildSiwsMessage(FIELDS);
  const signature = signatureText(message);
  const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
  assert.equal(verifySiwsSignature(message, flipped, SIGNER.publicKey), false);
  assert.equal(verifySiwsSignature(message, `${signature}=`, SIGNER.publicKey), false);
  assert.equal(verifySiwsSignature(message, "not a signature", SIGNER.publicKey), false);
  assert.equal(verifySiwsSignature(message, signature, signerFromSeed(OTHER_SEED).publicKey), false);
});

void test("an altered address line is refused by parse when malformed and by signature when another key's", () => {
  const message = buildSiwsMessage(FIELDS);
  const signature = signatureText(message);
  const lines = message.split("\n");

  const malformed = [...lines];
  malformed[1] = "0OIl-not-base58";
  assert.equal(parseSiwsMessage(malformed.join("\n")), null);

  const other = signerFromSeed(OTHER_SEED);
  const swapped = buildSiwsMessage({ ...FIELDS, address: solanaAddressOf(other.publicKey) });
  assert.equal(verifySiwsSignature(swapped, signature, SIGNER.publicKey), false);
  assert.equal(verifySiwsSignature(swapped, signature, other.publicKey), false);
});

void test("noncanonical messages never parse: field order, spelling, times, blanks and trailing newline", () => {
  const message = buildSiwsMessage(FIELDS);
  const lines = message.split("\n");

  const swapped = [...lines];
  [swapped[8], swapped[9]] = [swapped[9] as string, swapped[8] as string];
  assert.equal(parseSiwsMessage(swapped.join("\n")), null);

  assert.equal(parseSiwsMessage(message.replace("Nonce:", "nonce:")), null);
  assert.equal(parseSiwsMessage(message.replace("2023-11-14T22:13:20.000Z", "2023-11-14T22:13:20Z")), null);
  assert.equal(parseSiwsMessage(message.replace("Chain ID: devnet", "Chain ID: mainnet")), null);
  assert.equal(parseSiwsMessage(message.replace("\n\n", "\n")), null);
  assert.equal(parseSiwsMessage(`${message}\n`), null);
  assert.equal(parseSiwsMessage(message.replace("\n", "\r\n")), null);
  assert.equal(parseSiwsMessage(message.replace("- realm://session/s1", "- realm://session/s1/extra")), null);
  assert.equal(parseSiwsMessage(""), null);
  assert.equal(parseSiwsMessage(undefined), null);
  assert.equal(parseSiwsMessage(42), null);
  assert.equal(parseSiwsMessage({ message }), null);
});

void test("build refuses field sets the parser would refuse, with SCHEMA_INVALID", () => {
  assert.throws(() => buildSiwsMessage({ ...FIELDS, address: "not-an-address" }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, nonce: nonceFromBytes(NONCE_BYTES).slice(1) }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, issuedAtSeconds: NOW + 0.5 }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, expirationSeconds: NOW - 1 }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, requestId: "req 0001\nNonce: x" }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, sessionId: "s/1" }), isSchemaInvalid);
  assert.throws(() => buildSiwsMessage({ ...FIELDS, sessionId: "" }), isSchemaInvalid);
});
