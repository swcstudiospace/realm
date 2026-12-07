// Host identity pin registry: STATE_DIR/capability/host-identities.json.
//
// The directory is mode 0700 and the file mode 0600, both owned by the current user, neither a symlink, the file a
// regular file of at most 64 KiB, exactly as the keyring is guarded (src/capability/keyring.ts). Every guard
// failure, and every malformed content, is POLICY_DENIED with no detail. The first valid identity seen for a host
// is pinned; the same identity again is a match and rewrites nothing; a different identity for a pinned host is
// POLICY_DENIED and writes nothing. A reset removes only the named host's pin.
//
// Privacy rule: the registry holds public data only (a host id, its Solana address, its did:key and the second it
// was first seen). No key material ever enters this module, so nothing here can leak one.

import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, sha256Hex } from "../fs/atomic-write.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import { didKeyOf, publicKeyOfDidKey, publicKeyOfSolanaAddress, solanaAddressOf } from "./did-key.js";

const REGISTRY_DIR = "capability";
const REGISTRY_FILE = "host-identities.json";
const REGISTRY_VERSION = 1;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const MAX_FILE_BYTES = 64 * 1024;
const PUBLIC_KEY_BYTES = 32;
const TOP_KEYS = Object.freeze(["version", "pins"]);
const PIN_KEYS = Object.freeze(["host", "address", "did", "firstSeenAt"]);
const HOST_ID_SET: ReadonlySet<string> = new Set(HOST_IDS);

// Test seams. Production passes none: the uid is the process user, the clock is the machine clock in whole
// seconds, as in KeyringOptions (src/capability/keyring.ts).
export interface HostIdentityRegistryOptions {
  readonly uid?: number;
  readonly now?: () => number;
}

// One pinned host identity. The address and the did must name the same Ed25519 public key.
export interface HostIdentityPin {
  readonly host: HostId;
  readonly address: string;
  readonly did: string;
  readonly firstSeenAt: number;
}

// What a caller gives pinHostIdentity: firstSeenAt is stamped from the clock seam on the first pin, never taken
// from the caller.
export type HostIdentityPinRequest = Omit<HostIdentityPin, "firstSeenAt">;

export type HostIdentityRegistryRead =
  | { readonly present: false }
  | { readonly present: true; readonly pins: readonly HostIdentityPin[] };

interface Loaded {
  readonly pins: readonly HostIdentityPin[];
  readonly sha256: string;
}

export function hostIdentityRegistryPathOf(stateDir: string): string {
  return join(stateDir, REGISTRY_DIR, REGISTRY_FILE);
}

function nowSeconds(options: HostIdentityRegistryOptions): number {
  return options.now === undefined ? Math.floor(Date.now() / 1000) : options.now();
}

function currentUid(options: HostIdentityRegistryOptions): number {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) {
    // A stat with no uid to compare to is never trusted.
    throw makeRealmError("POLICY_DENIED");
  }
  return uid;
}

function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// The directory must be a real directory (never a symlink), mode 0700, owned by the user. Absent is not an error.
function directoryPresent(dir: string, uid: number): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return false;
    }
    throw makeRealmError("POLICY_DENIED");
  }
  if (!stat.isDirectory() || (stat.mode & 0o777) !== DIR_MODE || stat.uid !== uid) {
    throw makeRealmError("POLICY_DENIED");
  }
  return true;
}

function assertRegistryFile(stat: Stats, uid: number): void {
  if (!stat.isFile() || (stat.mode & 0o777) !== FILE_MODE || stat.uid !== uid || stat.size > MAX_FILE_BYTES) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// Reads the file through a descriptor that is checked again after the open, so a swap between the lstat and the
// open is caught. Returns null when the file or its directory is absent.
function readGuarded(stateDir: string, options: HostIdentityRegistryOptions): Buffer | null {
  const uid = currentUid(options);
  if (!directoryPresent(join(stateDir, REGISTRY_DIR), uid)) {
    return null;
  }
  const path = hostIdentityRegistryPathOf(stateDir);
  let named: Stats;
  try {
    named = lstatSync(path);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return null;
    }
    throw makeRealmError("POLICY_DENIED");
  }
  assertRegistryFile(named, uid);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  try {
    const opened = fstatSync(fd);
    assertRegistryFile(opened, uid);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
    const text = readFileSync(fd);
    if (text.length > MAX_FILE_BYTES) {
      throw makeRealmError("POLICY_DENIED");
    }
    return text;
  } catch {
    throw makeRealmError("POLICY_DENIED");
  } finally {
    closeSync(fd);
  }
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHostId(value: unknown): value is HostId {
  return typeof value === "string" && HOST_ID_SET.has(value);
}

function keysMatch(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== PUBLIC_KEY_BYTES || right.length !== PUBLIC_KEY_BYTES) {
    return false;
  }
  let same = true;
  for (let index = 0; index < PUBLIC_KEY_BYTES; index += 1) {
    if (left[index] !== right[index]) {
      same = false;
    }
  }
  return same;
}

// The address and the did must each canonical-decode, re-encode to the exact given text, and name the same
// 32-byte Ed25519 public key. Anything else is refused, never repaired.
function checkIdentity(host: unknown, address: unknown, did: unknown): HostIdentityPinRequest {
  if (!isHostId(host) || typeof address !== "string" || typeof did !== "string") {
    throw makeRealmError("POLICY_DENIED");
  }
  const fromAddress = publicKeyOfSolanaAddress(address);
  const fromDid = publicKeyOfDidKey(did);
  if (
    fromAddress === null ||
    fromDid === null ||
    !keysMatch(fromAddress, fromDid) ||
    solanaAddressOf(fromAddress) !== address ||
    didKeyOf(fromDid) !== did
  ) {
    throw makeRealmError("POLICY_DENIED");
  }
  return { host, address, did };
}

function pinOf(value: unknown): HostIdentityPin {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const names = Object.keys(record);
  if (names.length !== PIN_KEYS.length || !PIN_KEYS.every((name, index) => names[index] === name)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const { host, address, did, firstSeenAt } = record;
  const checked = checkIdentity(host, address, did);
  if (!isSafeCount(firstSeenAt)) {
    throw makeRealmError("POLICY_DENIED");
  }
  return Object.freeze({ ...checked, firstSeenAt });
}

// UTF-16 code unit order, the order the file keeps its pins in.
function byHost(left: HostIdentityPin, right: HostIdentityPin): number {
  return left.host < right.host ? -1 : left.host > right.host ? 1 : 0;
}

function parseRegistry(text: Buffer): readonly HostIdentityPin[] {
  let value: unknown;
  try {
    value = JSON.parse(text.toString("utf8"));
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const names = Object.keys(record);
  if (names.length !== TOP_KEYS.length || !TOP_KEYS.every((name, index) => names[index] === name)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const { version, pins } = record;
  if (version !== REGISTRY_VERSION || !Array.isArray(pins)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const raw: readonly unknown[] = pins;
  const parsed: HostIdentityPin[] = [];
  for (const item of raw) {
    const pin = pinOf(item);
    const previous = parsed[parsed.length - 1];
    // Pins are stored sorted by host with no repeats; anything else is malformed state.
    if (previous !== undefined && previous.host >= pin.host) {
      throw makeRealmError("POLICY_DENIED");
    }
    parsed.push(pin);
  }
  return Object.freeze(parsed);
}

function load(stateDir: string, options: HostIdentityRegistryOptions): Loaded | null {
  const text = readGuarded(stateDir, options);
  if (text === null) {
    return null;
  }
  return { pins: parseRegistry(text), sha256: sha256Hex(text) };
}

function serialize(pins: readonly HostIdentityPin[]): string {
  const ordered = pins.map((pin) => ({
    host: pin.host,
    address: pin.address,
    did: pin.did,
    firstSeenAt: pin.firstSeenAt,
  }));
  return `${JSON.stringify({ version: REGISTRY_VERSION, pins: ordered }, null, 2)}\n`;
}

// Creates the directory (0700) when absent and re-checks it, so a race or an odd umask cannot leave a loose one.
function ensureDirectory(stateDir: string, uid: number): void {
  const dir = join(stateDir, REGISTRY_DIR);
  if (!directoryPresent(dir, uid)) {
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    } catch {
      throw makeRealmError("POLICY_DENIED");
    }
    if (!directoryPresent(dir, uid)) {
      throw makeRealmError("POLICY_DENIED");
    }
  }
}

// One atomic replacement against the content hash the caller just verified (null when the file was absent), so a
// concurrent writer is never silently overwritten.
function persist(
  stateDir: string,
  pins: readonly HostIdentityPin[],
  loaded: Loaded | null,
  options: HostIdentityRegistryOptions,
): void {
  if (loaded === null) {
    ensureDirectory(stateDir, currentUid(options));
  }
  atomicWriteFile(hostIdentityRegistryPathOf(stateDir), serialize(pins), {
    expectedPriorSha256: loaded === null ? null : loaded.sha256,
  });
}

// Reads and checks the registry. An absent file (or directory) is { present: false }, not an error. Anything else
// that is wrong is POLICY_DENIED.
export function readHostIdentityRegistry(
  stateDir: string,
  options: HostIdentityRegistryOptions = {},
): HostIdentityRegistryRead {
  const loaded = load(stateDir, options);
  return loaded === null ? { present: false } : { present: true, pins: loaded.pins };
}

// Pins the first identity seen for a host. The same identity again is "matched" and rewrites nothing; a
// different identity for a pinned host, and any malformed request or registry, is POLICY_DENIED and writes
// nothing.
export function pinHostIdentity(
  stateDir: string,
  request: HostIdentityPinRequest,
  options: HostIdentityRegistryOptions = {},
): "pinned" | "matched" {

  const checked = checkIdentity(request.host, request.address, request.did);
  const loaded = load(stateDir, options);
  const pins = loaded === null ? [] : loaded.pins;
  const existing = pins.find((pin) => pin.host === checked.host);
  if (existing !== undefined) {
    if (existing.address === checked.address && existing.did === checked.did) {
      return "matched";
    }
    throw makeRealmError("POLICY_DENIED");
  }
  const firstSeenAt = nowSeconds(options);
  if (!isSafeCount(firstSeenAt)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const next = [...pins, Object.freeze({ ...checked, firstSeenAt })].sort(byHost);
  persist(stateDir, next, loaded, options);
  return "pinned";
}

// Removes only the named host's pin. It returns false, rewriting nothing, when the registry or the pin is absent.
export function resetHostIdentity(
  stateDir: string,
  host: HostId,
  options: HostIdentityRegistryOptions = {},
): boolean {
  if (!isHostId(host)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const loaded = load(stateDir, options);
  if (loaded === null || !loaded.pins.some((pin) => pin.host === host)) {
    return false;
  }
  persist(
    stateDir,
    loaded.pins.filter((pin) => pin.host !== host),
    loaded,
    options,
  );
  return true;
}
