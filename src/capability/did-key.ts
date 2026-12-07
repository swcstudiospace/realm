// DID keys and Solana addresses for rcap2 (CAPT v2): Ed25519 public keys in their two canonical text forms.
//
// A Solana address is base58btc of the raw 32-byte Ed25519 public key. A did:key is "did:key:z" followed by
// base58btc of the multicodec prefix 0xed01 and the same 32-byte key. Decoding is canonical: the decoded bytes
// must re-encode to the same text, so a non-canonical spelling of the same bytes is refused.
//
// Privacy rule: nothing here logs, and no error carries key bytes. Only public keys enter this module; private
// signing lives in token-v2.ts and never crosses back.

import { Buffer } from "node:buffer";
import { createPublicKey, verify } from "node:crypto";
import { makeRealmError } from "../core/errors.js";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX: ReadonlyMap<string, bigint> = new Map(
  Array.from({ length: BASE58_ALPHABET.length }, (_, index) => [BASE58_ALPHABET.charAt(index), BigInt(index)] as const),
);

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const MULTICODEC_ED25519_PREFIX = Object.freeze([0xed, 0x01]);
const DID_KEY_PREFIX = "did:key:z";
// SubjectPublicKeyInfo header for an Ed25519 key (RFC 8410): the fixed 12 DER bytes before the raw key.
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function assertPublicKey(publicKey: Uint8Array): void {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// base58btc encode. Leading zero bytes become leading "1" characters; empty input is the empty string.
export function base58Encode(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) {
    zeroes++;
  }
  let value = 0n;
  for (const byte of bytes) {
    value = value * 256n + BigInt(byte);
  }
  let text = "";
  while (value > 0n) {
    text = BASE58_ALPHABET.charAt(Number(value % 58n)) + text;
    value /= 58n;
  }
  return "1".repeat(zeroes) + text;
}

// base58btc decode, or null for anything that is not the canonical spelling of its bytes: a non-string, the
// empty string, a character outside the alphabet, or text whose decoded bytes re-encode differently.
export function base58Decode(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === "1") {
    zeroes++;
  }
  let number = 0n;
  for (const char of value) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) {
      return null;
    }
    number = number * 58n + digit;
  }
  const tail: number[] = [];
  while (number > 0n) {
    tail.unshift(Number(number % 256n));
    number /= 256n;
  }
  const bytes = new Uint8Array(zeroes + tail.length);
  bytes.set(tail, zeroes);
  return base58Encode(bytes) === value ? bytes : null;
}

// The Solana address of a 32-byte Ed25519 public key.
export function solanaAddressOf(publicKey: Uint8Array): string {
  assertPublicKey(publicKey);
  return base58Encode(publicKey);
}

// The 32-byte public key a canonical Solana address names, or null.
export function publicKeyOfSolanaAddress(value: unknown): Uint8Array | null {
  const bytes = base58Decode(value);
  return bytes !== null && bytes.length === ED25519_PUBLIC_KEY_BYTES ? bytes : null;
}

// The did:key of a 32-byte Ed25519 public key.
export function didKeyOf(publicKey: Uint8Array): string {
  assertPublicKey(publicKey);
  const bytes = new Uint8Array(MULTICODEC_ED25519_PREFIX.length + publicKey.length);
  bytes.set(MULTICODEC_ED25519_PREFIX, 0);
  bytes.set(publicKey, MULTICODEC_ED25519_PREFIX.length);
  return DID_KEY_PREFIX + base58Encode(bytes);
}

// The 32-byte public key a canonical Ed25519 did:key names, or null.
export function publicKeyOfDidKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !value.startsWith(DID_KEY_PREFIX)) {
    return null;
  }
  const bytes = base58Decode(value.slice(DID_KEY_PREFIX.length));
  if (
    bytes === null ||
    bytes.length !== MULTICODEC_ED25519_PREFIX.length + ED25519_PUBLIC_KEY_BYTES ||
    bytes[0] !== MULTICODEC_ED25519_PREFIX[0] ||
    bytes[1] !== MULTICODEC_ED25519_PREFIX[1]
  ) {
    return null;
  }
  return bytes.slice(MULTICODEC_ED25519_PREFIX.length);
}

export function isDidKey(value: unknown): boolean {
  return publicKeyOfDidKey(value) !== null;
}

// Ed25519 verification over raw bytes. Never throws: a bad key, message or signature is simply false.
export function verifyEd25519Signature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (
      !(publicKey instanceof Uint8Array) ||
      publicKey.length !== ED25519_PUBLIC_KEY_BYTES ||
      !(message instanceof Uint8Array) ||
      !(signature instanceof Uint8Array) ||
      signature.length !== ED25519_SIGNATURE_BYTES
    ) {
      return false;
    }
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(message), key, Buffer.from(signature));
  } catch {
    return false;
  }
}
