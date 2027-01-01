// The cross-process worktree claim lock (SPE-40639). One lock file per worktree id at
// `<stateDir>/worktree-claims/<worktreeId>.lock` names the single live claimant of that
// worktree: its pid, its start time in clock ticks, the boot id and the worktree id.
//
// The lock is published whole. The owner record is written and synced to a temporary file
// in the claims directory, then linked to the lock path with link(2). link fails with
// EEXIST when the lock exists, so the lock path either does not exist or already holds the
// full record. A crash before the link leaves only a temporary name, which no reader opens
// and which does not block a later acquisition.
//
// A lock is taken over only when its owner is provably gone (the pid is not alive, its
// start time differs, or the boot differs). A live or unprovable owner keeps the lock.
// A caller with no wait budget is refused LOCK_CONFLICT immediately when held; a caller
// with a wait budget polls with exponential backoff (25ms doubling to a 250ms cap, plus
// jitter) until its own deadline, then is refused LOCK_CONFLICT. No new catalogue codes.
// A lock file that is not a regular file, empty or malformed is refused (LOCK_CONFLICT),
// never followed and never taken over.
//
// Modeled on src/session/workspace-binding.ts (same publish protocol, same provably-gone
// rule, same cap of 3 takeover attempts), not by extending it: the claim lock has the
// deadline wait discipline and no workspace identity.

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
import { makeRealmError, type RealmError } from "../core/errors.js";
import { errnoOf, openVerified } from "../fs/canonicalize.js";
import { removeSeenLock } from "./checkpoint-lock.js";
import { currentBootId, startTicksOf } from "./proc-identity.js";

// Worktree ids become file names, so they are limited to the safe session id set.
const WORKTREE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const TEMP_PREFIX = ".claim.tmp-";
const CLAIM_SCHEMA = 1;
const OWNER_FILE_MODE = 0o600;
const CLAIMS_DIR_MODE = 0o700;
// A stale lock is taken over at most this many times before the operation is refused.
const CLAIM_TAKEOVER_ATTEMPTS = 3;
// Waiting for a held claim polls with exponential backoff from 25ms to a 250ms cap (plus jitter),
// bounded by the caller's own deadline. A fixed short poll would mean a synced temp write per
// iteration against a live holder.
const POLL_INITIAL_MS = 25;
const POLL_MAX_MS = 250;

// The owner recorded in the lock file. The start time is kept as its decimal text, as the file stores it.
interface ClaimOwner {
  readonly schema: typeof CLAIM_SCHEMA;
  readonly pid: number;
  readonly startTicks: string;
  readonly bootId: string;
  readonly worktreeId: string;
}

// Untrusted JSON read from disk. Each field is checked with typeof before it is used.
interface RawClaimOwner {
  readonly schema?: unknown;
  readonly pid?: unknown;
  readonly startTicks?: unknown;
  readonly bootId?: unknown;
  readonly worktreeId?: unknown;
}

export interface WorktreeClaimOptions {
  // The caller's own wait budget in milliseconds. Zero (the default) means refuse
  // LOCK_CONFLICT immediately when held. A wait that expires is LOCK_CONFLICT.
  readonly waitMs?: number;
}

export interface WorktreeClaimHandle {
  readonly lockPath: string;
  readonly worktreeId: string;
  // The release never throws: an absent lock is already released, and any other failure
  // is swallowed, so a claim release is safe in a finally. Nothing is thrown from a finally.
  release(): void;
}

export type WorktreeClaimAttempt =
  | { readonly status: "acquired"; readonly handle: WorktreeClaimHandle }
  | { readonly status: "held" };

// The claims directory under the state directory, outside every worktree root.
export function claimsDirOf(stateDir: string): string {
  return join(stateDir, "worktree-claims");
}

// The lock path of one worktree id. An id outside the safe set is SCHEMA_INVALID.
export function claimLockPathOf(stateDir: string, worktreeId: string): string {
  if (!WORKTREE_ID_PATTERN.test(worktreeId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return join(claimsDirOf(stateDir), `${worktreeId}.lock`);
}

// Tries once to claim the worktree: publishes when the lock is free, takes over a
// provably-gone owner, and reports held when a live owner holds it. No waiting. A
// malformed lock file throws LOCK_CONFLICT and is never taken over.
export function tryAcquireWorktreeClaim(
  stateDir: string,
  worktreeId: string,
): WorktreeClaimAttempt {
  const lockPath = claimLockPathOf(stateDir, worktreeId);
  const claimsDir = claimsDirOf(stateDir);
  mkdirSync(claimsDir, { mode: CLAIMS_DIR_MODE, recursive: true });
  let takeovers = 0;
  for (;;) {
    if (publishClaim(claimsDir, lockPath, worktreeId)) {
      return { status: "acquired", handle: makeHandle(lockPath, worktreeId) };
    }
    if (!takeOverIfGone(lockPath)) {
      return { status: "held" };
    }
    takeovers += 1;
    if (takeovers >= CLAIM_TAKEOVER_ATTEMPTS) {
      throw makeRealmError("LOCK_CONFLICT");
    }
  }
}

// Claims the worktree or refuses. With no wait budget the refusal is immediate
// LOCK_CONFLICT when held; otherwise it stats the lock and polls with backoff until the
// deadline, then refuses LOCK_CONFLICT. A malformed lock file throws LOCK_CONFLICT.
export async function acquireWorktreeClaim(
  stateDir: string,
  worktreeId: string,
  options: WorktreeClaimOptions = {},
): Promise<WorktreeClaimHandle> {
  const waitMs = Math.max(0, options.waitMs ?? 0);
  const lockPath = claimLockPathOf(stateDir, worktreeId);
  const claimsDir = claimsDirOf(stateDir);
  mkdirSync(claimsDir, { mode: CLAIMS_DIR_MODE, recursive: true });
  const deadline = Date.now() + waitMs;
  // The synced temp file is prepared once, before the loop, and reused for every link attempt.
  // While a live owner holds the lock no iteration writes or syncs a temp file; it only stats
  // the lock (see probeClaimLock) and sleeps with backoff. The temp name is removed on every
  // exit below, including takeover and refusal paths.
  const tempPath = join(claimsDir, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
  let published = false;
  let failure: unknown;
  let failed = false;
  try {
    writeOwnerFile(tempPath, ownerRecordText(worktreeId));
    let takeovers = 0;
    let pollAttempt = 0;
    const cache: { current: CachedLockProbe | undefined } = { current: undefined };
    for (;;) {
      const probe = probeClaimLock(lockPath, cache);
      if (probe === "gone") {
        if (cache.current !== undefined) {
          removeSeenLock(lockPath, cache.current.key.ino);
        }
        cache.current = undefined;
        takeovers += 1;
        if (takeovers >= CLAIM_TAKEOVER_ATTEMPTS) {
          throw makeRealmError("LOCK_CONFLICT");
        }
        continue;
      }
      if (probe === "absent") {
        if (linkLock(tempPath, lockPath)) {
          published = true;
          break;
        }
        // Another claimant published between the stat and the link. Re-probe from scratch.
        cache.current = undefined;
      }
      // A live owner holds the lock (or one just appeared): wait within the caller's budget.
      if (Date.now() >= deadline) {
        throw makeRealmError("LOCK_CONFLICT");
      }
      const delayMs = Math.min(pollDelayMs(pollAttempt), deadline - Date.now());
      pollAttempt += 1;
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      setTimeout(resolve, delayMs);
      await promise;
    }
  } catch (error) {
    failure = error;
    failed = true;
  }
  const cleanup = removeTempFile(tempPath);
  if (published) {
    if (cleanup !== undefined) {
      releaseWorktreeClaim(lockPath);
      throw cleanup;
    }
    return makeHandle(lockPath, worktreeId);
  }
  if (failed) {
    throw failure;
  }
  if (cleanup !== undefined) {
    throw cleanup;
  }
  throw makeRealmError("LOCK_CONFLICT");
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
  readonly gone: boolean;
}

// Stats the lock first. Only when that stat changes from the cached probe does it re-run the full
// read (readLockFile) and owner checks (parseOwner, ownerProvablyGone with its proc reads); an
// unchanged stat reuses the cached verdict, so polling a live holder costs one lstat per poll.
// "absent" is ENOENT. A lock that is not a regular file is LOCK_CONFLICT, never taken over.
function probeClaimLock(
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
    return cached.gone ? "gone" : "live";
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
  cache.current = { key, gone };
  return gone ? "gone" : "live";
}

// Exponential backoff for waiting on a held claim: 25ms doubling to a 250ms cap, plus up to 20%
// jitter so concurrent waiters do not poll in lockstep.
function pollDelayMs(attempt: number): number {
  const base = Math.min(POLL_MAX_MS, POLL_INITIAL_MS * 2 ** attempt);
  return base + Math.floor(Math.random() * base * 0.2);
}

function makeHandle(lockPath: string, worktreeId: string): WorktreeClaimHandle {
  return {
    lockPath,
    worktreeId,
    release: () => {
      releaseWorktreeClaim(lockPath);
    },
  };
}

// Publishes the owner record at lockPath. Returns false when a lock already exists. The
// temporary name is removed on every path. A temporary name that cannot be removed refuses
// the acquisition with CLEANUP_FAILED; a lock this call published is released first, so a
// refused acquisition holds no lock.
function publishClaim(claimsDir: string, lockPath: string, worktreeId: string): boolean {
  const tempPath = join(claimsDir, `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
  writeOwnerFile(tempPath, ownerRecordText(worktreeId));
  const published = linkLock(tempPath, lockPath);
  const cleanup = removeTempFile(tempPath);
  if (cleanup !== undefined) {
    if (published) {
      releaseWorktreeClaim(lockPath);
    }
    throw cleanup;
  }
  return published;
}

function ownerRecordText(worktreeId: string): string {
  const bootId = currentBootId() ?? "";
  const record: ClaimOwner = {
    schema: CLAIM_SCHEMA,
    pid: process.pid,
    startTicks: String(startTicksOf(process.pid) ?? 0),
    bootId,
    worktreeId,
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

// The temporary name is removed once the lock is published or refused. An absent name is
// already removed. A name that cannot be removed is returned as CLEANUP_FAILED, and
// publishClaim refuses the acquisition on it.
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

// Removes an existing lock only when its owner is provably gone. Returns true when the
// lock is gone (absent, or taken over); false while a live or unprovable owner holds it,
// so the caller keeps polling until its wait budget expires. A malformed owner record
// throws LOCK_CONFLICT and is never taken over.
function takeOverIfGone(lockPath: string): boolean {
  // The inode is taken before the owner is read, so a lock published after the read is never the one removed.
  const seen = lstatSync(lockPath, { throwIfNoEntry: false });
  const text = readLockFile(lockPath);
  if (seen === undefined || text === undefined) {
    return true;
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

// Reads the lock file through openVerified, on the real path of the lock. Returns
// undefined when the lock is absent, which is the meaning of ENOENT. A lock that is not
// a regular file, or that cannot be verified or read, is LOCK_CONFLICT. openVerified
// refuses a FIFO without blocking on it, so a FIFO at the lock path is refused rather
// than hanging the open.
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

// The owner is provably gone when its boot differs, its pid is not alive, or its start
// time differs (the pid was reused). A live process whose start time cannot be read is
// unprovable, so it counts as live.
function ownerProvablyGone(owner: ClaimOwner): boolean {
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

// Whether the pid names a live process. ESRCH proves it gone, and EPERM means it exists
// under another user. Any other failure leaves the owner unproven, so it counts as live.
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) !== "ESRCH";
  }
}

function parseOwner(text: string): ClaimOwner | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const owner = raw as RawClaimOwner;
  if (owner.schema !== CLAIM_SCHEMA) {
    return undefined;
  }
  if (typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid)) {
    return undefined;
  }
  if (typeof owner.startTicks !== "string") {
    return undefined;
  }
  if (typeof owner.bootId !== "string" || typeof owner.worktreeId !== "string") {
    return undefined;
  }
  return {
    schema: CLAIM_SCHEMA,
    pid: owner.pid,
    startTicks: owner.startTicks,
    bootId: owner.bootId,
    worktreeId: owner.worktreeId,
  };
}

// Refuses LOCK_CONFLICT when the worktree's claim lock is held (or was replaced) by another
// owner. An absent lock is left to the caller: a session whose claim was never published is
// not a takeover. The current process is the owner when pid, start time and boot id match.
export function assertWorktreeClaimNotTakenOver(stateDir: string, worktreeId: string): void {
  const text = readLockFile(claimLockPathOf(stateDir, worktreeId));
  if (text === undefined) {
    return;
  }
  const owner = parseOwner(text);
  if (owner === undefined) {
    throw makeRealmError("LOCK_CONFLICT");
  }
  const bootId = currentBootId() ?? "";
  const startTicks = String(startTicksOf(process.pid) ?? 0);
  if (owner.pid !== process.pid || owner.startTicks !== startTicks || owner.bootId !== bootId) {
    throw makeRealmError("LOCK_CONFLICT");
  }
}

// Releases the claim lock file. Never throws: an absent file is already released, and any
// other removal failure is swallowed, so release is idempotent and safe in a finally.
export function releaseWorktreeClaim(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // Absent or unremovable: the release is a no-op either way.
  }
}
