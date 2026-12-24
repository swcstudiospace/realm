// checkpoint id to one Realm snapshot id, plus the graph/tenancy context the
// host supplied. The single source of truth is `pairs.jsonl` inside one
// session's checkpoint directory: the lookup enumerates every session's file
// and answers by graph id, substrate id or realm id with ages. The session
// record is never duplicated (D81-1).
//
// Both insertion orders converge on `recordPair` (D81-2): substrate-first
// from the snapshot seam, realm-first imperative. Ids are SAFE_ID on write.
// A torn line (an append that never completed, so it does not parse) is
// skipped and reported; a complete line that parses but is not a valid pair
// is SCHEMA_INVALID, never silently dropped. An append starts on a new line
// and is synced.

import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { syncDirectory } from "../fs/atomic-write.js";
import { appendAudit } from "../audit/log.js";
import type { AuditTenancy } from "../audit/log.js";
import { checkpointsDirOf, checkpointSessionDirOf, isSessionId } from "./paths.js";

// Which system's checkpoint existed first.
export type PairOrder = "substrate-first" | "realm-first";

// The pair as supplied by the host.
export interface CheckpointPairInput {
  readonly substrateCheckpointId: string;
  readonly realmSnapshotId: string;
  readonly order: PairOrder;
  readonly graphId?: string;
  readonly tenancy?: AuditTenancy;
}

// One line of pairs.jsonl.
export interface PairRecord extends CheckpointPairInput {
  readonly sessionId: string;
  readonly createdAtMs: number;
}

// The recorded pair with its age, as the lookup returns it.
export interface PairLookup extends PairRecord {
  readonly ageMs: number;
}

// One directed value: the lookup query. At least one selector is required.
export interface PairQuery {
  readonly graphId?: string;
  readonly substrateCheckpointId?: string;
  readonly realmSnapshotId?: string;
}

const PAIRS_FILE = "pairs.jsonl";
const ORDERS: readonly PairOrder[] = Object.freeze(["substrate-first", "realm-first"]);

function safeId(value: string): boolean {
  return isSessionId(value);
}

function validPair(input: CheckpointPairInput): boolean {
  if (!safeId(input.substrateCheckpointId) || !safeId(input.realmSnapshotId)) {
    return false;
  }
  if (!ORDERS.includes(input.order)) {
    return false;
  }
  if (input.graphId !== undefined && !safeId(input.graphId)) {
    return false;
  }
  return true;
}

// Record one pair in the session's pairs.jsonl, with the supplied order. It
// writes an audit line naming both ids (ids only, never content).
export function recordPair(stateDir: string, sessionId: string, pair: CheckpointPairInput): PairRecord {
  if (!safeId(sessionId) || !validPair(pair)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const record: PairRecord = { ...pair, sessionId, createdAtMs: Date.now() };
  const dir = checkpointSessionDirOf(stateDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, PAIRS_FILE);
  appendLine(dir, path, JSON.stringify(record));
  appendAudit(stateDir, {
    sessionId,
    ...(record.graphId === undefined ? {} : { graphId: record.graphId }),
    ...(record.tenancy === undefined ? {} : { tenancy: record.tenancy }),
    tool: "checkpoint.pair",
    outcome: "ok",
    phase: "result",
  });
  return record;
}

// Appends one synced line. A file whose last append was torn gets a newline first, so the new record is a line of its own.
function appendLine(dir: string, path: string, line: string): void {
  const fd = openSync(path, "a+", 0o600);
  let created: boolean;
  try {
    // Re-check against a second stat: a concurrent append between the first stat and the read must not make the torn
    // verdict stale, and a read past a concurrent truncation (0 bytes at size-1) counts as torn, never as clean.
    let torn = false;
    for (;;) {
      const { size } = fstatSync(fd);
      created = size === 0;
      const last = Buffer.alloc(1);
      const read = size > 0 ? readSync(fd, last, 0, 1, size - 1) : 0;
      if (fstatSync(fd).size === size) {
        torn = size > 0 && (read === 0 || last[0] !== 0x0a);
        break;
      }
    }
    writeFileSync(fd, `${torn ? "\n" : ""}${line}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) {
    syncDirectory(dir);
  }
}

// Told how many lines of one session's file could not be read as pairs.
export type DamagedPairs = (sessionId: string, lines: number) => void;

const reportDamaged: DamagedPairs = (sessionId, lines) => {
  process.stderr.write(`realm: ${String(lines)} unreadable checkpoint pair line(s) skipped for session ${sessionId}\n`);
};

function parseLine(line: string): PairRecord {
  const raw: unknown = JSON.parse(line);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const r = raw as Record<string, unknown>;
  const pair: CheckpointPairInput = {
    ...(typeof r["substrateCheckpointId"] === "string" ? { substrateCheckpointId: r["substrateCheckpointId"] } : { substrateCheckpointId: "" }),
    ...(typeof r["realmSnapshotId"] === "string" ? { realmSnapshotId: r["realmSnapshotId"] } : { realmSnapshotId: "" }),
    ...(r["order"] === "substrate-first" || r["order"] === "realm-first" ? { order: r["order"] } : { order: "substrate-first" }),
    ...(typeof r["graphId"] === "string" ? { graphId: r["graphId"] } : {}),
    ...(r["tenancy"] !== undefined ? { tenancy: r["tenancy"] as AuditTenancy } : {}),
  };
  const sessionId = r["sessionId"] as string;
  const createdAtMs = r["createdAtMs"] as number;
  if (!safeId(sessionId) || typeof createdAtMs !== "number" || !validPair(pair)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { ...pair, sessionId, createdAtMs };
}

// Every readable pair recorded for one session, oldest first.
export function readPairs(stateDir: string, sessionId: string, onDamaged: DamagedPairs = reportDamaged): readonly PairRecord[] {
  if (!safeId(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const path = join(checkpointSessionDirOf(stateDir, sessionId), PAIRS_FILE);
  if (!existsSync(path)) {
    return [];
  }
  const text = readFileSync(path, "utf8");
  const pairs: PairRecord[] = [];
  let damaged = 0;
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    try {
      JSON.parse(line);
    } catch {
      damaged += 1;
      continue;
    }
    pairs.push(parseLine(line));
  }
  if (damaged > 0) {
    onDamaged(sessionId, damaged);
  }
  return pairs;
}

// The complete pair set answering one query, with ages. Sessions are
// enumerated from the checkpoints directory in name order.
export function lookupPairs(stateDir: string, query: PairQuery, onDamaged: DamagedPairs = reportDamaged): readonly PairLookup[] {
  if (query.graphId === undefined && query.substrateCheckpointId === undefined && query.realmSnapshotId === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const now = Date.now();
  const out: PairLookup[] = [];
  const dir = checkpointsDirOf(stateDir);
  let names: readonly string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  for (const name of names) {
    if (!isSessionId(name)) {
      continue;
    }
    for (const record of readPairs(stateDir, name, onDamaged)) {
      const matches =
        (query.graphId !== undefined && record.graphId === query.graphId) ||
        (query.substrateCheckpointId !== undefined && record.substrateCheckpointId === query.substrateCheckpointId) ||
        (query.realmSnapshotId !== undefined && record.realmSnapshotId === query.realmSnapshotId);
      if (matches) {
        out.push({ ...record, ageMs: Math.max(0, now - record.createdAtMs) });
      }
    }
  }
  return out;
}
