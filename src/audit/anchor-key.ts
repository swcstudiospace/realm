// Daemon anchor keypair and anchor pseudonyms at rest (Phase 92, V14-WEB3):
// <stateDir>/anchor/keypair.json and <stateDir>/anchor/pseudonyms.json.
//
// The keypair is daemon-generated (Node crypto Ed25519, no dependency) and is
// the default signer for `realm anchor --publish` and for the checkpoint
// ledger's async anchor publisher. The operator-supplied Solana CLI key file
// (REALM_ANCHOR_KEY_FILE, src/audit/anchor.ts loadAnchorKey) stays the
// explicit override. The directory is mode 0700 and each file mode 0600,
// owned by the current user, neither a symlink — the capability keyring's
// discipline (src/capability/keyring.ts). Every guard failure and every
// malformed content is a catalogue-coded AnchorError with no key material in
// the message. Rotation is delete-and-regenerate: old anchors verify by
// record content, not by key. A corrupt or perm-wrong file is refused
// fail-closed and is never silently regenerated over, so a damaged key can
// never quietly change the pubkey an operator funded.
//
// Pseudonyms: anchor record v3 carries a random 16-hex pseudonym instead of
// the session id. The sessionId -> pseudonym mapping lives only here, mode
// 0600. A pseudonym is stable for its session until a rotation API exists;
// per-segment rotation is deliberately not done yet, because the mapping is
// the only link and rotating it per segment would need the same store plus a
// counter discipline that no consumer asks for today. Memo content alone
// (v3: pseudonym, lineCount, root, time) therefore does not link segments of
// one session beyond the shared pseudonym a verifier is meant to join on.
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { generateKeyPairSync, randomBytes as cryptoRandomBytes, sign as cryptoSign, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { syncDirectory, tempFileName } from "../fs/atomic-write.js";
import { AnchorError, base58Encode, type Ed25519Signer } from "./anchor.js";

const ANCHOR_DIR = "anchor";
const KEYPAIR_FILE = "keypair.json";
const PSEUDONYMS_FILE = "pseudonyms.json";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const MAX_FILE_BYTES = 64 * 1024;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PSEUDONYM_HEX = /^[0-9a-f]{16}$/;

// Test seams. Production passes none: the uid is the process user and the
// random source is the system CSPRNG.
export interface AnchorKeyOptions {
  readonly uid?: number;
  readonly randomBytes?: (size: number) => Buffer;
}

export interface AnchorKeyMaterial {
  // The signer's public key (32 raw bytes) and its base58 form, the string an
  // operator funds with a devnet airdrop. The private half never leaves the
  // sign closure and never appears in any returned or logged value.
  readonly signer: Ed25519Signer;
  readonly publicKey: string;
  readonly keyFile: string;
  // True only when this call created the file (load-or-generate of a keypair
  // that did not exist). An existing valid file is returned untouched.
  readonly generated: boolean;
}

function anchorDirOf(stateDir: string): string {
  return join(stateDir, ANCHOR_DIR);
}

export function anchorKeypairPathOf(stateDir: string): string {
  return join(anchorDirOf(stateDir), KEYPAIR_FILE);
}

export function anchorPseudonymsPathOf(stateDir: string): string {
  return join(anchorDirOf(stateDir), PSEUDONYMS_FILE);
}

// Whether a keypair file path exists (following links is harmless here: the
// guarded load refuses a symlink; this only chooses the default signer).
export function anchorKeypairExists(stateDir: string): boolean {
  return existsSync(anchorKeypairPathOf(stateDir));
}

function currentUid(options: AnchorKeyOptions): number | undefined {
  if (options.uid !== undefined) {
    return options.uid;
  }
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function randomOf(options: AnchorKeyOptions, size: number): Buffer {
  const source = options.randomBytes ?? ((n: number): Buffer => cryptoRandomBytes(n));
  const bytes = source(size);
  if (bytes.length !== size) {
    throw new AnchorError("anchor key generation produced the wrong number of bytes", "SCHEMA_INVALID");
  }
  return bytes;
}

function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// The directory must be a real directory (never a symlink), mode 0700, owned
// by the user. Absent is not an error.
function directoryPresent(dir: string, uid: number | undefined): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return false;
    }
    throw new AnchorError("anchor directory cannot be inspected", "POLICY_DENIED");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== DIR_MODE || (uid !== undefined && stat.uid !== uid)) {
    throw new AnchorError("anchor directory must be a real 0700 directory owned by the current user", "POLICY_DENIED");
  }
  return true;
}

function assertAnchorFile(stat: Stats, uid: number | undefined): void {
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== FILE_MODE ||
    (uid !== undefined && stat.uid !== uid) ||
    stat.size > MAX_FILE_BYTES
  ) {
    throw new AnchorError("anchor file must be a regular 0600 file owned by the current user", "POLICY_DENIED");
  }
}

// Reads a guarded file through a descriptor re-checked after the open, so a
// swap between the lstat and the open is caught. Null when absent.
function readGuarded(path: string, uid: number | undefined): Buffer | null {
  let named: Stats;
  try {
    named = lstatSync(path);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return null;
    }
    throw new AnchorError("anchor file cannot be inspected", "POLICY_DENIED");
  }
  assertAnchorFile(named, uid);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new AnchorError("anchor file cannot be opened", "POLICY_DENIED");
  }
  try {
    const opened = fstatSync(fd);
    assertAnchorFile(opened, uid);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new AnchorError("anchor file changed while it was being read", "POLICY_DENIED");
    }
    const text = readFileSync(fd);
    if (text.length > MAX_FILE_BYTES) {
      throw new AnchorError("anchor file is too large", "POLICY_DENIED");
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

// Creates the anchor directory 0700 when absent and re-checks it. A present
// directory with any other mode is refused; nothing is chmod-repaired.
function ensureDirectory(stateDir: string, uid: number | undefined): void {
  const dir = anchorDirOf(stateDir);
  if (!directoryPresent(dir, uid)) {
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    } catch {
      throw new AnchorError("anchor directory could not be created", "POLICY_DENIED");
    }
    if (!directoryPresent(dir, uid)) {
      throw new AnchorError("anchor directory is not a real 0700 directory", "POLICY_DENIED");
    }
  }
}

// Writes `text` to a fresh file with create-exclusive link semantics: a temp
// file (0600) is linked to the target, and the link fails when the target
// exists, so a racing creator wins whole or not at all. Returns false when
// the target already existed.
function createFirstFile(path: string, text: string): boolean {
  const dir = anchorDirOfFromPath(path);
  const temp = join(dir, tempFileName(path.split("/").pop() ?? KEYPAIR_FILE));
  try {
    const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, FILE_MODE);
    try {
      fchmodSync(fd, FILE_MODE);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        return false;
      }
      throw error;
    }
    syncDirectory(dir);
    return true;
  } catch {
    throw new AnchorError("anchor file could not be created", "SCHEMA_INVALID");
  } finally {
    rmSync(temp, { force: true });
  }
}

function anchorDirOfFromPath(path: string): string {
  // Both anchor files live directly in the anchor directory.
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(0, slash) : ".";
}

// Rewrites a file atomically (temp in the same directory, then rename over).
// Used for the pseudonym mapping, whose content legitimately changes.
function rewriteFile(path: string, text: string): void {
  const dir = anchorDirOfFromPath(path);
  const temp = join(dir, tempFileName(path.split("/").pop() ?? PSEUDONYMS_FILE));
  try {
    const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, FILE_MODE);
    try {
      fchmodSync(fd, FILE_MODE);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    syncDirectory(dir);
  } catch {
    throw new AnchorError("anchor file could not be written", "SCHEMA_INVALID");
  } finally {
    rmSync(temp, { force: true });
  }
}

interface StoredKeypair {
  readonly publicKey: string;
  readonly privateKeyPem: string;
}

function signerOf(stored: StoredKeypair): Ed25519Signer {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(stored.privateKeyPem);
  } catch {
    throw new AnchorError("anchor keypair private key is malformed", "SCHEMA_INVALID");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new AnchorError("anchor keypair private key is not Ed25519", "SCHEMA_INVALID");
  }
  // The SPKI DER of an Ed25519 key ends with its 32-byte public key.
  const derived = Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" })).subarray(-32);
  if (base58Encode(derived) !== stored.publicKey) {
    throw new AnchorError("anchor keypair public key does not match its private key", "SCHEMA_INVALID");
  }
  return {
    publicKey: Uint8Array.from(derived),
    sign: (message) => cryptoSign(null, message, privateKey),
  };
}

function parseKeypair(text: Buffer): StoredKeypair {
  let value: unknown;
  try {
    value = JSON.parse(text.toString("utf8"));
  } catch {
    throw new AnchorError("anchor keypair file is malformed", "SCHEMA_INVALID");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AnchorError("anchor keypair file is malformed", "SCHEMA_INVALID");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const names = Object.keys(record).sort();
  if (names.length !== 2 || names[0] !== "privateKeyPem" || names[1] !== "publicKey") {
    throw new AnchorError("anchor keypair file is malformed", "SCHEMA_INVALID");
  }
  const { publicKey, privateKeyPem } = record;
  if (typeof publicKey !== "string" || publicKey.length === 0 || typeof privateKeyPem !== "string" || privateKeyPem.length === 0) {
    throw new AnchorError("anchor keypair file is malformed", "SCHEMA_INVALID");
  }
  return { publicKey, privateKeyPem };
}

function readStoredKeypair(stateDir: string, options: AnchorKeyOptions): StoredKeypair | null {
  const uid = currentUid(options);
  if (!directoryPresent(anchorDirOf(stateDir), uid)) {
    return null;
  }
  const text = readGuarded(anchorKeypairPathOf(stateDir), uid);
  return text === null ? null : parseKeypair(text);
}

function materialOf(stateDir: string, stored: StoredKeypair, generated: boolean): AnchorKeyMaterial {
  return { signer: signerOf(stored), publicKey: stored.publicKey, keyFile: anchorKeypairPathOf(stateDir), generated };
}

// Returns the daemon anchor keypair, generating it (0600 file, 0700
// directory) when absent. An existing valid file is returned untouched. An
// existing corrupt or perm-wrong file is refused fail-closed: generation
// never overwrites it. Two racing callers produce one keypair; both then
// read the same file.
export function loadOrGenerateAnchorKey(stateDir: string, options: AnchorKeyOptions = {}): AnchorKeyMaterial {
  const existing = readStoredKeypair(stateDir, options);
  if (existing !== null) {
    return materialOf(stateDir, existing, false);
  }
  const uid = currentUid(options);
  ensureDirectory(stateDir, uid);
  const { privateKey } = generateKeyPairSync("ed25519");
  const pemExport = privateKey.export({ format: "pem", type: "pkcs8" });
  const privateKeyPem = typeof pemExport === "string" ? pemExport : pemExport.toString("utf8");
  const derived = Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" })).subarray(-32);
  const stored: StoredKeypair = { publicKey: base58Encode(derived), privateKeyPem };
  const text = `${JSON.stringify({ publicKey: stored.publicKey, privateKeyPem: stored.privateKeyPem })}\n`;
  const created = createFirstFile(anchorKeypairPathOf(stateDir), text);
  if (!created) {
    const winner = readStoredKeypair(stateDir, options);
    if (winner === null) {
      throw new AnchorError("anchor keypair file could not be read after a racing creation", "SCHEMA_INVALID");
    }
    return materialOf(stateDir, winner, false);
  }
  return materialOf(stateDir, stored, true);
}

// The daemon keypair when a valid one already exists — never generates. An
// absent keypair is SCHEMA_INVALID; a corrupt or perm-wrong one is refused
// with its guard error and never regenerated over.
export function loadDaemonAnchorKey(stateDir: string, options: AnchorKeyOptions = {}): AnchorKeyMaterial {
  const existing = readStoredKeypair(stateDir, options);
  if (existing === null) {
    throw new AnchorError("no daemon anchor keypair exists", "SCHEMA_INVALID");
  }
  return materialOf(stateDir, existing, false);
}

// The funded pubkey for display (doctor, `realm anchor key --pubkey`):
// undefined when no keypair exists, the base58 pubkey when valid, and a
// refusal when the file is present but corrupt or perm-wrong.
export function readAnchorPublicKey(stateDir: string, options: AnchorKeyOptions = {}): string | undefined {
  const stored = readStoredKeypair(stateDir, options);
  if (stored === null) {
    return undefined;
  }
  // Validate the pair before surfacing the pubkey: a mismatched file must
  // never be shown as the key to fund.
  signerOf(stored);
  return stored.publicKey;
}

// --- Pseudonyms -----------------------------------------------------------

function parsePseudonyms(text: Buffer): Map<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(text.toString("utf8"));
  } catch {
    throw new AnchorError("anchor pseudonym mapping is malformed", "SCHEMA_INVALID");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AnchorError("anchor pseudonym mapping is malformed", "SCHEMA_INVALID");
  }
  const mapping = new Map<string, string>();
  for (const [sessionId, pseudonym] of Object.entries(value as Record<string, unknown>)) {
    if (!SAFE_SESSION_ID.test(sessionId) || typeof pseudonym !== "string" || !PSEUDONYM_HEX.test(pseudonym)) {
      throw new AnchorError("anchor pseudonym mapping is malformed", "SCHEMA_INVALID");
    }
    mapping.set(sessionId, pseudonym);
  }
  return mapping;
}

function serializePseudonyms(mapping: ReadonlyMap<string, string>): string {
  const record: Record<string, string> = {};
  for (const sessionId of [...mapping.keys()].sort()) {
    const pseudonym = mapping.get(sessionId);
    if (pseudonym !== undefined) {
      record[sessionId] = pseudonym;
    }
  }
  return `${JSON.stringify(record)}\n`;
}

// The session's anchor pseudonym: the stored 16-hex value when one exists,
// otherwise a freshly minted one persisted (0600) under the anchor
// directory. Stable per session (see the module note on rotation). A corrupt
// or perm-wrong mapping file is refused fail-closed, never regenerated over:
// silently reminting would relink nothing but would orphan every record the
// old pseudonym anchored.
// Minting is coordinated by the state directory's single owner (the daemon);
// two processes minting the same new session concurrently keep one mapping.
export function pseudonymForSession(stateDir: string, sessionId: string, options: AnchorKeyOptions = {}): string {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new AnchorError("anchor pseudonym session id is not a safe id", "SCHEMA_INVALID");
  }
  const uid = currentUid(options);
  ensureDirectory(stateDir, uid);
  const path = anchorPseudonymsPathOf(stateDir);
  const text = readGuarded(path, uid);
  const mapping = text === null ? new Map<string, string>() : parsePseudonyms(text);
  const existing = mapping.get(sessionId);
  if (existing !== undefined) {
    return existing;
  }
  const minted = randomOf(options, 8).toString("hex");
  mapping.set(sessionId, minted);
  rewriteFile(path, serializePseudonyms(mapping));
  const reread = readGuarded(path, uid);
  const stored = reread === null ? undefined : parsePseudonyms(reread).get(sessionId);
  if (stored === undefined) {
    throw new AnchorError("anchor pseudonym could not be persisted", "SCHEMA_INVALID");
  }
  return stored;
}
