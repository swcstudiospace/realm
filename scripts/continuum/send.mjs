#!/usr/bin/env node
// Mirrors Realm graph transitions into the estate Graph Phase Continuum.
//
//   node scripts/continuum/send.mjs <state-dir>
//
// The graph event log (<state-dir>/graph-events/<graphId>.jsonl, written by appendEvent) is the outbox. This script
// reads it, keeps a per-worktree cursor in <state-dir>/continuum/cursor.json, and stops a worktree at its first failed
// event so a later run retries it in order. Nothing in the daemon calls it: running it is the opt-in.
//
// Needs node with the xstate package, bendsql, and a python with nats-py. Environment:
//   CONTINUUM_BENDSQL    bendsql binary (default: bendsql on PATH)
//   CONTINUUM_PASS_FILE  Databend password file (default: ~/.continuum/databend-omega.pass)
//   CONTINUUM_PYTHON     python with nats-py (default: python3)
//   CONTINUUM_NATS_URL, CONTINUUM_NATS_TOKEN_FILE, CONTINUUM_NATS_CONF  read by publish.py

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createActor } from "xstate";
import { deriveNodeId, planKernelEvents } from "./mapping.mjs";
import { phaseStateMachine, PHASE_MACHINE_VERSION } from "./phase-state.machine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KERNEL_VERSION = "1.0.0";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const GRAPH_STATES = new Set(["queued", "running", "waiting", "reconciling", "conflicted", "paused", "failed", "completed"]);
const CAUSE_MAX_CHARS = 1024;
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
const validAt = (at) => typeof at === "string" && ISO_AT.test(at) && !Number.isNaN(Date.parse(at));
const RECEIPT_PREFIX = "ledger://receipts/";

// A SQL string literal. Databend reads backslash escapes inside literals, so backslashes are escaped before quotes.
// Control characters are escaped too, so a free-text cause from the graph log can never put a raw newline (or
// other control character) into the --query argument where client-side statement splitting could act on it.
const CONTROL_ESCAPES = { "\0": "\\0", "\b": "\\b", "\f": "\\f", "\v": "\\v", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
// Lone surrogates (e.g. from a "\ud800" escape in the log) mangle when encoded for SQL/argv; replace with U+FFFD.
const replaceLoneSurrogates = (s) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
// Truncate by code point (never split a surrogate pair) and replace controls lit() must reject, so a cosmetic
// cause can never wedge its worktree with a retryable lit() throw on every run.
const sanitizeCause = (s) =>
  replaceLoneSurrogates([...s].slice(0, CAUSE_MAX_CHARS).join("")).replace(/[\u0001-\u0008\u000e-\u001f\u007f]/g, "\uFFFD");
const lit = (value) =>
  `'${replaceLoneSurrogates(String(value ?? ""))
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "''")
    .replace(/[\u0000-\u001f\u007f]/g, (ch) => {
      // Fail closed on controls with no safe Databend escape instead of silently dropping them.
      const escaped = CONTROL_ESCAPES[ch];
      if (escaped === undefined) throw new Error(`unsupported control character U+${ch.codePointAt(0).toString(16).padStart(4, "0")} in SQL literal`);
      return escaped;
    })}'`;
// bendsql CSV-quotes a field that holds quotes.
const unquote = (field) => (field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);

/** Events in one graph log plus malformed lines (never silently dropped: callers report them as failures). */
function readEvents(file, graphId) {
  const events = [];
  const malformed = [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    const rawLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    const hash = createHash("sha256").update(rawLine).digest("hex");
    if (rawLine === "") {
      if (index < lines.length - 1) malformed.push({ line: index + 1, hash });
      return;
    }
    let record;
    try {
      record = JSON.parse(rawLine);
    } catch {
      malformed.push({ line: index + 1, hash });
      return;
    }
    // cause is cosmetic (it only feeds hold reasons / receipt detail): appendEvent never writes
    // null/empty/overlong causes, but a legacy or foreign writer may. Normalise instead of
    // classifying the whole transition malformed, which would drop it and stop its worktree.
    const cause =
      typeof record?.cause === "string" && record.cause.length > 0 ? sanitizeCause(record.cause) : undefined;
    const wellFormed =
      record?.graphId === graphId &&
      Number.isInteger(record.seq) &&
      record.seq >= 1 &&
      typeof record.worktreeId === "string" &&
      SAFE_ID.test(record.worktreeId) &&
      GRAPH_STATES.has(record.from) &&
      GRAPH_STATES.has(record.to) &&
      validAt(record.at);
    if (wellFormed) events.push({ ...record, cause, _line: index + 1 });
    else
      malformed.push({
        line: index + 1,
        hash,
        seq: Number.isInteger(record?.seq) && record.seq >= 1 ? record.seq : undefined,
        worktreeId: typeof record?.worktreeId === "string" && SAFE_ID.test(record.worktreeId) ? record.worktreeId : undefined,
      });
  });
  return { events, malformed };
}

/** First field of the first CSV record in bendsql output (a quoted field may embed newlines/commas). */
function firstCsvField(text) {
  if (!text.startsWith('"')) return text.split(/[\r\n,]/)[0] || undefined;
  let field = "";
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] !== '"') field += text[i];
    else if (text[i + 1] === '"') {
      field += '"';
      i += 1;
    } else break;
  }
  return field || undefined;
}

/**
 * The CREATE TABLE statements in schema.sql text, in order.
 * Split on semicolons outside strings and -- / *\/ comments, so inline comments or quoted
 * semicolons cannot fragment a statement. Comment text is dropped during the scan (a
 * space/newline takes its place), so a statement preceded by a comment — however many
 * lines it spans — still trims to a leading CREATE TABLE.
 */
export function schemaCreateStatements(text) {
  const statements = [];
  let current = "";
  let inString = false;
  let inComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inBlockComment) {
      if (ch === "*" && next === "/") { inBlockComment = false; i += 1; }
      continue;
    }
    if (inComment) {
      if (ch === "\n") { inComment = false; current += ch; }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "\\" && next !== undefined) { current += next; i += 1; }
      else if (ch === "'") {
        if (next === "'") { current += next; i += 1; } else inString = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") { inComment = true; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; current += " "; continue; }
    if (ch === "'") { inString = true; current += ch; continue; }
    if (ch === ";") { statements.push(current); current = ""; continue; }
    current += ch;
  }
  if (current.trim()) statements.push(current);
  return statements.map((s) => s.trim()).filter((s) => /^CREATE\s+TABLE\b/i.test(s));
}

/** The Databend ledger and JetStream publisher, reached through bendsql and publish.py. */
function planeLedger(env) {
  const passwordFile = env.CONTINUUM_PASS_FILE ?? join(homedir(), ".continuum", "databend-omega.pass");
  const password = readFileSync(passwordFile, "utf8").trim();
  if (!password) throw new Error(`empty password file: ${passwordFile}`);
  const encodedPassword = encodeURIComponent(password);
  const bendsql = env.CONTINUUM_BENDSQL ?? "bendsql";
  // The DSN carries the password, so it goes in the environment: an argv is readable by every local user.
  const childEnv = { ...env, BENDSQL_DSN: `databend://omega_prime:${encodeURIComponent(password)}@127.0.0.1:18000/default?sslmode=disable` };
  const run = (command, args, options) => {
    try {
      return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
    } catch (error) {
      let detail = String(error.stderr || error.message);
      if (encodedPassword) detail = detail.replaceAll(encodedPassword, "***");
      if (password) detail = detail.replaceAll(password, "***");
      detail = detail.slice(0, 500);
      throw new Error(`${basename(command)} failed: ${detail}`, { cause: error });
    }
  };
  const sql = (query) => run(bendsql, [`--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`], { env: childEnv });
  const firstRow = (query) => firstCsvField(sql(query));
  return {
    ensureSchema() {
      for (const statement of schemaCreateStatements(readFileSync(join(HERE, "schema.sql"), "utf8"))) sql(`${statement};`);
    },
    ensureGraph(graphId, at) {
      if (firstRow(`SELECT graph_id FROM continuum_graphs WHERE graph_id = ${lit(graphId)}`) !== undefined) return;
      try {
        sql(
          `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES (${lit(graphId)}, ${lit(`realm graph ${graphId}`)}, 'realm', ${lit(KERNEL_VERSION)}, ${lit(PHASE_MACHINE_VERSION)}, ${lit(at)})`,
        );
      } catch (error) {
        // UNIQUE(graph_id) race: a concurrent sender may have inserted first. Only swallow failures that
        // actually look like that race; anything else is the real cause and must not be masked by the row.
        if (/duplicate|unique|already exists|constraint/i.test(String(error?.message ?? error)) &&
            firstRow(`SELECT graph_id FROM continuum_graphs WHERE graph_id = ${lit(graphId)}`) !== undefined) return;
        throw error;
      }
    },
    seedReceipt({ id, at, graphId, detail }) {
      if (firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined) return;
      try {
        sql(
          `INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES (${lit(id)}, ${lit(at)}, ${lit(graphId)}, 'realm-continuum-sender', 'realm-graph-events', 'completed', ${lit(detail)})`,
        );
      } catch (error) {
        if (/duplicate|unique|already exists|constraint/i.test(String(error?.message ?? error)) &&
            firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined) return;
        throw error;
      }
    },
    hasReceipt: (id) => firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined,
    loadSnapshot(nodeId) {
      const row = firstRow(`SELECT snapshot FROM continuum_snapshots WHERE node_id = ${lit(nodeId)}`);
      return row === undefined ? undefined : JSON.parse(row);
    },
    recordTransition(row) {
      if (!Number.isInteger(row.seq) || row.seq < 1) throw new Error(`invalid transition seq for ${row.nodeId}: ${String(row.seq)}`);
      // Append-only: a single INSERT, never DELETE+INSERT (separate bendsql calls are not atomic, and a
      // crash or a concurrent sender from another state dir between them would rewrite/lose history).
      // A retry replays the identical row, so UNIQUE(node_id,seq) rejects it; verify that existing row
      // matches field-for-field and treat it as the idempotent rewrite, otherwise surface the conflict.
      const insert = `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES (${lit(row.nodeId)}, ${lit(row.graphId)}, ${row.seq}, ${lit(row.from)}, ${lit(row.to)}, ${lit(row.event)}, ${row.origin ? lit(row.origin) : "NULL"}, ${row.evidenceRef ? lit(row.evidenceRef) : "NULL"}, ${lit(row.at)}, ${row.note ? lit(row.note) : "NULL"})`;
      try {
        sql(insert);
      } catch (error) {
        if (!/duplicate|unique|already exists|constraint/i.test(String(error?.message ?? error))) throw error;
        const nullable = (column, value) => (value ? `${column} = ${lit(value)}` : `${column} IS NULL`);
        const identical =
          firstRow(
            `SELECT COUNT(*) FROM continuum_transitions WHERE node_id = ${lit(row.nodeId)} AND seq = ${row.seq} AND graph_id = ${lit(row.graphId)} AND from_state = ${lit(row.from)} AND to_state = ${lit(row.to)} AND event = ${lit(row.event)} AND at = ${lit(row.at)} AND ${nullable("origin_state", row.origin)} AND ${nullable("evidence_ref", row.evidenceRef)} AND ${nullable("note", row.note)}`,
          ) === "1";
        if (!identical) throw error;
      }
    },
    publish(nodeId, seq, payload) {
      const dir = mkdtempSync(join(tmpdir(), "continuum-realm-"));
      chmodSync(dir, 0o700);
      try {
        const file = join(dir, "payload.json");
        writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
        run(env.CONTINUUM_PYTHON ?? "python3", [join(HERE, "publish.py"), `continuum.machine.${nodeId}`, file, `${nodeId}:${seq}`], { env });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    saveSnapshot({ nodeId, graphId, state, context, snapshot, at }) {
      // One statement, upserting on UNIQUE(node_id): DELETE+INSERT in two bendsql calls is not atomic, and a
      // crash/concurrent sender between them would leave no snapshot (loadSnapshot -> kernelStateOf falls back
      // to proposed, so a held->failed/paused->running retry could plan ACTIVATE instead of RESUME+HOLD).
      const values = `(${lit(nodeId)}, ${lit(graphId)}, ${lit(state)}, ${lit(context.gateQuestion)}, ${lit(context.holdReason)}, ${lit(context.holdOrigin)}, ${lit(JSON.stringify(snapshot))}, ${lit(`${KERNEL_VERSION}/${PHASE_MACHINE_VERSION}`)}, ${lit(at)})`;
      sql(
        `INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES ${values} ON DUPLICATE KEY UPDATE graph_id = VALUES(graph_id), state = VALUES(state), gate_question = VALUES(gate_question), hold_reason = VALUES(hold_reason), hold_origin = VALUES(hold_origin), snapshot = VALUES(snapshot), kernel_version = VALUES(kernel_version), saved_at = VALUES(saved_at)`,
      );
    },
  };
}

// One kernel event under the driver discipline (SPEC 6): a refusal records nothing; a LAND ref must resolve first.
// Returns the refusal reason, undefined once the transition is recorded, published and saved this run, or
// ALREADY_APPLIED when a saved snapshot proves a previous run already did all three (record->publish->snapshot
// order, the sender lock, and the atomic snapshot make that proof sound) so this run must not count it sent.
const ALREADY_APPLIED = Symbol("already-applied");
function drive(ledger, nodeId, graphId, event, onAccepted) {
  if (event.type === "LAND") {
    // A LAND reaching drive() without a seeded ref (e.g. planKernelEvents emits evidenceRef:"") has no
    // receipt to resolve: refuse it as-is instead of slicing a truncated lookup out of an empty ref.
    // Callers must not advance the cursor past a refusal, so the completed transition is retried, not lost.
    if (!event.evidenceRef) return `evidence ref does not resolve: ${event.evidenceRef ?? ""}`;
    const receiptId = event.evidenceRef.startsWith(RECEIPT_PREFIX) ? event.evidenceRef.slice(RECEIPT_PREFIX.length) : event.evidenceRef;
    if (!onAccepted && !ledger.hasReceipt(receiptId)) return `evidence ref does not resolve: ${event.evidenceRef}`;
  }
  const saved = ledger.loadSnapshot(nodeId);
  const options = saved ? { snapshot: saved } : { input: { nodeId, title: nodeId, owner: "realm" } };
  const actor = createActor(phaseStateMachine, options).start();
  const before = actor.getSnapshot().context.history.length;
  const last = actor.getSnapshot().context.history.at(-1);
  // Crash window: snapshot saved but cursor not yet: replay is already applied, not a refusal.
  // A per-graph-event ref (graph seq + sub-event index) identifies this exact sub-event anywhere in
  // history, so a distinct later event with the same type+at is never mistaken for an applied one,
  // and a partially applied multi-event plan skips only the sub-events already recorded.
  if (event.ref && actor.getSnapshot().context.history.some((entry) => entry.ref === event.ref)) return ALREADY_APPLIED;
  // No ref: only the last entry matching type+at proves nothing (distinct events routinely share both,
  // and LAND history carries the evidence in note, not ref), so never skip on it — let the machine
  // refuse a true replay retryably instead of silently dropping a distinct second event.
  actor.send(event);
  const { context, value } = actor.getSnapshot();
  if (context.history.length === before) return `machine refused ${event.type} in state ${String(value)}`;
  onAccepted?.();
  const record = context.history.at(-1);
  const seq = context.history.length;
  const evidenceRef = event.type === "LAND" ? event.evidenceRef : "";
  // Crash windows are deliberately ordered record -> publish -> snapshot: a crash after publish but before
  // saveSnapshot replays by re-driving (the snapshot-ahead-of-cursor check above only matches a saved
  // snapshot), recordTransition rewrites the same (node, seq) row, and the publish reuses the same
  // Nats-Msg-Id `${nodeId}:${seq}`. JetStream dedups that id only within its duplicate window, so a retry
  // after the window can duplicate the JetStream message: consumers must dedup on (node_id, seq).
  ledger.recordTransition({ nodeId, graphId, seq, ...record, evidenceRef });
  ledger.publish(nodeId, seq, { node_id: nodeId, seq, ...record });
  ledger.saveSnapshot({ nodeId, graphId, state: String(value), context, snapshot: actor.getPersistedSnapshot(), at: event.at });
  return undefined;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// One sender per state directory; a lock left by a dead process is taken over.
function withLock(lock, run) {
  const mine = String(process.pid);
  const tmpLock = `${lock}.tmp-${mine}`;
  const sleepBriefly = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  let acquired = false;
  let myIno;
  let staleAttempts = 0;
  // Clear tmp lock files left by crashed creators (their pid is dead), so they do not accumulate.
  try {
    for (const name of readdirSync(dirname(lock))) {
      const match = name.match(new RegExp(`^${basename(lock)}\\.tmp-(\\d+)$`));
      if (match && !isAlive(Number(match[1]))) rmSync(join(dirname(lock), name), { force: true });
    }
  } catch {}
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      writeFileSync(tmpLock, mine, { flag: "wx" });
      try {
        linkSync(tmpLock, lock);
        acquired = true;
      } finally {
        rmSync(tmpLock, { force: true });
      }
      if (acquired) { try { myIno = statSync(lock).ino; } catch {} break; }
      throw Object.assign(new Error("lock exists"), { code: "EEXIST" });
    } catch (error) {
      if (error.code !== "EEXIST") throw new Error(`another sender holds ${lock}`, { cause: error });
      let holder;
      try {
        holder = readFileSync(lock, "utf8").trim();
      } catch (readError) {
        if (readError.code === "ENOENT") continue; // holder released between the failed create and the read
        throw new Error(`another sender holds ${lock}`, { cause: readError });
      }
      let holderIno;
      try { holderIno = statSync(lock).ino; } catch (e) { if (e.code === "ENOENT") continue; throw new Error(`another sender holds ${lock}`, { cause: e }); }
      const holderPid = /^\d+$/.test(holder) ? Number(holder) : NaN;
      if (!Number.isInteger(holderPid) || holderPid < 1) {
        // Empty or unparseable holder (creator mid-write, or a corrupt/truncated lock file): brief
        // grace, then take over like a dead holder instead of wedging forever on garbage content.
        staleAttempts += 1;
        if (staleAttempts < 3) {
          sleepBriefly();
          continue;
        }
      } else {
        staleAttempts = 0;
        if (isAlive(holderPid)) throw new Error(`another sender holds ${lock}`, { cause: error });
      }
      // Dead holder: claim the lock by renaming the stale file aside (only one racer can rename it away),
      // verify it is still the file that was read, and retry the exclusive create. Never overwrite in place.
      const stale = `${lock}.stale-${mine}`;
      // Re-verify identity (inode) immediately before renaming: a successor that acquired the
      // path after our read must not be renamed away. After the rename, only delete the stale
      // file if it is still the inode we read; otherwise restore it (hardlink, same inode) and
      // delete the stale name only once the lock path points at it again.
      try {
        if (statSync(lock).ino !== holderIno) continue;
      } catch (e) { if (e.code === "ENOENT") continue; throw new Error(`another sender holds ${lock}`, { cause: e }); }
      try {
        renameSync(lock, stale);
      } catch (renameError) {
        if (renameError.code === "ENOENT") continue;
        throw new Error(`another sender holds ${lock}`, { cause: renameError });
      }
      let moved, movedIno;
      try {
        moved = readFileSync(stale, "utf8").trim();
        movedIno = statSync(stale).ino;
      } catch {
        continue;
      }
      if (moved !== holder || movedIno !== holderIno) {
        try { linkSync(stale, lock); rmSync(stale, { force: true }); } catch {}
        continue;
      }
      rmSync(stale, { force: true });
    }
  }
  if (!acquired) throw new Error(`another sender holds ${lock}`);
  try {
    return run();
  } finally {
    try {
      // Content alone is not proof: a successor could unlink+recreate the lock with the same pid string.
      // Only remove the exact inode we created.
      if (statSync(lock).ino === myIno && readFileSync(lock, "utf8").trim() === mine) rmSync(lock, { force: true });
    } catch {}
  }
}

function readIfPresent(read, fallback) {
  try {
    return read();
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

/** Kernel state from a saved snapshot; no snapshot means proposed, an unrecognised shape fails retryably. */
function kernelStateOf(ledger, nodeId) {
  const saved = ledger.loadSnapshot?.(nodeId);
  if (saved === undefined || saved === null) return "proposed";
  const value = saved.value;
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && Object.keys(value).length === 1) return Object.keys(value)[0];
  throw new Error(`unrecognised snapshot shape for ${nodeId}: expected top-level .value (XState persisted snapshot)`);
}

/** Durably replace the cursor: fsync the tmp file before rename, then fsync the directory. */
function writeCursor(cursorFile, cursor) {
  const tmp = `${cursorFile}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(cursor));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, cursorFile);
  let dirFd;
  try {
    dirFd = openSync(dirname(cursorFile), "r");
    fsyncSync(dirFd);
  } catch {} finally {
    if (dirFd !== undefined) closeSync(dirFd);
  }
}

/** Send every unsent event under stateDir: counts, permanent refusals, and the failures a later run retries. */
export function send(stateDir, ledger) {
  const eventsDir = join(stateDir, "graph-events");
  const workDir = join(stateDir, "continuum");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  return withLock(join(workDir, "sender.lock"), () => {
    const cursorFile = join(workDir, "cursor.json");
    let cursor;
    try {
      cursor = readIfPresent(() => JSON.parse(readFileSync(cursorFile, "utf8")), {});
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`corrupt cursor file ${cursorFile}: ${error.message}; repair or move it aside`, { cause: error });
      throw error;
    }
    const report = { sent: 0, noop: 0, refused: [], failed: [] };
    const stopped = new Set();
    const graphs = new Set();
    const pendingMalformed = new Map();
    let schemaEnsured = false;
    const entries = readIfPresent(() => readdirSync(eventsDir), []);
    const logs = entries.filter((name) => name.endsWith(".jsonl") && SAFE_ID.test(basename(name, ".jsonl"))).sort();
    for (const name of entries.filter((n) => n.endsWith(".jsonl") && !SAFE_ID.test(basename(n, ".jsonl"))).sort())
      report.failed.push({ key: basename(name, ".jsonl"), seq: 0, why: `graph log filename is not a safe id: ${name}` });
    for (const name of logs) {
      const graphId = basename(name, ".jsonl");
      const { events, malformed } = readEvents(join(eventsDir, name), graphId);
      // A malformed line with no parseable worktreeId cannot stop just its worktree, so it stops every
      // later line in this file for the rest of the run (cursor untouched): sending them would drive the
      // kernel machine out of order past a corrupt line. Once the hash is remembered (end of run) the next
      // run progresses, as with a known-worktree malformed line.
      let blockedAfterLine = Infinity;
      for (const bad of malformed) {
        const badKey = bad.worktreeId ? `${graphId}/${bad.worktreeId}` : `${graphId}/?`;
        // Remember malformed lines by content hash, not line number: a rewritten/reordered log or a
        // new corrupt line inserted at a lower line number must not be silently skipped. Hashes are
        // merged into the cursor (and flushed) only at the end of the run, so a crash re-reports
        // instead of committing a line whose failure was never printed. Legacy numeric cursors
        // (highest line) are still honoured as already-reported.
        const malformedKey = `${badKey}#malformed`;
        const seen = cursor[malformedKey];
        const already = Array.isArray(seen) ? (bad.hash !== undefined && seen.includes(bad.hash)) : bad.line <= (seen ?? 0);
        if (already || (bad.hash !== undefined && pendingMalformed.get(malformedKey)?.has(bad.hash))) continue;
        if (bad.worktreeId) stopped.add(badKey);
        else blockedAfterLine = Math.min(blockedAfterLine, bad.line);
        report.failed.push({ key: badKey, seq: bad.seq ?? bad.line, why: `malformed graph event line ${bad.line} in ${name}` });
        if (bad.hash !== undefined) {
          if (!pendingMalformed.has(malformedKey)) pendingMalformed.set(malformedKey, new Set());
          pendingMalformed.get(malformedKey).add(bad.hash);
        }
      }
      for (const event of events) {
        const key = `${graphId}/${event.worktreeId}`;
        if (stopped.has(key) || event.seq <= (cursor[key] ?? 0)) continue;
        if ((event._line ?? Infinity) > blockedAfterLine) continue;
        let blocked = false;
        try {
          // A held graph state does not tell us the kernel state: a hold from proposed is a no-op there
          // (queued->paused leaves the kernel proposed), so paused->running must ACTIVATE, not RESUME,
          // and held->failed must ACTIVATE+HOLD, not RESUME+HOLD. Consult the saved kernel state for
          // every move out of a held state instead of defaulting to RESUME and burning the cursor.
          const ambiguous = event.from === "waiting" || event.from === "paused" || event.from === "conflicted" || event.from === "failed";
          const kernelState = ambiguous ? kernelStateOf(ledger, deriveNodeId(graphId, event.worktreeId)) : undefined;
          const plan = planKernelEvents({ ...event, kernelState }, event.at);
          if (plan.kind === "noop") report.noop += 1;
          else if (plan.kind === "refused") {
            blocked = true;
            stopped.add(key);
            report.refused.push({ key, seq: event.seq, why: plan.why });
          }
          else {
            if (!graphs.has(graphId)) {
              if (!schemaEnsured) { ledger.ensureSchema(); schemaEnsured = true; }
              ledger.ensureGraph(graphId, event.at);
              graphs.add(graphId);
            }
            for (let index = 0; index < plan.events.length; index += 1) {
              let kernelEvent = plan.events[index];
              let seed;
              if (kernelEvent.type === "LAND") {
                const id = `rcpt-realm-${graphId}-${event.worktreeId}-${event.seq}`;
                const detail = `realm graph completion graphId ${graphId} worktreeId ${event.worktreeId} seq ${event.seq} cause ${event.cause ?? ""}`;
                kernelEvent = { ...kernelEvent, evidenceRef: `${RECEIPT_PREFIX}${id}` };
                seed = () => ledger.seedReceipt({ id, at: event.at, graphId, detail });
              }
              const ref = `${key}#${event.seq}:${index}:${kernelEvent.type}`;
              const refusal = drive(ledger, deriveNodeId(graphId, event.worktreeId), graphId, { ...kernelEvent, ref }, seed);
              if (refusal === ALREADY_APPLIED) report.noop += 1;
              else if (refusal) {
                blocked = true;
                stopped.add(key);
                report.refused.push({ key, seq: event.seq, why: refusal });
                break;
              } else report.sent += 1;
            }
          }
        } catch (error) {
          stopped.add(key);
          report.failed.push({ key, seq: event.seq, why: error instanceof Error ? error.message : String(error) });
          continue;
        }
        // Refusals are retried next run: never advance the cursor past one (a stale-snapshot refusal
        // would otherwise become irreversible data loss, e.g. a completed transition silently dropped).
        if (blocked) continue;
        cursor[key] = event.seq;
        writeCursor(cursorFile, cursor);
      }
    }
    for (const [malformedKey, hashes] of pendingMalformed) {
      const current = Array.isArray(cursor[malformedKey]) ? cursor[malformedKey] : [];
      cursor[malformedKey] = [...new Set([...current, ...hashes])];
    }
    if (pendingMalformed.size > 0) writeCursor(cursorFile, cursor);
    return report;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stateDir = process.argv[2];
  if (!stateDir) {
    console.error("usage: node scripts/continuum/send.mjs <state-dir>");
    process.exit(2);
  }
  const report = send(stateDir, planeLedger(process.env));
  console.log(JSON.stringify(report));
  process.exit(report.failed.length > 0 || report.refused.length > 0 ? 1 : 0);
}
