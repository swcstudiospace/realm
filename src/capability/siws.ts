// Sign-In With Solana (SIWS) attach message: the one canonical text a host key signs to bind itself to one
// capability session. The layout is the SIWE/SIWS layout (domain line, address, statement, then the labelled
// fields in a fixed order, then the resources), with every line fixed by this module except the field values.
//
// buildSiwsMessage is the only way the text is formed; parseSiwsMessage accepts a text only when rebuilding it
// from the parsed fields reproduces it byte for byte, so a reordered, respelled or otherwise noncanonical
// message never parses. Times travel as whole seconds in the fields and as ISO 8601 UTC text in the message.
//
// Privacy rule: nothing here logs, and no result or error carries a signature or a message beyond what the
// caller itself supplied.

import { Buffer } from "node:buffer";
import { makeRealmError } from "../core/errors.js";
import { base58Decode, base58Encode, publicKeyOfSolanaAddress, verifyEd25519Signature } from "./did-key.js";

export const SIWS_DOMAIN = "realm.local";
export const SIWS_URI = "realm://capability-attach";
export const SIWS_STATEMENT = "Bind this Realm host to one capability session.";
export const SIWS_CLUSTER = "devnet";

const SIWS_VERSION = "1";
const NONCE_BYTES = 16;
const SIGNATURE_BYTES = 64;
const RESOURCE_PREFIX = "realm://session/";
// The audit module's safe session id pattern (SAFE_SESSION_ID in src/audit/log.ts), duplicated here on purpose,
// as in src/capability/token.ts.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// The correlation id pattern of src/observe/ids.ts, duplicated here on purpose.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]+$/;
// The last whole second a Date can name with a four-digit year (9999-12-31T23:59:59Z).
const MAX_TIME_SECONDS = 253402300799;

// The fields of one SIWS attach message. Times are whole seconds since the epoch.
export interface SiwsFields {
  readonly address: string;
  readonly nonce: string;
  readonly issuedAtSeconds: number;
  readonly expirationSeconds: number;
  readonly notBeforeSeconds: number;
  readonly requestId: string;
  readonly sessionId: string;
}

function isTimeSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_SECONDS;
}

function isoOf(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

// The canonical base58 text of a 16-byte nonce. Any other length is SCHEMA_INVALID.
export function nonceFromBytes(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.length !== NONCE_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return base58Encode(bytes);
}

// Forms the canonical message. A field set the parser would refuse (an address that is not a canonical Solana
// address, a nonce that is not the base58 text of 16 bytes, a non-integer or out-of-range time, a bad request
// or session id, an expiry before the issued-at or not-before time) is SCHEMA_INVALID, so a built message
// always parses back to its fields.
export function buildSiwsMessage(fields: SiwsFields): string {
  const nonceBytes = typeof fields.nonce === "string" ? base58Decode(fields.nonce) : null;
  if (
    publicKeyOfSolanaAddress(fields.address) === null ||
    nonceBytes === null ||
    nonceBytes.length !== NONCE_BYTES ||
    !isTimeSeconds(fields.issuedAtSeconds) ||
    !isTimeSeconds(fields.expirationSeconds) ||
    !isTimeSeconds(fields.notBeforeSeconds) ||
    fields.expirationSeconds < fields.issuedAtSeconds ||
    fields.expirationSeconds < fields.notBeforeSeconds ||
    typeof fields.requestId !== "string" ||
    !REQUEST_ID_PATTERN.test(fields.requestId) ||
    typeof fields.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(fields.sessionId)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return [
    `${SIWS_DOMAIN} wants you to sign in with your Solana account:`,
    fields.address,
    "",
    SIWS_STATEMENT,
    "",
    `URI: ${SIWS_URI}`,
    `Version: ${SIWS_VERSION}`,
    `Chain ID: ${SIWS_CLUSTER}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${isoOf(fields.issuedAtSeconds)}`,
    `Expiration Time: ${isoOf(fields.expirationSeconds)}`,
    `Not Before: ${isoOf(fields.notBeforeSeconds)}`,
    `Request ID: ${fields.requestId}`,
    "Resources:",
    `- ${RESOURCE_PREFIX}${fields.sessionId}`,
  ].join("\n");
}

function valueOf(line: string | undefined, prefix: string): string | null {
  return line !== undefined && line.startsWith(prefix) ? line.slice(prefix.length) : null;
}

function secondsOf(text: string | null): number | null {
  if (text === null) {
    return null;
  }
  const millis = Date.parse(text);
  return Number.isSafeInteger(millis) && millis % 1000 === 0 ? millis / 1000 : null;
}

// Parses a canonical message back to its fields, or null for anything else. The lines are read positionally,
// then the fields are rebuilt into a message and compared with the input byte for byte, which refuses every
// noncanonical spelling (field order, ISO text, base58 text, blank lines, a trailing newline) at once. Never throws.
export function parseSiwsMessage(text: unknown): SiwsFields | null {
  if (typeof text !== "string") {
    return null;
  }
  const lines = text.split("\n");
  if (lines.length !== 15 || lines[2] !== "" || lines[4] !== "" || lines[13] !== "Resources:") {
    return null;
  }
  const address = lines[1];
  const nonce = valueOf(lines[8], "Nonce: ");
  const issuedAtSeconds = secondsOf(valueOf(lines[9], "Issued At: "));
  const expirationSeconds = secondsOf(valueOf(lines[10], "Expiration Time: "));
  const notBeforeSeconds = secondsOf(valueOf(lines[11], "Not Before: "));
  const requestId = valueOf(lines[12], "Request ID: ");
  const sessionId = valueOf(lines[14], `- ${RESOURCE_PREFIX}`);
  if (
    address === undefined ||
    nonce === null ||
    issuedAtSeconds === null ||
    expirationSeconds === null ||
    notBeforeSeconds === null ||
    requestId === null ||
    sessionId === null
  ) {
    return null;
  }
  const fields: SiwsFields = { address, nonce, issuedAtSeconds, expirationSeconds, notBeforeSeconds, requestId, sessionId };
  try {
    return buildSiwsMessage(fields) === text ? fields : null;
  } catch {
    return null;
  }
}

// Strict base64url: the alphabet only, and the decoded bytes must re-encode to the same text (as in token.ts).
function decodeStrict(text: unknown): Buffer | null {
  if (typeof text !== "string" || !BASE64URL_ALPHABET.test(text)) {
    return null;
  }
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : null;
}

// True when signatureBase64url is the Ed25519 signature of the message's UTF-8 bytes under publicKey. A
// signature text that is not strict base64url of 64 bytes is false, never an error.
export function verifySiwsSignature(message: string, signatureBase64url: string, publicKey: Uint8Array): boolean {
  const signature = decodeStrict(signatureBase64url);
  if (typeof message !== "string" || signature === null || signature.length !== SIGNATURE_BYTES) {
    return false;
  }
  return verifyEd25519Signature(publicKey, Buffer.from(message, "utf8"), signature);
}
