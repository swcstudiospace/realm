// The cross-process workspace binding lock (CBIND-03, D-v9-6). One lock file per session id at
// `<stateDir>/bindings/<sessionId>.lock` names the single live binder of that workspace: its pid, its
// start time in clock ticks, the boot id, the session id and the workspace (dev, ino).
//
// The lock is published whole. The owner record is written and synced to a temporary file in the bindings
// directory, then linked to the lock path with link(2). link fails with EEXIST when the lock exists, so the
// lock path either does not exist or already holds the full record. A crash before the link leaves only a
// temporary name, which no reader opens and which does not block a later acquisition.
//
// A lock is taken over only when its owner is provably gone (the pid is not alive, its start time differs,
// or the boot differs). A live or unprovable owner keeps the lock. Acquisition waits FIFO in arrival order
// within this process, and polls cross-process, bounded by the caller's own wait budget: a binder with no
// wait budget is refused LOCK_CONFLICT, and a wait that expires on the up path is TOOL_TIMEOUT. No new
// catalogue code. A lock file that is not a regular file, empty or malformed is refused (LOCK_CONFLICT),
// never followed and never taken over.
//
// While waiting, the lock is stat'ed first each iteration and its synced temp file is prepared once
// before the loop and reused for every link attempt; a live holder therefore costs one stat per poll
// (full read and owner checks only when the lock file's stat changes) plus the backoff sleep, never a
// fresh synced temp file per iteration.
//
// Modeled on checkpoint-lock.ts (same publish protocol, same provably-gone rule, same cap of 3 takeover
// attempts), not by extending it: the binding lock has the wait discipline and the workspace identity that
// the checkpoint lock does not.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { errnoOf, openVerified } from "../fs/canonicalize.js";
import { removeSeenLock } from "./checkpoint-lock.js";
import { currentBootId, startTicksOf } from "./proc-identity.js";
import { bindingsDirOf, bindingLockPathOf } from "./paths.js";

const TEMP_PREFIX = ".lock.tmp-";
const LOCK_SCHEMA = 1;
const OWNER_FILE_MODE = 0o600;
const BINDINGS_DIR_MODE = 0o700;
// A stale lock is taken over at most this many times before the operation is refused.
const LOCK_TAKEOVER_ATTEMPTS = 3;
// Waiting for a held binding polls with exponential backoff from 25ms to a 250ms cap (plus jitter),
// bounded by the caller's own wait budget. A fixed short poll would mean hundreds of synced cycles
// per second against a live holder and starve the daemon event loop.
const POLL_INITIAL_MS = 25;
const POLL_MAX_MS = 250;
// Test seam: removes a lock file. A test replaces unlink to make a release fail, and restores unlinkSync afterwards.
export const bindingRemoval: { unlink: (path: string) => void } = { unlink: unlinkSync };

// The owner recorded in the lock file. The start time is kept as its decimal text, as the file stores it.
interface OwnerRecord {
  readonly schema: typeof LOCK_SCHEMA;
  readonly pid: number;
  readonly startTicks: string;
  readonly bootId: string;
  readonly sessionId: string;
  readonly dev: number;
  readonly ino: number;
}

// Untrusted JSON read from disk. Each field is checked with typeof before it is used.
interface RawOwner {
  readonly schema?: unknown;
  readonly pid?: unknown;
  readonly startTicks?: unknown;
  readonly bootId?: unknown;
  readonly sessionId?: unknown;
  readonly dev?: unknown;
  readonly ino?: unknown;
}

export interface BindingOptions {
  // The caller's existing wait budget (upLockWaitMs for up, downLockWaitMs for down). Zero means refuse
  // LOCK_CONFLICT immediately when held. A wait that expires is TOOL_TIMEOUT.
  readonly waitMs: number;
  // The workspace identity, recorded on the owner record for the pre-create re-verification.
  readonly dev: number;
  readonly ino: number;
}

export interface BindingHandle {
  readonly lockPath: string;
  readonly sessionId: string;
  // The release is returned, not thrown, so the caller decides: a warning after a commit, or the cause of
  // the error it is already throwing. Nothing is thrown from a finally.
  release(): { readonly ok: true } | { readonly ok: false; readonly error: RealmError };
}

// In-process FIFO order per lock path: each acquirer chains behind the previous one, so waiters in this
// process are granted in arrival order. The chain never rejects; a failed acquisition still releases it.
const fifoChains = new Map<string, Promise<void>>();

function enqueueFifo(lockPath: string): { readonly wait: Promise<void>; readonly done: () => void } {
  const prior = fifoChains.get(lockPath) ?? Promise.resolve();
  let releaseChain: () => void = () => undefined;
  const chain = new Promise<void>((resolve) => {
    releaseChain = resolve;
  });
  const next = prior.then(() => chain);
  fifoChains.set(lockPath, next);
  return {
    wait: prior,
    done: () => {
      releaseChain();
      if (fifoChains.get(lockPath) === next) {
        fifoChains.delete(lockPath);
      }
    },
  };
}

// Acquires the workspace binding or refuses. Holds the FIFO slot for this process for the whole wait, so a
// second binder here queues. On grant the returned handle releases the lock file.
export async function acquireBinding(
  stateDir: string,
  sessionId: string,
  options: BindingOptions,
): Promise<BindingHandle> {
  const lockPath = bindingLockPathOf(stateDir, sessionId);
  const fifo = enqueueFifo(lockPath);
  await fifo.wait;
  try {
    await acquireInner(stateDir, lockPath, sessionId, options);
    return {
      lockPath,
      sessionId,
      release: () => releaseBinding(lockPath),
    };
  } finally {
    fifo.done();
  }
}

// The synchronous fast path: publishes when the lock is free, takes over a provably-gone owner, and
// returns undefined when a live owner holds it (the caller then takes the FIFO wait path). No waiting.
export function tryAcquireBinding(
  stateDir: string,
  sessionId: string,
  options: BindingOptions,
): BindingHandle | undefined {
  const lockPath = bindingLockPathOf(stateDir, sessionId);
  const bindingsDir = bindingsDirOf(stateDir);
  mkdirSync(bindingsDir, { mode: BINDINGS_DIR_MODE, recursive: true });
  let takeovers = 0;
  for (;;) {
    if (publishBinding(bindingsDir, lockPath, sessionId, options)) {
      return { lockPath, sessionId, release: () => releaseBinding(lockPath) };
    }
    if (!takeOverProvablyGone(lockPath)) {
      return undefined;
    }
    takeovers += 1;
    if (takeovers >= LOCK_TAKEOVER_ATTEMPTS) {
      throw makeRealmError("LOCK_CONFLICT");
    }
  }
}

async function acquireInner(
  stateDir: string,
  lockPath: string,
  sessionId: string,
  options: BindingOptions,
): Promise<void> {
  const bindingsDir = bindingsDirOf(stateDir);
  mkdirSync(bindingsDir, { mode: BINDINGS_DIR_MODE, recursive: true });
  const deadline = Date.now() + Math.max(0, options.waitMs);
  // The synced temp file is prepared once, before the loop, and reused for every link attempt.
  // While a live owner holds the lock no iteration writes or syncs a temp file; it only stats
  // the lock (see probeBindingLock) and sleeps with backoff. The temp name is removed on every
  // exit below, including takeover and refusal paths.
  const tempPath = join(bindingsDir, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
  let published = false;
  let failure: unknown;
  let failed = false;
  try {
    writeOwnerFile(tempPath, ownerRecordText(sessionId, options));
    let takeovers = 0;
    let pollAttempt = 0;
    const cache: { current: CachedLockProbe | undefined } = { current: undefined };
    for (;;) {
      const probe = probeBindingLock(lockPath, cache);
      if (probe === "gone") {
        if (cache.current !== undefined) {
          removeSeenLock(lockPath, cache.current.key.ino);
        }
        cache.current = undefined;
        takeovers += 1;
        if (takeovers >= LOCK_TAKEOVER_ATTEMPTS) {
          throw makeRealmError("LOCK_CONFLICT");
        }
        continue;
      }
      if (probe === "absent") {
        if (linkLock(tempPath, lockPath)) {
          published = true;
          break;
        }
        // Another binder published between the stat and the link. Re-probe from scratch.
        cache.current = undefined;
      }
      // A live owner holds the lock (or one just appeared): wait within the caller's budget.
      if (Date.now() >= deadline) {
        if (options.waitMs > 0) {
          throw makeRealmError("TOOL_TIMEOUT");
        }
        throw makeRealmError("LOCK_CONFLICT");
      }
      const delayMs = Math.min(pollDelayMs(pollAttempt), deadline - Date.now());
      pollAttempt += 1;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  } catch (error) {
    failure = error;
    failed = true;
  }
  const cleanup = removeTempFile(tempPath);
  if (published) {
    if (cleanup !== undefined) {
      releaseBinding(lockPath);
      throw cleanup;
    }
    return;
  }
  if (failed) {
    throw failure;
  }
  if (cleanup !== undefined) {
    throw cleanup;
  }
}

// Identity of the lock file as stat'ed: any change means a different holder (or a rewritten
// record), so the cached probe verdict no longer applies.
interface LockStatKey {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

interface CachedLockProbe {
  readonly key: LockStatKey;
  readonly owner: OwnerRecord;
}

// Stats the lock first. Only when that stat changes from the cached probe does it re-run the full
// read (readLockFile) and owner parse (parseOwner); an unchanged stat reuses the cached owner record, so
// polling a live holder costs one lstat plus the liveness proof per poll. The proof (ownerProvablyGone, with
// its proc reads) is never cached: a holder can die without its lock file changing.
// "absent" is ENOENT. A lock that is not a regular file is LOCK_CONFLICT, never taken over.
function probeBindingLock(
  lockPath: string,
  cache: { current: CachedLockProbe | undefined },
): "absent" | "live" | "gone" {
  let stat;
  try {
    stat = lstatSync(lockPath);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      cache.current = undefined;
      return "absent";
    }
    throw makeRealmError("LOCK_CONFLICT");
  }
  if (!stat.isFile()) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  const key: LockStatKey = {
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
  const cached = cache.current;
  if (
    cached !== undefined &&
    cached.key.dev === key.dev &&
    cached.key.ino === key.ino &&
    cached.key.mtimeMs === key.mtimeMs &&
    cached.key.size === key.size
  ) {
    // The owner record is reused, but its liveness is re-proven on every probe: a holder can die without its
    // lock file changing, and a waiter that kept the first "live" verdict would wait out its whole budget over a
    // dead holder (SPE-51270 — the seed flight's create did exactly that over the previous generation's binding).
    return ownerProvablyGone(cached.owner) ? "gone" : "live";
  }
  const text = readLockFile(lockPath);
  if (text === undefined) {
    // Removed between the stat and the read: absent, and no verdict to cache.
    cache.current = undefined;
    return "absent";
  }
  const owner = parseOwner(text);
  if (owner === undefined) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  const gone = ownerProvablyGone(owner);
  cache.current = { key, owner };
  return gone ? "gone" : "live";
}

// Exponential backoff for waiting on a held lock: 25ms doubling to a 250ms cap, plus up to 20%
// jitter so concurrent waiters do not poll in lockstep.
function pollDelayMs(attempt: number): number {
  const base = Math.min(POLL_MAX_MS, POLL_INITIAL_MS * 2 ** attempt);
  return base + Math.floor(Math.random() * base * 0.2);
}

// Publishes the owner record at lockPath. Returns false when a lock already exists. The temporary name is
// removed on every path. A temporary name that cannot be removed refuses the acquisition with
// CLEANUP_FAILED; a lock this call published is released first, so a refused acquisition holds no lock.
function publishBinding(
  bindingsDir: string,
  lockPath: string,
  sessionId: string,
  options: BindingOptions,
): boolean {
  const tempPath = join(bindingsDir, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
  writeOwnerFile(tempPath, ownerRecordText(sessionId, options));
  const published = linkLock(tempPath, lockPath);
  const cleanup = removeTempFile(tempPath);
  if (cleanup !== undefined) {
    if (published) {
      releaseBinding(lockPath);
    }
    throw cleanup;
  }
  return published;
}

function ownerRecordText(sessionId: string, options: BindingOptions): string {
  const bootId = currentBootId() ?? "";
  const record: OwnerRecord = {
    schema: LOCK_SCHEMA,
    pid: process.pid,
    startTicks: String(startTicksOf(process.pid) ?? 0),
    bootId,
    sessionId,
    dev: options.dev,
    ino: options.ino,
  };
  return `${JSON.stringify(record)}\n`;
}

function writeOwnerFile(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, OWNER_FILE_MODE);
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// link(2) of the synced owner file to the lock path. EEXIST means the lock is held.
function linkLock(tempPath: string, lockPath: string): boolean {
  try {
    linkSync(tempPath, lockPath);
    return true;
  } catch (error) {
    if (errnoOf(error) === "EEXIST") {
      return false;
    }
    throw makeRealmError("CLEANUP_FAILED");
  }
}

// The temporary name is removed once the lock is published or refused. An absent name is already removed.
// A name that cannot be removed is returned as CLEANUP_FAILED, and publishBinding refuses the acquisition
// on it.
function removeTempFile(path: string): RealmError | undefined {
  try {
    unlinkSync(path);
    return undefined;
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      return undefined;
    }
    return makeRealmError("CLEANUP_FAILED");
  }
}

// Removes an existing lock only when its owner is provably gone. Returns true when the lock is gone
// (absent, or taken over); false while a live or unprovable owner holds it, so the caller keeps polling
// until its wait budget expires. A malformed owner record is LOCK_CONFLICT, never taken over.
function takeOverProvablyGone(lockPath: string): boolean {
  // The inode is taken before the owner is read, so a lock published after the read is never the one removed.
  const seen = lstatSync(lockPath, { throwIfNoEntry: false });
  const text = readLockFile(lockPath);
  if (text === undefined) {
    return true;
  }
  if (seen === undefined) {
    return false;
  }
  const owner = parseOwner(text);
  if (owner === undefined) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  if (!ownerProvablyGone(owner)) {
    return false;
  }
  return removeSeenLock(lockPath, seen.ino);
}

// Reads the lock file through openVerified, on the real path of the lock. Returns undefined when the lock
// is absent, which is the meaning of ENOENT. A lock that is not a regular file, or that cannot be verified
// or read, is LOCK_CONFLICT. openVerified refuses a FIFO without blocking on it, so a FIFO at the lock path
// is refused rather than hanging the open.
function readLockFile(lockPath: string): string | undefined {
  let stat;
  try {
    stat = lstatSync(lockPath);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      return undefined;
    }
    throw makeRealmError("LOCK_CONFLICT");
  }
  if (!stat.isFile()) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  try {
    const real = realpathSync(lockPath);
    const fd = openVerified(real);
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    throw makeRealmError("LOCK_CONFLICT");
  }
}

// The owner is provably gone when its boot differs, its pid is not alive, or its start time differs (the
// pid was reused). A live process whose start time cannot be read is unprovable, so it counts as live.
function ownerProvablyGone(owner: OwnerRecord): boolean {
  const boot = currentBootId();
  if (boot === null || owner.bootId !== boot) {
    return true;
  }
  if (!processAlive(owner.pid)) {
    return true;
  }
  const start = startTicksOf(owner.pid);
  return start !== undefined && String(start) !== owner.startTicks;
}

// Whether the pid names a live process. ESRCH proves it gone, and EPERM means it exists under another
// user. Any other failure leaves the owner unproven, so it counts as live.
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) !== "ESRCH";
  }
}

function parseOwner(text: string): OwnerRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const owner = raw as RawOwner;
  if (owner.schema !== LOCK_SCHEMA) {
    return undefined;
  }
  if (typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid)) {
    return undefined;
  }
  if (typeof owner.startTicks !== "string") {
    return undefined;
  }
  if (typeof owner.bootId !== "string" || typeof owner.sessionId !== "string") {
    return undefined;
  }
  if (typeof owner.dev !== "number" || typeof owner.ino !== "number") {
    return undefined;
  }
  return {
    schema: LOCK_SCHEMA,
    pid: owner.pid,
    startTicks: owner.startTicks,
    bootId: owner.bootId,
    sessionId: owner.sessionId,
    dev: owner.dev,
    ino: owner.ino,
  };
}

// Releases the binding lock file. An absent file is already released. A failure to remove is
// CLEANUP_FAILED, returned not thrown.
export function releaseBinding(
  lockPath: string,
): { readonly ok: true } | { readonly ok: false; readonly error: RealmError } {
  try {
    bindingRemoval.unlink(lockPath);
    return { ok: true };
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      return { ok: true };
    }
    return { ok: false, error: makeRealmError("CLEANUP_FAILED") };
  }
}


// Whether a live binder holds the binding: a lock file exists and its owner is not provably gone. A stale
// file from a dead binder does not block (the takeover rule handles it).
export function bindingIsLive(lockPath: string): boolean {
  const text = readLockFile(lockPath);
  if (text === undefined) {
    return false;
  }
  const owner = parseOwner(text);
  return owner !== undefined && !ownerProvablyGone(owner);
}

