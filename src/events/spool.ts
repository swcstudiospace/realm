// The built-in events sink (Realm 20, E19): an append-only JSONL spool under the state directory that Substrate or Core
// tails. <stateDir>/events/events.jsonl holds the newest envelopes; when a line would pass half the spool cap the file is
// renamed to events.jsonl.1 (replacing it) and a fresh file starts, so at most two files exist and the retained bytes never
// pass the cap (it reuses the audited, O_NOFOLLOW, 0600, rotating file sink of src/observe/log-file.ts). The directory is
// 0700. Nothing leaves the host: the spool adds no network egress, and Realm never writes into a Substrate path.
//
// Sequence numbers. Each session's seq is monotonic and survives a restart: the next number is reserved and persisted in
// seq.json (0600, replaced atomically) BEFORE the line is appended, so a crash between the two leaves a gap, never a repeat.
// A missing or corrupt seq.json is rebuilt from the maximum seq found in the retained spool files. The reservation and the
// append run under a short directory lock (mkdir is atomic), so the daemon and a CLI process that emits (the pre-flight
// receipt event) never interleave a reservation. A lock not taken within its bound fails the delivery (counted, never
// blocking a tool call); a lock older than its stale bound is taken over.

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFileSink } from "../observe/log-file.js";
import { buildEnvelope, isEventScope, MAX_ENVELOPE_BYTES, parseEventLine, serializeEnvelope, type EventDraft, type EventEnvelope } from "./envelope.js";
import type { EventSink, SinkFailure, SinkResult } from "./sink.js";

export const SPOOL_FILE = "events.jsonl";
export const SPOOL_ROTATED_FILE = "events.jsonl.1";
export const SEQ_FILE = "seq.json";
export const HEALTH_FILE = "health.json";
const LOCK_DIR = ".lock";

// The retained-bytes cap of the spool (both files together) and its floor: the cap must hold at least four whole envelopes.
const DEFAULT_SPOOL_MAX_BYTES = 8 * 1024 * 1024;
const MIN_SPOOL_MAX_BYTES = 4 * MAX_ENVELOPE_BYTES;
// The most sessions the sequence state tracks. Session ids are one per workspace, so this bounds honest use; a session past
// it is dropped with the capacity failure rather than restarting a counter.
const MAX_TRACKED_SESSIONS = 4096;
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
  // Closes the append descriptor. The next delivery reopens it.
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

function parseSeqState(text: string): Map<string, number> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const seqs = new Map<string, number>();
  for (const [scope, seq] of Object.entries(value)) {
    if (!isEventScope(scope) || typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      return undefined;
    }
    seqs.set(scope, seq);
  }
  return seqs;
}

// The highest seq of each session in the retained spool files: the recovery of a missing or corrupt seq.json.
function recoverSeqs(dir: string): Map<string, number> {
  const seqs = new Map<string, number>();
  for (const file of [SPOOL_ROTATED_FILE, SPOOL_FILE]) {
    const text = readIfPresent(join(dir, file));
    for (const line of text === undefined ? [] : text.split("\n")) {
      const parsed = line === "" ? undefined : parseEventLine(line);
      if (parsed?.kind === "event" && parsed.envelope.seq > (seqs.get(parsed.envelope.sessionId) ?? 0)) {
        seqs.set(parsed.envelope.sessionId, parsed.envelope.seq);
      }
    }
  }
  return seqs;
}

// Creates the spool sink over a directory (created 0700 on the first delivery).
export function createSpoolSink(options: SpoolSinkOptions): SpoolSink {
  const dir = options.dir;
  const cap = Math.max(options.maxBytes ?? DEFAULT_SPOOL_MAX_BYTES, MIN_SPOOL_MAX_BYTES);
  const lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  const lockPath = join(dir, LOCK_DIR);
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

  // Takes the sequence lock: mkdir is atomic, so exactly one process holds it. Returns the release. A lock held past its stale
  // bound is taken over; a lock not obtained within lockWaitMs fails the delivery. The removals use force, so a lock another
  // process already took over is not an error.
  const acquire = (): (() => void) => {
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      try {
        mkdirSync(lockPath, { mode: 0o700 });
        return () => {
          rmSync(lockPath, { recursive: true, force: true });
        };
      } catch (error: unknown) {
        if (errnoCode(error) !== "EEXIST") {
          throw new SpoolFailure("lock");
        }
      }
      const held = statSync(lockPath, { throwIfNoEntry: false });
      if (held === undefined) {
        continue;
      }
      if (Date.now() - held.mtimeMs > lockStaleMs) {
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new SpoolFailure("lock");
      }
      sleepSync(2);
    }
  };

  const loadSeqs = (): Map<string, number> => {
    try {
      const text = readIfPresent(seqPath);
      const parsed = text === undefined ? undefined : parseSeqState(text);
      return parsed ?? recoverSeqs(dir);
    } catch {
      throw new SpoolFailure("seq");
    }
  };

  const persistSeqs = (seqs: ReadonlyMap<string, number>): void => {
    const temporary = `${seqPath}.tmp`;
    try {
      rmSync(temporary, { force: true });
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(seqs)), { mode: 0o600, flag: "wx" });
      renameSync(temporary, seqPath);
    } catch {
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
        const release = acquire();
        try {
          const seqs = loadSeqs();
          const previous = seqs.get(draft.sessionId);
          if (previous === undefined && seqs.size >= MAX_TRACKED_SESSIONS) {
            throw new SpoolFailure("capacity");
          }
          const seq = (previous ?? 0) + 1;
          seqs.set(draft.sessionId, seq);
          persistSeqs(seqs);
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
          release();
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

const FAILURES: readonly string[] = ["dir", "lock", "seq", "capacity", "build", "write"];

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
  return {
    schema: 1,
    droppedTotal: dropped,
    ...(typeof lastDropAt === "string" ? { lastDropAt } : {}),
    ...(typeof category === "string" && FAILURES.includes(category) ? { lastDropCategory: category as SinkFailure } : {}),
    ...(typeof lastOkAt === "string" ? { lastOkAt } : {}),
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
