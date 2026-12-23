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
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createActor } from "xstate";
import { deriveNodeId, planKernelEvents } from "./mapping.mjs";
import { phaseStateMachine, PHASE_MACHINE_VERSION } from "./phase-state.machine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KERNEL_VERSION = "1.0.0";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RECEIPT_PREFIX = "ledger://receipts/";

// A SQL string literal. Databend reads backslash escapes inside literals, so backslashes are escaped before quotes.
const lit = (value) => `'${String(value ?? "").replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
// bendsql CSV-quotes a field that holds quotes.
const unquote = (field) => (field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);

/** Events in one graph log plus malformed lines (never silently dropped: callers report them as failures). */
function readEvents(file, graphId) {
  const events = [];
  const malformed = [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line === "") {
      if (index < lines.length - 1) malformed.push({ line: index + 1 });
      return;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      malformed.push({ line: index + 1 });
      return;
    }
    const wellFormed =
      record?.graphId === graphId &&
      Number.isInteger(record.seq) &&
      record.seq >= 1 &&
      typeof record.worktreeId === "string" &&
      SAFE_ID.test(record.worktreeId) &&
      typeof record.from === "string" &&
      typeof record.to === "string" &&
      typeof record.at === "string";
    if (wellFormed) events.push(record);
    else
      malformed.push({
        line: index + 1,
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
      const statements = readFileSync(join(HERE, "schema.sql"), "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .split(/;\s*\n/)
        .map((statement) => statement.trim())
        .filter((statement) => statement.startsWith("CREATE TABLE"));
      for (const statement of statements) sql(statement);
    },
    ensureGraph(graphId, at) {
      if (firstRow(`SELECT graph_id FROM continuum_graphs WHERE graph_id = ${lit(graphId)}`) !== undefined) return;
      try {
        sql(
          `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES (${lit(graphId)}, ${lit(`realm graph ${graphId}`)}, 'realm', ${lit(KERNEL_VERSION)}, ${lit(PHASE_MACHINE_VERSION)}, ${lit(at)})`,
        );
      } catch (error) {
        // UNIQUE(graph_id) race: a concurrent sender may have inserted first.
        if (firstRow(`SELECT graph_id FROM continuum_graphs WHERE graph_id = ${lit(graphId)}`) !== undefined) return;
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
        if (firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined) return;
        throw error;
      }
    },
    hasReceipt: (id) => firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined,
    loadSnapshot(nodeId) {
      const row = firstRow(`SELECT snapshot FROM continuum_snapshots WHERE node_id = ${lit(nodeId)}`);
      return row === undefined ? undefined : JSON.parse(row);
    },
    recordTransition(row) {
      // DELETE then INSERT: a retry after a failed publish rewrites the same (node, seq) row instead of doubling it.
      sql(`DELETE FROM continuum_transitions WHERE node_id = ${lit(row.nodeId)} AND seq = ${row.seq}`);
      sql(
        `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES (${lit(row.nodeId)}, ${lit(row.graphId)}, ${row.seq}, ${lit(row.from)}, ${lit(row.to)}, ${lit(row.event)}, ${row.origin ? lit(row.origin) : "NULL"}, ${row.evidenceRef ? lit(row.evidenceRef) : "NULL"}, ${lit(row.at)}, ${lit(row.note)})`,
      );
    },
    publish(nodeId, seq, payload) {
      const dir = mkdtempSync(join(tmpdir(), "continuum-realm-"));
      try {
        const file = join(dir, "payload.json");
        writeFileSync(file, JSON.stringify(payload));
        run(env.CONTINUUM_PYTHON ?? "python3", [join(HERE, "publish.py"), `continuum.machine.${nodeId}`, file, `${nodeId}:${seq}`], { env });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    saveSnapshot({ nodeId, graphId, state, context, snapshot, at }) {
      sql(`DELETE FROM continuum_snapshots WHERE node_id = ${lit(nodeId)}`);
      sql(
        `INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES (${lit(nodeId)}, ${lit(graphId)}, ${lit(state)}, ${lit(context.gateQuestion)}, ${lit(context.holdReason)}, ${lit(context.holdOrigin)}, ${lit(JSON.stringify(snapshot))}, ${lit(`${KERNEL_VERSION}/${PHASE_MACHINE_VERSION}`)}, ${lit(at)})`,
      );
    },
  };
}

// One kernel event under the driver discipline (SPEC 6): a refusal records nothing; a LAND ref must resolve first.
// Returns the refusal reason, or undefined once the transition is recorded, published and saved.
function drive(ledger, nodeId, graphId, event, onAccepted) {
  if (event.type === "LAND" && !onAccepted && !ledger.hasReceipt(event.evidenceRef.slice(RECEIPT_PREFIX.length))) {
    return `evidence ref does not resolve: ${event.evidenceRef}`;
  }
  const saved = ledger.loadSnapshot(nodeId);
  const options = saved ? { snapshot: saved } : { input: { nodeId, title: nodeId, owner: "realm" } };
  const actor = createActor(phaseStateMachine, options).start();
  const before = actor.getSnapshot().context.history.length;
  const last = actor.getSnapshot().context.history.at(-1);
  // Crash window: snapshot saved but cursor not yet: replay is already applied, not a refusal.
  if (
    last &&
    last.event === event.type &&
    last.at === event.at &&
    (event.type !== "LAND" || !event.evidenceRef || last.note === event.evidenceRef)
  )
    return undefined;
  actor.send(event);
  const { context, value } = actor.getSnapshot();
  if (context.history.length === before) return `machine refused ${event.type} in state ${String(value)}`;
  onAccepted?.();
  const record = context.history.at(-1);
  const seq = context.history.length;
  const evidenceRef = event.type === "LAND" ? event.evidenceRef : "";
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
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      writeFileSync(tmpLock, mine, { flag: "wx" });
      try {
        linkSync(tmpLock, lock);
        acquired = true;
      } finally {
        rmSync(tmpLock, { force: true });
      }
      if (acquired) break;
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
      if (holder === "") {
        sleepBriefly();
        continue;
      }
      if (isAlive(Number(holder)) || !Number.isInteger(Number(holder))) {
        throw new Error(`another sender holds ${lock}`, { cause: error });
      }
      // Dead holder: claim the lock by renaming the stale file aside (only one racer can rename it away),
      // verify it is still the file that was read, and retry the exclusive create. Never overwrite in place.
      const stale = `${lock}.stale-${mine}`;
      try {
        renameSync(lock, stale);
      } catch (renameError) {
        if (renameError.code === "ENOENT") continue;
        throw new Error(`another sender holds ${lock}`, { cause: renameError });
      }
      let moved;
      try {
        moved = readFileSync(stale, "utf8").trim();
      } catch {
        continue;
      }
      if (moved !== holder) {
        // Put it back only if the path is free: linkSync fails rather than overwriting a successor's lock.
        try {
          linkSync(stale, lock);
        } catch {}
        rmSync(stale, { force: true });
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
      if (readFileSync(lock, "utf8").trim() === mine) rmSync(lock, { force: true });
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
  if (value && typeof value === "object" && Object.keys(value)[0]) return Object.keys(value)[0];
  throw new Error(`unrecognised snapshot shape for ${nodeId}: expected top-level .value (XState persisted snapshot)`);
}

/** Send every unsent event under stateDir: counts, permanent refusals, and the failures a later run retries. */
export function send(stateDir, ledger) {
  const eventsDir = join(stateDir, "graph-events");
  const workDir = join(stateDir, "continuum");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  return withLock(join(workDir, "sender.lock"), () => {
    const cursorFile = join(workDir, "cursor.json");
    const cursor = readIfPresent(() => JSON.parse(readFileSync(cursorFile, "utf8")), {});
    const report = { sent: 0, noop: 0, refused: [], failed: [] };
    const stopped = new Set();
    const graphs = new Set();
    const logs = readIfPresent(() => readdirSync(eventsDir), [])
      .filter((name) => name.endsWith(".jsonl") && SAFE_ID.test(basename(name, ".jsonl")))
      .sort();
    for (const name of logs) {
      const graphId = basename(name, ".jsonl");
      const { events, malformed } = readEvents(join(eventsDir, name), graphId);
      for (const bad of malformed) {
        const badKey = bad.worktreeId ? `${graphId}/${bad.worktreeId}` : `${graphId}/?`;
        if (bad.worktreeId) stopped.add(badKey);
        report.failed.push({ key: badKey, seq: bad.seq ?? bad.line, why: `malformed graph event line ${bad.line} in ${name}` });
      }
      for (const event of events) {
        const key = `${graphId}/${event.worktreeId}`;
        if (stopped.has(key) || event.seq <= (cursor[key] ?? 0)) continue;
        try {
          // A paused worktree may never have been activated (queued->paused is a no-op in proposed), so the
          // graph pair alone cannot choose between ACTIVATE and RESUME: consult the saved kernel state.
          const ambiguous =
            (event.from === "paused" && (event.to === "running" || event.to === "queued")) ||
            (event.from === "failed" && event.to === "queued");
          const kernelState = ambiguous ? kernelStateOf(ledger, deriveNodeId(graphId, event.worktreeId)) : undefined;
          const plan = planKernelEvents({ ...event, kernelState }, event.at);
          if (plan.kind === "noop") report.noop += 1;
          else if (plan.kind === "refused") report.refused.push({ key, seq: event.seq, why: plan.why });
          else {
            if (!graphs.has(graphId)) {
              if (graphs.size === 0) ledger.ensureSchema();
              ledger.ensureGraph(graphId, event.at);
              graphs.add(graphId);
            }
            for (let kernelEvent of plan.events) {
              let seed;
              if (kernelEvent.type === "LAND") {
                const id = `rcpt-realm-${graphId}-${event.worktreeId}-${event.seq}`;
                const detail = `realm graph completion graphId ${graphId} worktreeId ${event.worktreeId} seq ${event.seq} cause ${event.cause ?? ""}`;
                kernelEvent = { ...kernelEvent, evidenceRef: `${RECEIPT_PREFIX}${id}` };
                seed = () => ledger.seedReceipt({ id, at: event.at, graphId, detail });
              }
              const refusal = drive(ledger, deriveNodeId(graphId, event.worktreeId), graphId, kernelEvent, seed);
              if (refusal) report.refused.push({ key, seq: event.seq, why: refusal });
              else report.sent += 1;
            }
          }
        } catch (error) {
          stopped.add(key);
          report.failed.push({ key, seq: event.seq, why: error instanceof Error ? error.message : String(error) });
          continue;
        }
        cursor[key] = event.seq;
        writeFileSync(`${cursorFile}.tmp`, JSON.stringify(cursor), { mode: 0o600 });
        renameSync(`${cursorFile}.tmp`, cursorFile);
      }
    }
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
  process.exit(report.failed.length > 0 ? 1 : 0);
}
