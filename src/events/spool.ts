// The built-in events sink (Realm 20, E19): an append-only JSONL spool under the state directory that Substrate or Core
// tails. <stateDir>/events/events.jsonl holds the newest envelopes; when a line would pass half the spool cap the file is
// renamed to events.jsonl.1 (replacing it) and a fresh file starts, so at most two files exist and the retained bytes never
// pass the cap (it reuses the audited, O_NOFOLLOW, 0600, rotating file sink of src/observe/log-file.ts). The directory is
// 0700. Nothing leaves the host: the spool adds no network egress, and Realm never writes into a Substrate path.
//
// Sequence numbers. Each session's seq is monotonic and survives a restart: the next number is reserved and persisted in
// seq.json (0600, fsynced, replaced atomically) BEFORE the line is appended, so a crash between the two leaves a gap, never a
// repeat. seq.json also records a high-water mark (`_floor`): the highest seq of any scope it has evicted. A scope the state
// does not track starts above that mark, so evicting a scope (the state is bounded: past MAX_TRACKED_SESSIONS the lowest-seq
// scopes, which are the one-shot clean-room ids, are evicted) can never make its counter repeat. A missing or corrupt seq.json
// is rebuilt from the retained spool files, with the highest retained seq as the mark.
// The reservation and the append run under a short lock file (created whole with a link, so it never exists empty). The lock
// carries its owner's token (pid and nonce): a lock is taken over only when its holder's process is gone (or, as a last resort,
// after a hard bound), a holder checks it still owns the lock before it persists the reservation, and only the owner removes
// it, so a stalled holder can neither be stolen from while alive nor remove a successor's lock. A lock not taken within its
// bound fails the delivery (counted, never blocking a tool call). The append descriptor is opened and closed inside that
// lock on every delivery: other processes append to and rotate the same files, so a kept descriptor or size goes stale.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createFileSink } from "../observe/log-file.js";
import { buildEnvelope, isEventScope, MAX_ENVELOPE_BYTES, parseEventLine, serializeEnvelope, type EventDraft, type EventEnvelope } from "./envelope.js";
import type { EventSink, SinkFailure, SinkResult } from "./sink.js";

export const SPOOL_FILE = "events.jsonl";
export const SPOOL_ROTATED_FILE = "events.jsonl.1";
export const SEQ_FILE = "seq.json";
export const HEALTH_FILE = "health.json";
const LOCK_FILE = ".seq.lock";

// The retained-bytes cap of the spool (both files together) and its floor: the cap must hold at least four whole envelopes.
const DEFAULT_SPOOL_MAX_BYTES = 8 * 1024 * 1024;
const MIN_SPOOL_MAX_BYTES = 4 * MAX_ENVELOPE_BYTES;
// The most scopes the sequence state tracks, and what it is pruned to when a new scope arrives at the bound. Session ids are one
// per workspace, but a clean room mints a one-shot id per run, so the state is pruned, never refused: the lowest-seq scopes go
// and the high-water mark moves up to the highest seq evicted. The bound also caps the per-delivery rewrite of seq.json.
const MAX_TRACKED_SESSIONS = 1024;
const PRUNE_TO_SESSIONS = 768;
// The reserved key of seq.json that holds the high-water mark. It is not a valid scope (a scope starts with a letter or digit).
const FLOOR_KEY = "_floor";
// A lock whose holder's process is alive is taken over only after this many stale bounds (a holder stalled that long is gone).
const LOCK_HARD_STALE_FACTOR = 30;
const LOCK_WAIT_MS = 250;
const LOCK_STALE_MS = 2_000;
// The most a reader will load from one spool file. The writer keeps each file under half the cap, so a larger file is not ours.
const MAX_READ_BYTES = 64 * 1024 * 1024;

// The events directory of a state directory.
export function eventsDirOf(stateDir: string): string {
  return join(stateDir, "events");
}

export interface SpoolSinkOptions {
  readonly dir: string;
  // The retained-bytes cap. Defaults to DEFAULT_SPOOL_MAX_BYTES; below MIN_SPOOL_MAX_BYTES it is raised to the floor.
  readonly maxBytes?: number;
  // The bound on taking the sequence lock, and the age past which a lock is taken over. Test seams.
  readonly lockWaitMs?: number;
  readonly lockStaleMs?: number;
}

export interface SpoolSink extends EventSink {
  // Closes the append descriptor. Every delivery already closes its own, so none is held between deliveries.
  close(): void;
}

class SpoolFailure extends Error {
  readonly category: SinkFailure;

  constructor(category: SinkFailure) {
    super(`events spool failure: ${category}`);
    this.name = "SpoolFailure";
    this.category = category;
  }
}

function errnoCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Reads a whole file, or undefined when it does not exist. Any other failure is thrown to the caller's stage.
function readIfPresent(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_READ_BYTES) {
      throw new SpoolFailure("seq");
    }
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// The sequence state: the next seq of each tracked scope, and the high-water mark of every scope no longer tracked.
interface SeqState {
  floor: number;
  readonly seqs: Map<string, number>;
}

function parseSeqState(text: string): SeqState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const state: SeqState = { floor: 0, seqs: new Map<string, number>() };
  for (const [scope, seq] of Object.entries(value)) {
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      return undefined;
    }
    if (scope === FLOOR_KEY) {
      state.floor = seq;
    } else if (isEventScope(scope)) {
      state.seqs.set(scope, seq);
    } else {
      return undefined;
    }
  }
  return state;
}

// The highest seq of each session in the retained spool files: the recovery of a missing or corrupt seq.json. The highest seq
// of all becomes the high-water mark, so a scope whose events were rotated out does not restart below what was retained.
function recoverSeqs(dir: string): SeqState {
  const state: SeqState = { floor: 0, seqs: new Map<string, number>() };
  for (const file of [SPOOL_ROTATED_FILE, SPOOL_FILE]) {
    const text = readIfPresent(join(dir, file));
    for (const line of text === undefined ? [] : text.split("\n")) {
      const parsed = line === "" ? undefined : parseEventLine(line);
      if (parsed?.kind === "event" && parsed.envelope.seq > (state.seqs.get(parsed.envelope.sessionId) ?? 0)) {
        state.seqs.set(parsed.envelope.sessionId, parsed.envelope.seq);
      }
    }
  }
  for (const seq of state.seqs.values()) {
    state.floor = Math.max(state.floor, seq);
  }
  return state;
}

// Evicts the lowest-seq scopes down to PRUNE_TO_SESSIONS and raises the high-water mark to the highest seq evicted, so an evicted
// scope that returns continues above where it stopped. The lowest seqs are the short-lived scopes (clean rooms), not a session.
function pruneSeqState(state: SeqState): void {
  const ordered = [...state.seqs].sort((a, b) => a[1] - b[1]);
  for (const [scope, seq] of ordered.slice(0, Math.max(0, ordered.length - PRUNE_TO_SESSIONS))) {
    state.seqs.delete(scope);
    state.floor = Math.max(state.floor, seq);
  }
}

// Links a file to a new path; false when the path is taken or the link cannot be made.
function tryLink(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch {
    return false;
  }
}

// The pid of the holder a lock token names, or undefined when the token is not ours.
function holderPid(token: string): number | undefined {
  const pid = Number(token.split(":")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

// True when the process that took a lock is gone. This process counts as gone: its critical section is synchronous and always
// releases, so a lock of this pid that no stack holds is orphaned. A process we may not signal (EPERM) is alive.
function holderGone(token: string): boolean {
  const pid = holderPid(token);
  if (pid === undefined || pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    return errnoCode(error) === "ESRCH";
  }
}

// Creates the spool sink over a directory (created 0700 on the first delivery).
export function createSpoolSink(options: SpoolSinkOptions): SpoolSink {
  const dir = options.dir;
  const cap = Math.max(options.maxBytes ?? DEFAULT_SPOOL_MAX_BYTES, MIN_SPOOL_MAX_BYTES);
  const lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  const lockPath = join(dir, LOCK_FILE);
  const seqPath = join(dir, SEQ_FILE);
  const file = createFileSink({ path: join(dir, SPOOL_FILE), maxBytes: Math.floor(cap / 2) });

  const ensureDir = (): void => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) {
        throw new SpoolFailure("dir");
      }
      chmodSync(dir, 0o700);
    } catch (error: unknown) {
      throw error instanceof SpoolFailure ? error : new SpoolFailure("dir");
    }
  };

  // The token a lock file holds, or undefined when there is no lock.
  const lockToken = (): string | undefined => {
    try {
      return readFileSync(lockPath, "utf8");
    } catch (error: unknown) {
      if (errnoCode(error) === "ENOENT") {
        return undefined;
      }
      throw new SpoolFailure("lock");
    }
  };

  // Removes the lock only if it still holds the expected token. The lock is moved aside first (rename is atomic), so a successor's
  // lock that appeared in the meantime is never read as ours and removed: a moved lock that does not match is put back. Returns
  // whether the expected lock was removed. A failure to move the lock leaves it for the stale takeover.
  const removeLockIf = (expected: string): boolean => {
    const moved = join(dir, `${LOCK_FILE}.moved.${randomBytes(6).toString("hex")}`);
    try {
      renameSync(lockPath, moved);
    } catch {
      return false;
    }
    let content: string | undefined;
    try {
      content = readFileSync(moved, "utf8");
    } catch {
      content = undefined;
    }
    const displaced = content !== expected && !tryLink(moved, lockPath);
    rmSync(moved, { force: true });
    if (displaced) {
      // This was another holder's lock and a third process took the path before it could be put back: that holder has lost its
      // lock. Its ownership check fails its own delivery, and this delivery fails too ("lock", counted and logged as dropped by
      // the emitter), so the loss is explicit on both sides rather than a lock that silently vanished.
      throw new SpoolFailure("lock");
    }
    return content === expected;
  };

  // Takes the sequence lock. The lock file is created whole (token written to a private file, then linked into place), so it never
  // exists empty and exactly one process holds it. Returns the token. A lock whose holder is gone and whose age passes the stale
  // bound is taken over; a lock held by a live process is taken over only past the hard bound; a lock not obtained within
  // lockWaitMs fails the delivery.
  const acquire = (): string => {
    const token = `${String(process.pid)}:${randomBytes(8).toString("hex")}`;
    const candidate = join(dir, `${LOCK_FILE}.${token.replace(":", "-")}`);
    try {
      writeFileSync(candidate, token, { mode: 0o600, flag: "wx" });
    } catch {
      throw new SpoolFailure("lock");
    }
    try {
      const deadline = Date.now() + lockWaitMs;
      for (;;) {
        // Checked before anything that can `continue`, so no lock state keeps this loop past its bound.
        if (Date.now() > deadline) {
          throw new SpoolFailure("lock");
        }
        try {
          linkSync(candidate, lockPath);
          return token;
        } catch (error: unknown) {
          if (errnoCode(error) !== "EEXIST") {
            throw new SpoolFailure("lock");
          }
        }
        const observed = lockToken();
        const held = statSync(lockPath, { throwIfNoEntry: false });
        if (observed === undefined || held === undefined) {
          continue;
        }
        const age = Date.now() - held.mtimeMs;
        if (age > lockStaleMs && (holderGone(observed) || age > lockStaleMs * LOCK_HARD_STALE_FACTOR)) {
          removeLockIf(observed);
          continue;
        }
        sleepSync(2);
      }
    } finally {
      rmSync(candidate, { force: true });
    }
  };

  const loadSeqs = (): SeqState => {
    try {
      const text = readIfPresent(seqPath);
      const parsed = text === undefined ? undefined : parseSeqState(text);
      return parsed ?? recoverSeqs(dir);
    } catch {
      throw new SpoolFailure("seq");
    }
  };

  // Writes the state durably: a private temporary file, fsynced, then renamed over seq.json.
  const persistSeqs = (state: SeqState): void => {
    const temporary = `${seqPath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const body = JSON.stringify({ ...Object.fromEntries(state.seqs), ...(state.floor > 0 ? { [FLOOR_KEY]: state.floor } : {}) });
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeSync(fd, body);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, seqPath);
    } catch {
      rmSync(temporary, { force: true });
      throw new SpoolFailure("seq");
    }
  };

  return {
    deliver(draft: EventDraft): SinkResult {
      try {
        // A malformed draft is refused before anything is reserved or created, so it can never leave a sequence entry behind.
        try {
          buildEnvelope(draft, 1);
        } catch {
          throw new SpoolFailure("build");
        }
        ensureDir();
        const token = acquire();
        try {
          const state = loadSeqs();
          const previous = state.seqs.get(draft.sessionId);
          if (previous === undefined && state.seqs.size >= MAX_TRACKED_SESSIONS) {
            pruneSeqState(state);
          }
          const seq = (previous ?? state.floor) + 1;
          state.seqs.set(draft.sessionId, seq);
          // A holder that was stalled past the takeover bound finds its lock gone here and persists nothing.
          if (lockToken() !== token) {
            throw new SpoolFailure("lock");
          }
          persistSeqs(state);
          let envelope: EventEnvelope;
          try {
            envelope = buildEnvelope(draft, seq);
          } catch {
            throw new SpoolFailure("build");
          }
          if (!file.write(serializeEnvelope(envelope))) {
            throw new SpoolFailure("write");
          }
          return { ok: true, envelope };
        } finally {
          // Closed before the lock is released: the next delivery reopens the live file and reads its size again.
          file.close();
          removeLockIf(token);
        }
      } catch (error: unknown) {
        return { ok: false, category: error instanceof SpoolFailure ? error.category : "write" };
      }
    },
    close(): void {
      file.close();
    },
  };
}

// ---- Reading ---------------------------------------------------------------

export interface SpoolReadOptions {
  // Only events whose seq is greater than this (per session). Absent: every retained event.
  readonly sinceSeq?: number;
  // Only the events of this session scope.
  readonly sessionId?: string;
}

export interface SpoolReading {
  // The retained events in append order, deduplicated on eventId.
  readonly events: readonly EventEnvelope[];
  // Lines of a newer schema version that this reader skipped, and lines that were not envelopes.
  readonly unsupported: number;
  readonly invalid: number;
}

// Reads the retained spool: the rotated file, then the live one. A missing spool is an empty reading, never an error. A line
// that is not an envelope (a torn tail after a crash) is counted and skipped; a newer schema version is counted and skipped.
export function readSpool(dir: string, options: SpoolReadOptions = {}): SpoolReading {
  const seen = new Set<string>();
  const events: EventEnvelope[] = [];
  let unsupported = 0;
  let invalid = 0;
  for (const name of [SPOOL_ROTATED_FILE, SPOOL_FILE]) {
    const text = readIfPresent(join(dir, name));
    for (const line of text === undefined ? [] : text.split("\n")) {
      if (line === "") {
        continue;
      }
      const parsed = parseEventLine(line);
      if (parsed.kind === "unsupported") {
        unsupported += 1;
      } else if (parsed.kind === "invalid") {
        invalid += 1;
      } else if (
        !seen.has(parsed.envelope.eventId) &&
        (options.sinceSeq === undefined || parsed.envelope.seq > options.sinceSeq) &&
        (options.sessionId === undefined || parsed.envelope.sessionId === options.sessionId)
      ) {
        seen.add(parsed.envelope.eventId);
        events.push(parsed.envelope);
      }
    }
  }
  return { events, unsupported, invalid };
}

// ---- Health ----------------------------------------------------------------

// What the emitter records of its own deliveries so a doctor run, in another process, can see a failing spool.
export interface SpoolHealth {
  readonly schema: 1;
  readonly droppedTotal: number;
  readonly lastDropAt?: string;
  readonly lastDropCategory?: SinkFailure;
  readonly lastOkAt?: string;
}

const FAILURES: readonly string[] = ["dir", "lock", "seq", "build", "write"];

// When the spool was last written, after a drop that no delivery has been recorded for. Any emitter's append counts: the one
// that dropped may be gone (a restart, a one-command process), so its own lastOkAt may never be written.
function deliveredSince(dir: string, lastDropAt: string, lastOkAt: string | undefined): string | undefined {
  if (lastOkAt !== undefined && lastOkAt >= lastDropAt) {
    return undefined;
  }
  let written: string | undefined;
  try {
    written = statSync(join(dir, SPOOL_FILE), { throwIfNoEntry: false })?.mtime.toISOString();
  } catch {
    return undefined;
  }
  return written !== undefined && written > lastDropAt ? written : undefined;
}

// The recorded health, or undefined when none is recorded (or it is unreadable: the doctor then reports the live probe only).
export function readSpoolHealth(dir: string): SpoolHealth | undefined {
  let value: unknown;
  try {
    const text = readIfPresent(join(dir, HEALTH_FILE));
    value = text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const dropped = record["droppedTotal"];
  const lastDropAt = record["lastDropAt"];
  const category = record["lastDropCategory"];
  const lastOkAt = record["lastOkAt"];
  if (record["schema"] !== 1 || typeof dropped !== "number" || !Number.isInteger(dropped) || dropped < 0) {
    return undefined;
  }
  const recorded = typeof lastOkAt === "string" ? lastOkAt : undefined;
  const ok = typeof lastDropAt === "string" ? (deliveredSince(dir, lastDropAt, recorded) ?? recorded) : recorded;
  return {
    schema: 1,
    droppedTotal: dropped,
    ...(typeof lastDropAt === "string" ? { lastDropAt } : {}),
    ...(typeof category === "string" && FAILURES.includes(category) ? { lastDropCategory: category as SinkFailure } : {}),
    ...(ok === undefined ? {} : { lastOkAt: ok }),
  };
}

// Writes the health record. Returns false when it could not be written (the events directory itself is likely the failure).
export function writeSpoolHealth(dir: string, health: SpoolHealth): boolean {
  const path = join(dir, HEALTH_FILE);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    rmSync(`${path}.tmp`, { force: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(health), { mode: 0o600, flag: "wx" });
    renameSync(`${path}.tmp`, path);
    return true;
  } catch {
    return false;
  }
}
