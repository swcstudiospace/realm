// Devnet anchoring of one session's audit-log root (H1). The audit log is read by the caller; this module
// hashes its lines into a Merkle root, encodes an anchor record as a Solana Memo, and publishes that memo in
// a legacy transaction signed with an Ed25519 key. Only the record (session id, line count, root, time, and for
// version 2 the graph id) is ever published, never audit content. Node builtins only; no process.env (the CLI entry edge reads it).

import { Buffer } from "node:buffer";
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, timingSafeEqual, type Hash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { ErrorCode } from "../core/errors.js";

export class AnchorError extends Error {
  readonly code: ErrorCode;

  constructor(message: string, code: ErrorCode) {
    super(message);
    this.name = "AnchorError";
    this.code = code;
  }
}

export const ANCHOR_RECORD_VERSION = 1;
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MEMO_MAX_BYTES = 566;

const ROOT_HEX = /^[0-9a-f]{64}$/;
// The SAFE_ID shape a graph id must have (same shape as a session id): 1 to 128 safe characters.
const GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
// PKCS#8 DER prefix of an Ed25519 private key; the 32-byte seed follows.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BIG_ZERO = BigInt(0);
const BIG_BASE = BigInt(58);
const BIG_BYTE = BigInt(256);

interface AnchorRecordV1 {
  readonly version: typeof ANCHOR_RECORD_VERSION;
  readonly sessionId: string;
  readonly lineCount: number;
  // 64 lowercase hex characters.
  readonly rootSha256: string;
  // ISO-8601 UTC.
  readonly createdAt: string;
}

// Version 2 adds the host-supplied graph binding. The Merkle commitment covers the same first lineCount lines
// as version 1; graphId is not hashed.
interface AnchorRecordV2 {
  readonly version: 2;
  readonly sessionId: string;
  readonly lineCount: number;
  // 64 lowercase hex characters.
  readonly rootSha256: string;
  // ISO-8601 UTC.
  readonly createdAt: string;
  readonly graphId: string;
}

export type AnchorRecord = AnchorRecordV1 | AnchorRecordV2;

export interface Ed25519Signer {
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

export interface AnchorRpc {
  call(method: string, params: readonly unknown[]): Promise<unknown>;
}

// Incremental leaf hash, SHA-256(0x00 || line), with the prefix already fed in. The caller feeds the line bytes.
export function newLeafHash(): Hash {
  return createHash("sha256").update(LEAF_PREFIX);
}

// Parent hash, SHA-256(0x01 || left || right).
export function nodeHash(left: Uint8Array, right: Uint8Array): Buffer {
  return createHash("sha256").update(NODE_PREFIX).update(left).update(right).digest();
}

// Splits audit-log bytes on "\n", dropping one trailing empty segment. Each element is one line without its newline.
export function splitAuditLines(content: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === 0x0a) {
      lines.push(content.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < content.length) {
    lines.push(content.subarray(start));
  }
  return lines;
}

function parentLevel(level: readonly Uint8Array[]): Uint8Array[] {
  const next: Uint8Array[] = [];
  for (let i = 0; i < level.length; i += 2) {
    const left = level[i];
    const right = level[i + 1];
    if (left === undefined) {
      break;
    }
    // An unpaired node is promoted unchanged.
    next.push(right === undefined ? left : nodeHash(left, right));
  }
  return next;
}

// Folds leaf hashes into the Merkle root. Each leaf is already SHA-256(0x00 || line). Each level pairs from the left with
// parent = SHA-256(0x01 || left || right); an unpaired node is promoted unchanged, never duplicated. Empty input throws
// AnchorError with code SCHEMA_INVALID. merkleRoot is the entry point for audit lines.
export function merkleRootOfLeaves(leaves: readonly Uint8Array[]): Uint8Array {
  if (leaves.length === 0) {
    throw new AnchorError("cannot anchor an empty audit log", "SCHEMA_INVALID");
  }
  let level: readonly Uint8Array[] = leaves;
  while (level.length > 1) {
    level = parentLevel(level);
  }
  const root = level[0];
  if (root === undefined) {
    throw new AnchorError("merkle root computation produced no node", "SCHEMA_INVALID");
  }
  return root;
}

// Leaf = SHA-256(0x00 || line); parent = SHA-256(0x01 || left || right). Empty input is an error.
export function merkleRoot(lines: readonly Uint8Array[]): Uint8Array {
  return merkleRootOfLeaves(lines.map((line) => newLeafHash().update(line).digest()));
}

export function buildAnchorRecord(input: {
  readonly sessionId: string;
  readonly lines: readonly Uint8Array[];
  readonly createdAt: Date;
  readonly graphId?: string | undefined;
}): AnchorRecord {
  if (Number.isNaN(input.createdAt.getTime())) {
    throw new AnchorError("anchor time is not a valid date", "SCHEMA_INVALID");
  }
  if (input.graphId !== undefined && !GRAPH_ID.test(input.graphId)) {
    throw new AnchorError("anchor graph id is not a safe id", "SCHEMA_INVALID");
  }
  const base = {
    sessionId: input.sessionId,
    lineCount: input.lines.length,
    rootSha256: Buffer.from(merkleRoot(input.lines)).toString("hex"),
    createdAt: input.createdAt.toISOString(),
  };
  if (input.graphId !== undefined) {
    return { version: 2, ...base, graphId: input.graphId };
  }
  return { version: ANCHOR_RECORD_VERSION, ...base };
}

// Why an audit file does not match an anchor record. shorter-log: the file has fewer lines than the record covers.
// prefix-changed: the first lineCount lines hash to a different root.
export type AnchorMismatch = "shorter-log" | "prefix-changed";

export type AnchorVerdict =
  | { readonly ok: true; readonly lines: number }
  | { readonly ok: false; readonly lines: number; readonly reason: AnchorMismatch };

// Checks audit-log bytes against an anchor record. Only the first lineCount lines are hashed, so lines appended after
// the anchor do not change the verdict.
export function verifyAnchorRecord(content: Uint8Array, record: AnchorRecord): AnchorVerdict {
  const lines = splitAuditLines(content);
  if (lines.length < record.lineCount) {
    return { ok: false, lines: lines.length, reason: "shorter-log" };
  }
  const root = Buffer.from(merkleRoot(lines.slice(0, record.lineCount))).toString("hex");
  if (root !== record.rootSha256) {
    return { ok: false, lines: lines.length, reason: "prefix-changed" };
  }
  return { ok: true, lines: lines.length };
}

// Reads an anchor record from parsed JSON: the record itself, or a realm anchor output object whose `record` field
// holds it. Undefined unless every field has the shape of an AnchorRecord.
export function parseAnchorRecord(value: unknown): AnchorRecord | undefined {
  const outer = fieldsOf(value);
  if (outer === undefined) {
    return undefined;
  }
  const fields = fieldsOf(outer["record"] === undefined ? outer : outer["record"]);
  if (fields === undefined) {
    return undefined;
  }
  const { version, sessionId, lineCount, rootSha256, createdAt, graphId } = fields;
  if (
    (version !== ANCHOR_RECORD_VERSION && version !== 2) ||
    typeof sessionId !== "string" ||
    typeof lineCount !== "number" ||
    !Number.isSafeInteger(lineCount) ||
    lineCount < 1 ||
    typeof rootSha256 !== "string" ||
    !ROOT_HEX.test(rootSha256) ||
    typeof createdAt !== "string"
  ) {
    return undefined;
  }
  if (version === 2) {
    if (typeof graphId !== "string" || !GRAPH_ID.test(graphId)) {
      return undefined;
    }
    return { version: 2, sessionId, lineCount, rootSha256, createdAt, graphId };
  }
  return { version: ANCHOR_RECORD_VERSION, sessionId, lineCount, rootSha256, createdAt };
}

function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// Canonical single-line JSON with a fixed key order. Over MEMO_MAX_BYTES is an error.
export function encodeMemo(record: AnchorRecord): string {
  const memo = JSON.stringify({
    version: record.version,
    sessionId: record.sessionId,
    lineCount: record.lineCount,
    rootSha256: record.rootSha256,
    createdAt: record.createdAt,
    ...(record.version === 2 ? { graphId: record.graphId } : {}),
  });
  if (Buffer.byteLength(memo, "utf8") > MEMO_MAX_BYTES) {
    throw new AnchorError(`anchor memo exceeds ${String(MEMO_MAX_BYTES)} bytes`, "SCHEMA_INVALID");
  }
  return memo;
}

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) {
    zeros += 1;
  }
  let value = bytes.reduce((acc, byte) => acc * BIG_BYTE + BigInt(byte), BIG_ZERO);
  let digits = "";
  while (value > BIG_ZERO) {
    const remainder = Number(value % BIG_BASE);
    value /= BIG_BASE;
    digits = BASE58_ALPHABET.charAt(remainder) + digits;
  }
  return "1".repeat(zeros) + digits;
}

export function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text.charAt(zeros) === "1") {
    zeros += 1;
  }
  let value = BIG_ZERO;
  for (const char of text) {
    const index = BASE58_ALPHABET.indexOf(char);
    if (index < 0) {
      throw new AnchorError("base58 text contains an invalid character", "SCHEMA_INVALID");
    }
    value = value * BIG_BASE + BigInt(index);
  }
  let hex = value === BIG_ZERO ? "" : value.toString(16);
  if (hex.length % 2 === 1) {
    hex = `0${hex}`;
  }
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, "hex")]);
}

export function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new AnchorError("compact-u16 value is outside 0..65535", "SCHEMA_INVALID");
  }
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);
  return Uint8Array.from(out);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

// A path that may not exist yet: realpath when it exists, otherwise the absolute form.
function canonicalPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

// Loads a Solana CLI keypair file (64 integers: 32-byte seed then 32-byte public key). Refuses a file that is
// not a regular file, has any group or other permission bit, lies inside the state directory, or whose public
// half does not match the seed. Error messages never include key bytes.
export function loadAnchorKey(input: { readonly keyFile: string; readonly stateDir: string }): Ed25519Signer {
  if (!isAbsolute(input.keyFile)) {
    throw new AnchorError("anchor key file path must be absolute", "SCHEMA_INVALID");
  }
  if (!existsSync(input.keyFile)) {
    throw new AnchorError("anchor key file does not exist", "SCHEMA_INVALID");
  }
  const stat = lstatSync(input.keyFile);
  if (!stat.isFile()) {
    throw new AnchorError("anchor key file must be a regular file (not a link, directory or device)", "PATH_ESCAPE");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new AnchorError("anchor key file must not be readable by group or others (use mode 0600)", "POLICY_DENIED");
  }
  const realKey = realpathSync(input.keyFile);
  const stateRoot = canonicalPath(input.stateDir);
  const statePrefix = stateRoot.endsWith(sep) ? stateRoot : `${stateRoot}${sep}`;
  if (realKey === stateRoot || realKey.startsWith(statePrefix)) {
    throw new AnchorError("anchor key file must not be inside the state directory", "POLICY_DENIED");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(realKey, "utf8"));
  } catch {
    throw new AnchorError("anchor key file is not a valid keypair JSON document", "SCHEMA_INVALID");
  }
  if (!Array.isArray(parsed) || parsed.length !== 64 || !parsed.every(isByte)) {
    throw new AnchorError("anchor key file must hold 64 byte values (seed then public key)", "SCHEMA_INVALID");
  }
  const bytes = Uint8Array.from(parsed);
  const seed = bytes.subarray(0, 32);
  const storedPublic = bytes.subarray(32);

  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  // The SPKI DER of an Ed25519 key ends with its 32-byte public key.
  const derivedPublic = Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" })).subarray(-32);
  if (!timingSafeEqual(derivedPublic, storedPublic)) {
    throw new AnchorError("anchor key file public half does not match its seed", "SCHEMA_INVALID");
  }
  return {
    publicKey: derivedPublic,
    sign: (message) => cryptoSign(null, message, privateKey),
  };
}

// Legacy message: header [1,0,1]; keys [payer, memo program]; one instruction, program index 1, accounts [0],
// data = memo UTF-8. Wire = compact-u16(1) || 64-byte signature || message.
export function buildMemoTransaction(input: {
  readonly payer: Uint8Array;
  readonly recentBlockhash: Uint8Array;
  readonly memo: string;
  readonly signer: Ed25519Signer;
}): Uint8Array {
  if (input.payer.length !== 32) {
    throw new AnchorError("payer public key must be 32 bytes", "SCHEMA_INVALID");
  }
  if (!Buffer.from(input.payer).equals(input.signer.publicKey)) {
    throw new AnchorError("payer must be the signing key's public key", "SCHEMA_INVALID");
  }
  if (input.recentBlockhash.length !== 32) {
    throw new AnchorError("recent blockhash must be 32 bytes", "SCHEMA_INVALID");
  }
  const memoBytes = Buffer.from(input.memo, "utf8");
  if (memoBytes.length > MEMO_MAX_BYTES) {
    throw new AnchorError(`memo exceeds ${String(MEMO_MAX_BYTES)} bytes`, "SCHEMA_INVALID");
  }
  const memoProgram = base58Decode(MEMO_PROGRAM_ID);
  const message = Buffer.concat([
    Buffer.from([1, 0, 1]),
    encodeCompactU16(2),
    input.payer,
    memoProgram,
    input.recentBlockhash,
    encodeCompactU16(1),
    Buffer.from([1]),
    encodeCompactU16(1),
    Buffer.from([0]),
    encodeCompactU16(memoBytes.length),
    memoBytes,
  ]);
  const signature = input.signer.sign(message);
  if (signature.length !== 64) {
    throw new AnchorError("signer must return a 64-byte Ed25519 signature", "SCHEMA_INVALID");
  }
  return Buffer.concat([encodeCompactU16(1), signature, message]);
}

// JSON-RPC 2.0 over HTTP POST. Transport failures and RPC errors become AnchorError.
export function createJsonRpc(input: {
  readonly url: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): AnchorRpc {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return {
    async call(method, params) {
      let response: Response;
      try {
        response = await fetchImpl(input.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new AnchorError(`RPC ${method} request failed or timed out`, "SCHEMA_INVALID");
      }
      if (!response.ok) {
        throw new AnchorError(`RPC ${method} failed with HTTP ${String(response.status)}`, "SCHEMA_INVALID");
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new AnchorError(`RPC ${method} returned a body that is not JSON`, "SCHEMA_INVALID");
      }
      if (!isRecord(body)) {
        throw new AnchorError(`RPC ${method} returned a non-object reply`, "SCHEMA_INVALID");
      }
      if (body["error"] !== undefined) {
        const error = body["error"];
        const message = isRecord(error) && typeof error["message"] === "string" ? error["message"] : "unknown error";
        throw new AnchorError(`RPC ${method} error: ${message}`, "SCHEMA_INVALID");
      }
      if (!("result" in body)) {
        throw new AnchorError(`RPC ${method} reply has no result`, "SCHEMA_INVALID");
      }
      return body["result"];
    },
  };
}

function blockhashOf(value: unknown): string {
  if (isRecord(value) && isRecord(value["value"]) && typeof value["value"]["blockhash"] === "string") {
    return value["value"]["blockhash"];
  }
  throw new AnchorError("getLatestBlockhash reply carries no blockhash", "SCHEMA_INVALID");
}

// Checks the cluster genesis hash before any send; a mismatch throws and sends nothing.
export async function publishAnchor(input: {
  readonly rpc: AnchorRpc;
  readonly signer: Ed25519Signer;
  readonly record: AnchorRecord;
  readonly expectedGenesisHash: string;
}): Promise<{ signature: string; memo: string }> {
  const genesis = await input.rpc.call("getGenesisHash", []);
  if (genesis !== input.expectedGenesisHash) {
    throw new AnchorError("refusing to publish: the endpoint's genesis hash is not the expected cluster; nothing was sent", "POLICY_DENIED");
  }
  const latest = await input.rpc.call("getLatestBlockhash", [{ commitment: "finalized" }]);
  const memo = encodeMemo(input.record);
  const transaction = buildMemoTransaction({
    payer: input.signer.publicKey,
    recentBlockhash: base58Decode(blockhashOf(latest)),
    memo,
    signer: input.signer,
  });
  const sent = await input.rpc.call("sendTransaction", [
    Buffer.from(transaction).toString("base64"),
    { encoding: "base64", preflightCommitment: "confirmed" },
  ]);
  if (typeof sent !== "string") {
    throw new AnchorError("sendTransaction did not return a signature", "SCHEMA_INVALID");
  }
  return { signature: sent, memo };
}
