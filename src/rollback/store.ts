// Rollback pre-image store (Realm Native Graph Programme n2-4, SPE-45731).
//
// Every admitted mutating file call needs a restorable past. The audit log and the
// checkpoint chain deliberately store no file content (byte counts and sha256 only),
// so reverse-order replay restores overwritten bytes from pre-images captured here
// at write time, keyed by the call's correlation id — the same id the chain record
// carries, which is the join key between a replay step and its pre-image.
//
// The store is always on (owner decision, rollback discuss): the dispatcher captures
// before every workspace write. Two guards bound it: a per-file cap (a file over it
// is recorded as tooLarge and its step replays as unrestorable, never half-stored)
// and a per-session byte quota with oldest-first eviction (an evicted step replays
// as unrestorable with its metadata kept, so the plan names it instead of hiding it).
// A record cap removes the oldest captures whole, so the directory stays bounded.
//
// Layout per session: <stateDir>/rollback/<sessionId>/<correlationId>.json (metadata)
// plus <correlationId>.bytes (raw pre-image, present only when the target existed,
// fit the caps, and was not evicted). Files follow the ledger discipline (0700
// directories, 0600 files, symlinks refused, atomic write + fsync); this module
// reads no process.env.

import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  openSync,
  closeSync,
  constants,
  fsyncSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  lstatSync,
  statSync,
  writeFileSync,
  type PathLike,
} from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";

// The session id names the ledger files, so it must be a safe file-name component.
// Duplicated from src/audit/checkpoint-chain.ts (D-20): that module's pattern is not
// exported, and importing the chain would load the ledger graph into every store consumer.
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Correlation ids are the store's key: the dispatcher mints one per call and the
// chain records it, so a replay step joins its pre-image without a second index.
const SAFE_CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The largest single pre-image captured: a file over this is recorded as tooLarge
// and its replay step is unrestorable. 8 MiB covers source trees and configs while
// bounding one capture's memory.
export const ROLLBACK_FILE_MAX_BYTES = 8 * 1024 * 1024;

// The quota of stored pre-image bytes per session. Past it, the oldest captures
// evict first (metadata kept, bytes dropped, step unrestorable).
export const ROLLBACK_STORE_MAX_BYTES = 64 * 1024 * 1024;

// The most captures kept per session, stored or not, so the per-write scan stays bounded. It stays well above the
// replay's 100-step cap: only the newest captures can be replay steps, and a longer range must still refuse.
const ROLLBACK_STORE_MAX_RECORDS = 400;

const STORE_DIR_MODE = 0o700;
const STORE_FILE_MODE = 0o600;

export type PreImageStatus = "stored" | "created" | "tooLarge" | "evicted";

// One capture's metadata. `existed` false means the write created the file, so
// replay deletes it instead of restoring bytes. `bytesPath` is present only for
// a stored pre-image whose bytes file exists now.
export interface PreImageRecord {
  readonly sessionId: string;
  readonly correlationId: string;
  readonly path: string;
  readonly existed: boolean;
  readonly status: PreImageStatus;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly capturedAt: string;
}

function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function assertSafeCorrelationId(correlationId: string): void {
  if (!SAFE_CORRELATION_ID.test(correlationId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function sessionDir(stateDir: string, sessionId: string): string {
  assertSafeSessionId(sessionId);
  return join(stateDir, "rollback", sessionId);
}

function recordPath(dir: string, correlationId: string): string {
  assertSafeCorrelationId(correlationId);
  return join(dir, `${correlationId}.json`);
}

function bytesPath(dir: string, correlationId: string): string {
  return join(dir, `${correlationId}.bytes`);
}

// Refuses a symlinked path without following it, so a store file is never
// written through a link (the ledger reader's rule). lstat (not stat) sees a
// dangling symlink instead of reporting it absent.
function assertNotSymlink(path: PathLike): void {
  let st;
  try {
    st = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return;
  }
  if (st === undefined) {
    return;
  }
  if (st.isSymbolicLink()) {
    throw makeRealmError("ROLLBACK_STORE_FAILED");
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { mode: STORE_DIR_MODE, recursive: true });
}

function writeFileAtomic(path: string, data: string | Buffer): void {
  // Write-then-rename is atomic to readers; the temp name stays in the same
  // directory so the rename never crosses filesystems. fsync before close, as
  // the ledger writer does, so a crash cannot leave a torn record.
  const tmp = `${path}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, STORE_FILE_MODE);
  try {
    if (typeof data === "string") {
      writeFileSync(fd, data, "utf8");
    } else {
      writeFileSync(fd, data);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function readRecord(file: string): PreImageRecord | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    return value as PreImageRecord;
  } catch {
    return undefined;
  }
}

function removeCapture(dir: string, correlationId: string): void {
  rmSync(bytesPath(dir, correlationId), { force: true });
  rmSync(join(dir, `${correlationId}.json`), { force: true });
}

// Makes room for one new capture holding `needed` bytes, in one pass over the directory (no index file that could
// disagree with it). Past the record cap the oldest captures of any status are removed whole; then the oldest stored
// ones give up their .bytes until `needed` fits under quota, keeping the metadata so the plan can name them. Orphan
// .bytes files (a crash between the .bytes and .json writes) have no stored record and are removed.
function makeRoom(dir: string, needed: number, quota: number): void {
  const names = readdirSync(dir);
  const records: Array<{ readonly correlationId: string; readonly record: PreImageRecord }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const record = readRecord(join(dir, name));
    if (record !== undefined) {
      records.push({ correlationId: name.slice(0, -".json".length), record });
    }
  }
  records.sort((a, b) => (a.record.capturedAt < b.record.capturedAt ? -1 : a.record.capturedAt > b.record.capturedAt ? 1 : 0));
  for (const { correlationId } of records.splice(0, Math.max(0, records.length - ROLLBACK_STORE_MAX_RECORDS + 1))) {
    removeCapture(dir, correlationId);
  }
  const stored = records.filter(({ record }) => record.status === "stored");
  const tracked = new Set(stored.map(({ correlationId }) => `${correlationId}.bytes`));
  for (const name of names) {
    if (name.endsWith(".bytes") && !tracked.has(name)) {
      rmSync(join(dir, name), { force: true });
    }
  }
  // The size on disk, not record.bytes: a record whose .bytes file is already gone frees nothing when evicted.
  const sized = stored.map((entry) => ({
    ...entry,
    size: statSync(bytesPath(dir, entry.correlationId), { throwIfNoEntry: false })?.size ?? 0,
  }));
  let usage = sized.reduce((total, { size }) => total + size, 0);
  for (const { correlationId, record, size } of sized) {
    if (usage + needed <= quota) {
      break;
    }
    rmSync(bytesPath(dir, correlationId), { force: true });
    writeFileAtomic(recordPath(dir, correlationId), JSON.stringify({ ...record, status: "evicted" } satisfies PreImageRecord));
    usage -= size;
  }
}

export interface CaptureInput {
  readonly stateDir: string;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly path: string;
  // Raw bytes read from the target before the write, or null when the target
  // is absent (the write creates it) or over the per-file cap with tooLarge.
  readonly preImage: Buffer | null;
  readonly existed: boolean;
  readonly tooLarge: boolean;
}

// Records one pre-write capture. Idempotent per correlation id: a second capture
// for the same call keeps the first, so a retried hook cannot overwrite history.
// maxBytesOverride is a test seam for the quota; production passes none.
export function capturePreImage(input: CaptureInput, now: string = new Date().toISOString(), maxBytesOverride?: number): PreImageRecord {
  const dir = sessionDir(input.stateDir, input.sessionId);
  ensureDir(dir);
  const file = recordPath(dir, input.correlationId);
  const existing = readRecord(file);
  if (existing !== undefined) {
    return existing;
  }
  const preImage =
    input.existed && !input.tooLarge && input.preImage !== null && input.preImage.length <= ROLLBACK_FILE_MAX_BYTES
      ? input.preImage
      : null;
  makeRoom(dir, preImage?.length ?? 0, maxBytesOverride ?? ROLLBACK_STORE_MAX_BYTES);
  if (!input.existed) {
    const created: PreImageRecord = {
      sessionId: input.sessionId,
      correlationId: input.correlationId,
      path: input.path,
      existed: false,
      status: "created",
      bytes: 0,
      sha256: null,
      capturedAt: now,
    };
    writeFileAtomic(file, JSON.stringify(created));
    return created;
  }
  if (preImage === null) {
    const skipped: PreImageRecord = {
      sessionId: input.sessionId,
      correlationId: input.correlationId,
      path: input.path,
      existed: true,
      status: "tooLarge",
      bytes: 0,
      sha256: null,
      capturedAt: now,
    };
    writeFileAtomic(file, JSON.stringify(skipped));
    return skipped;
  }
  const bytes = preImage.length;
  const sha256 = createHash("sha256").update(preImage).digest("hex");
  writeFileAtomic(bytesPath(dir, input.correlationId), preImage);
  const stored: PreImageRecord = {
    sessionId: input.sessionId,
    correlationId: input.correlationId,
    path: input.path,
    existed: true,
    status: "stored",
    bytes,
    sha256,
    capturedAt: now,
  };
  writeFileAtomic(file, JSON.stringify(stored));
  return stored;
}

// Reads one capture's metadata, or undefined when the call captured nothing.
export function readPreImage(stateDir: string, sessionId: string, correlationId: string): PreImageRecord | undefined {
  const dir = sessionDir(stateDir, sessionId);
  return readRecord(recordPath(dir, correlationId));
}

// Reads one capture's stored bytes, or null when absent (created, tooLarge,
// evicted, or never captured). Refuses a symlinked bytes file.
export function readPreImageBytes(stateDir: string, sessionId: string, correlationId: string): Buffer | null {
  const dir = sessionDir(stateDir, sessionId);
  const file = bytesPath(dir, correlationId);
  const record = readRecord(recordPath(dir, correlationId));
  if (record === undefined || record.status !== "stored") {
    return null;
  }
  assertNotSymlink(file);
  try {
    // A file over the per-file cap is not one this store captured, so it is never read into memory.
    return statSync(file).size > ROLLBACK_FILE_MAX_BYTES ? null : readFileSync(file);
  } catch {
    return null;
  }
}
