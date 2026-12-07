// Host identity key at rest: one Solana-format Ed25519 keypair file per host (a JSON array of 64 integers,
// the 32-byte seed followed by the 32-byte public key, as the Solana CLI writes id.json).
//
// The file rules mirror the keyring (src/capability/keyring.ts): the path is absolute, the leaf directory is a
// real directory (never a symlink) of mode 0700 owned by the current user, and the file is a regular
// non-symlink file owned by the current user with no group or other access bits. Creation is exclusive with
// mode 0600 below a leaf directory this module creates at 0700 when absent. The public half must be the public
// key of the seed half, on load and on create. Every guard failure and every malformed content is
// POLICY_DENIED with no detail; a non-absolute path, an unknown host or an unresolvable default base is
// SCHEMA_INVALID.
//
// Privacy rule: the seed never enters an error, a log or any returned value. A HostIdentity carries it only
// inside the sign closure of its UcanSigner, so inspect, JSON and toString of an identity show no seed bytes.

import { Buffer } from "node:buffer";
import { randomBytes as cryptoRandomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { syncDirectory, tempFileName } from "../fs/atomic-write.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import type { EnvironmentLike } from "../session/paths.js";
import { solanaAddressOf } from "./did-key.js";
import { signerFromSeed, type UcanSigner } from "./token-v2.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SEED_BYTES = 32;
const KEYPAIR_BYTES = 64;
// A 64-integer JSON array is under 300 bytes; this bound only refuses files that cannot be one.
const MAX_FILE_BYTES = 4096;

// A host's signing identity: the UCAN signer plus the Solana address of the same public key.
export interface HostIdentity extends UcanSigner {
  readonly address: string;
}

// Test seams. Production passes none: the uid is the process user and the seed source is the system CSPRNG.
// Load ignores randomBytes.
export interface HostIdentityOptions {
  readonly uid?: number;
  readonly randomBytes?: (size: number) => Uint8Array;
}

// $XDG_CONFIG_HOME/realm/host-keys/<host>.json when XDG_CONFIG_HOME is an absolute path, otherwise
// $HOME/.config/realm/host-keys/<host>.json. A relative XDG value is ignored, as the XDG spec requires (the
// resolveConfigPath rule of src/runtime/host-paths.ts). An unknown host, or a base that neither value makes
// absolute, is SCHEMA_INVALID.
export function defaultHostIdentityPath(env: EnvironmentLike, host: HostId): string {
  if (!HOST_IDS.includes(host)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg !== undefined && isAbsolute(xdg)) {
    return join(xdg, "realm", "host-keys", `${host}.json`);
  }
  const home = env["HOME"];
  if (home === undefined || !isAbsolute(home)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return join(home, ".config", "realm", "host-keys", `${host}.json`);
}

function currentUid(options: HostIdentityOptions): number {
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

function assertAbsolute(path: string): void {
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// The leaf directory must be a real directory (never a symlink), mode 0700, owned by the user. Absent is not
// an error here; each caller decides what absence means.
function leafDirectoryPresent(dir: string, uid: number): boolean {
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

// A regular file (lstat, so a symlink never passes), owned by the user, with no group or other access bits,
// so a group- or other-readable key file is always refused.
function assertKeyFile(stat: Stats, uid: number): void {
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== uid || stat.size > MAX_FILE_BYTES) {
    throw makeRealmError("POLICY_DENIED");
  }
}

function identityOf(signer: UcanSigner): HostIdentity {
  return Object.freeze({
    did: signer.did,
    publicKey: signer.publicKey,
    sign: (message: Uint8Array) => signer.sign(message),
    address: solanaAddressOf(signer.publicKey),
  });
}

// Builds the identity a seed and its claimed public half name, refusing when the halves do not match. The
// signer is built from a copy of the seed, so the caller's buffer can be wiped without touching the signer.
function identityFromHalves(seed: Uint8Array, claimedPublic: Uint8Array): HostIdentity {
  const signer = signerFromSeed(Uint8Array.from(seed));
  if (signer.publicKey.length !== claimedPublic.length || !timingSafeEqual(signer.publicKey, claimedPublic)) {
    throw makeRealmError("POLICY_DENIED");
  }
  return identityOf(signer);
}

function keypairHalves(text: Buffer): { seed: Buffer; publicKey: Buffer } {
  let value: unknown;
  try {
    value = JSON.parse(text.toString("utf8"));
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  if (!Array.isArray(value) || value.length !== KEYPAIR_BYTES) {
    throw makeRealmError("POLICY_DENIED");
  }
  const bytes = Buffer.alloc(KEYPAIR_BYTES);
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 0 || entry > 255) {
      bytes.fill(0);
      throw makeRealmError("POLICY_DENIED");
    }
    bytes[index] = entry;
  }
  return { seed: bytes.subarray(0, SEED_BYTES), publicKey: bytes.subarray(SEED_BYTES) };
}

// Reads and checks the identity file at an absolute path. The file is read through a descriptor that is
// checked again after the open, so a swap between the lstat and the open is caught (as in keyring.ts). An
// absent file or leaf directory is POLICY_DENIED, like every other guard failure.
export function loadHostIdentityFile(path: string, options: HostIdentityOptions = {}): HostIdentity {
  assertAbsolute(path);
  const uid = currentUid(options);
  if (!leafDirectoryPresent(dirname(path), uid)) {
    throw makeRealmError("POLICY_DENIED");
  }
  let named: Stats;
  try {
    named = lstatSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  assertKeyFile(named, uid);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  let text: Buffer;
  try {
    const opened = fstatSync(fd);
    assertKeyFile(opened, uid);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
    text = readFileSync(fd);
    if (text.length > MAX_FILE_BYTES) {
      throw makeRealmError("POLICY_DENIED");
    }
  } catch {
    throw makeRealmError("POLICY_DENIED");
  } finally {
    closeSync(fd);
  }
  const { seed, publicKey } = keypairHalves(text);
  text.fill(0);
  try {
    return identityFromHalves(seed, publicKey);
  } finally {
    seed.fill(0);
  }
}

function newSeed(options: HostIdentityOptions): Buffer {
  const source = options.randomBytes ?? ((size: number): Buffer => cryptoRandomBytes(size));
  const produced = source(SEED_BYTES);
  if (!(produced instanceof Uint8Array) || produced.length !== SEED_BYTES) {
    if (produced instanceof Uint8Array) {
      produced.fill(0);
    }
    throw makeRealmError("POLICY_DENIED");
  }
  // A private copy, so wiping it later never reaches a buffer the source still holds.
  return Buffer.from(produced);
}

// Creates the identity file at an absolute path and returns the identity it holds. The leaf directory is
// created at 0700 when absent and re-checked either way. The file is written complete to a temp file at 0600
// and linked to the target, and a link fails when the target exists, so an existing file (or symlink) is
// refused whole and a racing creator wins whole or not at all (as in keyring.ts).
export function createHostIdentityFile(path: string, options: HostIdentityOptions = {}): HostIdentity {
  assertAbsolute(path);
  const uid = currentUid(options);
  const dir = dirname(path);
  if (!leafDirectoryPresent(dir, uid)) {
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    } catch {
      throw makeRealmError("POLICY_DENIED");
    }
    if (!leafDirectoryPresent(dir, uid)) {
      throw makeRealmError("POLICY_DENIED");
    }
  }
  let preExisting = true;
  try {
    lstatSync(path);
  } catch (error: unknown) {
    if (!isAbsent(error)) {
      throw makeRealmError("POLICY_DENIED");
    }
    preExisting = false;
  }
  if (preExisting) {
    // Anything at the target, file or symlink, refuses the create.
    throw makeRealmError("POLICY_DENIED");
  }
  const seed = newSeed(options);
  try {
    const identity = identityOf(signerFromSeed(Uint8Array.from(seed)));
    const text = JSON.stringify([...seed, ...identity.publicKey]);
    const temp = join(dir, tempFileName(basename(path)));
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
        // A target that appeared during the write refuses the create, like a pre-existing one.
        if (error instanceof Error && "code" in error && error.code === "EEXIST") {
          throw makeRealmError("POLICY_DENIED");
        }
        throw makeRealmError("WRITE_NOT_ATOMIC");
      }
      syncDirectory(dir);
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        throw error;
      }
      throw makeRealmError("WRITE_NOT_ATOMIC");
    } finally {
      rmSync(temp, { force: true });
    }
    return identity;
  } finally {
    seed.fill(0);
  }
}

// Loads the identity at the path, creating it on first use: the attach-time shape of the TOFU design, where
// the first key a host presents is the key it keeps. A create that loses a race (the file appeared between
// the load and the create) falls back to the load, so two first attaches of one host converge on one
// identity; a load refused for any other guard reason is refused again by the retry, unchanged.
export function loadOrCreateHostIdentityFile(path: string, options: HostIdentityOptions = {}): HostIdentity {
  try {
    return loadHostIdentityFile(path, options);
  } catch {
    try {
      return createHostIdentityFile(path, options);
    } catch {
      return loadHostIdentityFile(path, options);
    }
  }
}

// An identity that exists only in this process: a fresh seed from the given source (the system CSPRNG by
// default), kept solely inside the sign closure. A source that does not produce 32 bytes is POLICY_DENIED.
export function ephemeralHostIdentity(randomBytes?: (size: number) => Uint8Array): HostIdentity {
  const seed = newSeed(randomBytes === undefined ? {} : { randomBytes });
  try {
    return identityOf(signerFromSeed(Uint8Array.from(seed)));
  } finally {
    seed.fill(0);
  }
}
