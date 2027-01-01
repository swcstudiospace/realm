// Nomad connection material for the nomad-kata backend (v19.0, FAB-13). Every value comes
// from <stateDir>/nomad/ and never from the process environment:
//
//   address        https origin of the Nomad HTTP API (for example https://127.0.0.1:4646)
//   ca.pem         CA certificate that verifies the Nomad server
//   client.pem     mTLS client certificate
//   client-key.pem mTLS client private key (matching client.pem)
//   token          Nomad ACL token
//
// Every file is read pinned and fail-closed: lstat must see a regular file (never a symlink)
// owned by the daemon's user with mode exactly 0600 and a bounded size; the file is opened
// O_NOFOLLOW|O_NONBLOCK and fstat-ed on the descriptor, and device and inode must match the
// lstat. The directory is checked not to be a symlink, to be owned by the same user and not
// to be group- or world-writable. A missing, unreadable, unsafe or malformed file refuses
// with SCHEMA_INVALID and names no path or value.

import { createPrivateKey, X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { makeRealmError } from "../core/errors.js";

export interface NomadConnection {
  // Normalized https origin, without a trailing slash.
  readonly address: string;
  readonly caCert: string;
  readonly clientCert: string;
  readonly clientKey: string;
  readonly token: string;
}

export interface NomadConfigOptions {
  // The user id every file must be owned by. Defaults to the current process's user.
  readonly uid?: number;
}

const NOMAD_DIR_NAME = "nomad";
const ADDRESS_FILE = "address";
const CA_FILE = "ca.pem";
const CLIENT_CERT_FILE = "client.pem";
const CLIENT_KEY_FILE = "client-key.pem";
const TOKEN_FILE = "token";
const PRIVATE_FILE_MODE = 0o600;
const GROUP_OR_WORLD_WRITE_BITS = 0o022;
const MAX_ADDRESS_BYTES = 1024;
const MAX_PEM_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 4096;
const PRINTABLE_TOKEN = /^[!-~]+$/;

function refuse(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function currentUid(options: NomadConfigOptions): number {
  if (options.uid !== undefined) {
    return options.uid;
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    refuse();
  }
  return uid;
}

function statOrRefuse(path: string): Stats {
  try {
    return lstatSync(path);
  } catch {
    return refuse();
  }
}

// The fixed configuration directory: a real directory owned by the user and not writable by
// any other class. A symlinked or world-writable directory is refused.
function assertConfigDirectory(dir: string, uid: number): void {
  const stat = statOrRefuse(dir);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.uid !== uid ||
    (stat.mode & GROUP_OR_WORLD_WRITE_BITS) !== 0
  ) {
    refuse();
  }
}

function assertPrivateFile(stat: Stats, uid: number, maxBytes: number): void {
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== PRIVATE_FILE_MODE ||
    stat.size > maxBytes
  ) {
    refuse();
  }
}

// Reads one regular 0600 file through a pinned descriptor. Any failure, including a file
// swapped between lstat and open, refuses without exposing the path or its bytes.
function readPinned(path: string, uid: number, maxBytes: number): string {
  const named = statOrRefuse(path);
  assertPrivateFile(named, uid, maxBytes);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return refuse();
  }
  try {
    const opened = fstatSync(fd);
    assertPrivateFile(opened, uid, maxBytes);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      refuse();
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > maxBytes) {
      refuse();
    }
    return buffer.toString("utf8", 0, length);
  } catch {
    return refuse();
  } finally {
    closeSync(fd);
  }
}

function stripOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) {
    return text.slice(0, -2);
  }
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

// One https origin with no credentials, path, query or fragment. Anything else (including
// plain http) is refused.
function parseAddress(text: string): string {
  const value = stripOneTrailingNewline(text);
  if (value === "" || /\s/.test(value)) {
    refuse();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse();
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.hostname === ""
  ) {
    refuse();
  }
  return url.origin;
}

function parseToken(text: string): string {
  const value = stripOneTrailingNewline(text);
  if (value.length === 0 || value.length > MAX_TOKEN_BYTES || !PRINTABLE_TOKEN.test(value)) {
    refuse();
  }
  return value;
}

function parseCertificate(text: string): X509Certificate {
  try {
    return new X509Certificate(text);
  } catch {
    return refuse();
  }
}

// The client certificate and its private key must parse and belong together. The CA must
// parse as a certificate too; TLS verifies the chain when a request is made.
function validateTlsMaterial(caText: string, certText: string, keyText: string): void {
  parseCertificate(caText);
  const cert = parseCertificate(certText);
  try {
    const key = createPrivateKey({ key: keyText, format: "pem" });
    if (!cert.checkPrivateKey(key)) {
      refuse();
    }
  } catch {
    refuse();
  }
}

// Reads the complete Nomad connection material from <stateDir>/nomad/.
export function loadNomadConfig(stateDir: string, options: NomadConfigOptions = {}): NomadConnection {
  if (!isAbsolute(stateDir)) {
    refuse();
  }
  const uid = currentUid(options);
  const dir = join(stateDir, NOMAD_DIR_NAME);
  assertConfigDirectory(dir, uid);
  const address = parseAddress(readPinned(join(dir, ADDRESS_FILE), uid, MAX_ADDRESS_BYTES));
  const caCert = readPinned(join(dir, CA_FILE), uid, MAX_PEM_BYTES);
  const clientCert = readPinned(join(dir, CLIENT_CERT_FILE), uid, MAX_PEM_BYTES);
  const clientKey = readPinned(join(dir, CLIENT_KEY_FILE), uid, MAX_PEM_BYTES);
  const token = parseToken(readPinned(join(dir, TOKEN_FILE), uid, MAX_TOKEN_BYTES));
  validateTlsMaterial(caCert, clientCert, clientKey);
  return { address, caCert, clientCert, clientKey, token };
}
