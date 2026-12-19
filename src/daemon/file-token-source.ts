// The file-token host resolver of the broker (broker-core.ts): a capability of kind file-token names a host file holding one
// token (a package registry token such as npm's, or a generic HTTPS API token), and this module reads it when a request has
// been decided. Nothing here reads the process environment: the file path comes from the compiled capability.
//
// The read is pinned and fail-closed, in the manner of the capability keyring files (src/capability/identity-registry.ts):
//   - the path is lstat-ed and must be a regular file, so a symbolic link is refused;
//   - the file is then opened O_NOFOLLOW|O_NONBLOCK (a FIFO cannot block the daemon) and fstat-ed on the descriptor: still a
//     regular file, the same device and inode as the lstat, owned by the daemon's user, mode exactly 0600 or 0400, and at
//     most MAX_TOKEN_FILE_BYTES;
//   - the content, with one trailing newline removed, must be a bounded single line free of control characters.
// Any failure is POLICY_DENIED with no text: neither the path, the mode nor a byte of the file reaches an error, a log or an
// audit line. The token is returned to the caller and kept nowhere: it is read afresh for every request, never cached and
// never written.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { makeRealmError } from "../core/errors.js";
import type { BrokerCredential } from "./broker-core.js";
import { isUsableCredentialValue } from "./git-credential-source.js";

// The most bytes a token file may hold. A token is one short line; anything longer is not one.
const MAX_TOKEN_FILE_BYTES = 4096;
const ALLOWED_MODES: readonly number[] = [0o600, 0o400];

export interface FileTokenSpec {
  readonly tokenFile: string;
  readonly username: string;
}

export interface FileTokenResolverOptions {
  // The user id the file must belong to. Defaults to the daemon's own; a test names one.
  readonly uid?: number;
}

function currentUid(options: FileTokenResolverOptions): number {
  if (options.uid !== undefined) {
    return options.uid;
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  return uid;
}

function assertTokenFile(stat: Stats, uid: number): void {
  if (!stat.isFile() || stat.uid !== uid || !ALLOWED_MODES.includes(stat.mode & 0o777) || stat.size > MAX_TOKEN_FILE_BYTES) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The content of the pinned token file as text. Reads at most MAX_TOKEN_FILE_BYTES + 1 bytes, so a file that grew after the
// size check is still refused.
function readPinned(path: string, uid: number): string {
  let named: Stats;
  try {
    named = lstatSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  assertTokenFile(named, uid);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  try {
    const opened = fstatSync(fd);
    assertTokenFile(opened, uid);
    if (opened.dev !== named.dev || opened.ino !== named.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
    const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_TOKEN_FILE_BYTES) {
      throw makeRealmError("POLICY_DENIED");
    }
    return buffer.toString("utf8", 0, length);
  } catch {
    // The failure text can carry the path; only the refusal is reported.
    throw makeRealmError("POLICY_DENIED");
  } finally {
    closeSync(fd);
  }
}

// A resolver for file-token capabilities. It is async to fit the broker's resolver seam; the read itself is synchronous and
// cannot block (regular files only, non-blocking open), so it needs no timer.
export function createFileTokenResolver(options: FileTokenResolverOptions = {}): (spec: FileTokenSpec) => Promise<BrokerCredential> {
  return (spec) => {
    try {
      const text = readPinned(spec.tokenFile, currentUid(options));
      const token = text.endsWith("\n") ? text.slice(0, -1).replace(/\r$/, "") : text;
      if (!isUsableCredentialValue(token)) {
        throw makeRealmError("POLICY_DENIED");
      }
      return Promise.resolve({ username: spec.username, password: token });
    } catch {
      return Promise.reject(makeRealmError("POLICY_DENIED"));
    }
  };
}

// True when the broker would refuse the token file at path before reading it: absent, not a regular file (a symbolic link
// included), not owned by the daemon's user, a mode other than 0600 or 0400, or over the size cap. It stats the path and
// reads no byte, for the doctor item; the read itself (readPinned) checks the descriptor again.
export function isTokenFileUnusable(path: string, options: FileTokenResolverOptions = {}): boolean {
  try {
    assertTokenFile(lstatSync(path), currentUid(options));
    return false;
  } catch {
    // Any stat failure or refusal means the broker could not use the file; the reason is not reported.
    return true;
  }
}
