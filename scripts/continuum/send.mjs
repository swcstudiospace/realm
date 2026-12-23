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

// A SQL string literal. Databend reads backslash escapes inside literals, so backslashes are escaped before quotes, and
// a NUL (which no argv may carry) is written as its escape.
const lit = (value) => `'${String(value ?? "").replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\0", "\\0")}'`;
// bendsql CSV-quotes a field that holds quotes.
const unquote = (field) => (field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);

/**
 * Events in one graph log: complete lines only (the text after the last newline is empty or a torn tail). Complete
 * lines that are not a well-formed event of this graph are listed by line number so the report can show them.
 */
function readEvents(file, graphId) {
  const events = [];
  const skipped = [];
  for (const [index, line] of readFileSync(file, "utf8").split("\n").slice(0, -1).entries()) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      skipped.push(`${graphId}.jsonl:${index + 1}`);
      continue;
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
    else skipped.push(`${graphId}.jsonl:${index + 1}`);
  }
  return { events, skipped };
}

/** The Databend ledger and JetStream publisher, reached through bendsql and publish.py. */
function planeLedger(env) {
  const password = readFileSync(env.CONTINUUM_PASS_FILE ?? join(homedir(), ".continuum", "databend-omega.pass"), "utf8").trim();
  const bendsql = env.CONTINUUM_BENDSQL ?? "bendsql";
  // The password goes in the environment (an argv is readable by every local user), and in its own variable so no
  // character of it has to survive URL parsing. A DSN inherited from the caller would override the flags below.
  const childEnv = { ...env, BENDSQL_PASSWORD: password };
  delete childEnv.BENDSQL_DSN;
  const connection = ["--host", "127.0.0.1", "--port", "18000", "--user", "omega_prime", "--database", "default", "--tls", "false"];
  const run = (command, args, options) => {
    try {
      return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
    } catch (error) {
      const detail = String(error.stderr || error.message).replaceAll(password, "***").slice(0, 500);
      throw new Error(`${basename(command)} failed: ${detail}`, { cause: error });
    }
  };
  const sql = (query) => run(bendsql, [...connection, `--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`], { env: childEnv });
  const firstRow = (query) => sql(query).split("\n")[0] || undefined;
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
      sql(
        `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES (${lit(graphId)}, ${lit(`realm graph ${graphId}`)}, 'realm', ${lit(KERNEL_VERSION)}, ${lit(PHASE_MACHINE_VERSION)}, ${lit(at)})`,
      );
    },
    seedReceipt({ id, at, graphId, detail }) {
      sql(`DELETE FROM continuum_receipts WHERE receipt_id = ${lit(id)}`);
      sql(
        `INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES (${lit(id)}, ${lit(at)}, ${lit(graphId)}, 'realm-continuum-sender', 'realm-graph-events', 'completed', ${lit(detail)})`,
      );
    },
    hasReceipt: (id) => firstRow(`SELECT receipt_id FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== undefined,
    loadSnapshot(nodeId) {
      const row = firstRow(`SELECT snapshot FROM continuum_snapshots WHERE node_id = ${lit(nodeId)}`);
      return row === undefined ? undefined : JSON.parse(unquote(row));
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
      sql(
        `REPLACE INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) ON (node_id) VALUES (${lit(nodeId)}, ${lit(graphId)}, ${lit(state)}, ${lit(context.gateQuestion)}, ${lit(context.holdReason)}, ${lit(context.holdOrigin)}, ${lit(JSON.stringify(snapshot))}, ${lit(`${KERNEL_VERSION}/${PHASE_MACHINE_VERSION}`)}, ${lit(at)})`,
      );
    },
  };
}

// One kernel event under the driver discipline (SPEC 6): a refusal records nothing; a LAND ref must resolve first.
// Returns the refusal reason, null when the node needs no kernel event, or undefined once the transition is recorded,
// published and saved.
function drive(ledger, nodeId, graphId, event) {
  if (event.type === "LAND" && !ledger.hasReceipt(event.evidenceRef.slice(RECEIPT_PREFIX.length))) {
    return `evidence ref does not resolve: ${event.evidenceRef}`;
  }
  const saved = ledger.loadSnapshot(nodeId);
  const options = saved ? { snapshot: saved } : { input: { nodeId, title: nodeId, owner: "realm" } };
  const actor = createActor(phaseStateMachine, options).start();
  const before = actor.getSnapshot().context.history.length;
  // A node that paused or failed before it was ever active is still proposed in the kernel (there is no hold from
  // proposed): its restart is the activation, and requeuing it changes nothing.
  if (actor.getSnapshot().value === "proposed") {
    if (event.type === "REPROPOSE") return null;
    if (event.type === "RESUME") event = { type: "ACTIVATE", at: event.at };
  }
  actor.send(event);
  const { context, value } = actor.getSnapshot();
  if (context.history.length === before) return `machine refused ${event.type} in state ${String(value)}`;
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

// Linking a file that already holds the pid creates the lock with its content, so no one reads it half-written.
function acquire(lock) {
  const mine = `${lock}.${process.pid}`;
  writeFileSync(mine, String(process.pid), { mode: 0o600 });
  const holder = () => readIfPresent(() => readFileSync(lock, "utf8"), "");
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(mine, lock);
        return;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const stale = holder();
      if (isAlive(Number(stale))) break;
      // One taker at a time removes a dead holder's lock, so a second cannot remove the first taker's new one.
      const guard = `${lock}.takeover`;
      try {
        writeFileSync(guard, "", { flag: "wx" });
      } catch (error) {
        throw new Error(`another sender is taking over ${lock}; remove ${guard} if none is running`, { cause: error });
      }
      try {
        if (holder() === stale) rmSync(lock, { force: true });
      } finally {
        rmSync(guard, { force: true });
      }
    }
    throw new Error(`another sender holds ${lock}`);
  } finally {
    rmSync(mine, { force: true });
  }
}

// One sender per state directory; a lock left by a dead process is taken over.
function withLock(lock, run) {
  acquire(lock);
  try {
    return run();
  } finally {
    rmSync(lock, { force: true });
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

/** Send every unsent event under stateDir: counts, permanent refusals, and the failures a later run retries. */
export function send(stateDir, ledger) {
  const eventsDir = join(stateDir, "graph-events");
  const workDir = join(stateDir, "continuum");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  return withLock(join(workDir, "sender.lock"), () => {
    const cursorFile = join(workDir, "cursor.json");
    const cursor = readIfPresent(() => JSON.parse(readFileSync(cursorFile, "utf8")), {});
    const report = { sent: 0, noop: 0, refused: [], failed: [], skipped: [] };
    const stopped = new Set();
    const graphs = new Set();
    const logs = readIfPresent(() => readdirSync(eventsDir), [])
      .filter((name) => name.endsWith(".jsonl") && SAFE_ID.test(basename(name, ".jsonl")))
      .sort();
    for (const name of logs) {
      const graphId = basename(name, ".jsonl");
      const { events, skipped } = readEvents(join(eventsDir, name), graphId);
      report.skipped.push(...skipped);
      for (const event of events) {
        const key = `${graphId}/${event.worktreeId}`;
        if (stopped.has(key) || event.seq <= (cursor[key] ?? 0)) continue;
        try {
          const plan = planKernelEvents(event, event.at);
          if (plan.kind === "noop") report.noop += 1;
          else if (plan.kind === "refused") report.refused.push({ key, seq: event.seq, why: plan.why });
          else {
            if (!graphs.has(graphId)) {
              if (graphs.size === 0) ledger.ensureSchema();
              ledger.ensureGraph(graphId, event.at);
              graphs.add(graphId);
            }
            for (let kernelEvent of plan.events) {
              if (kernelEvent.type === "LAND") {
                // Ids cannot contain "." (SAFE_ID), so it separates them unambiguously.
                const id = `rcpt-realm-${graphId}.${event.worktreeId}.${event.seq}`;
                const detail = `realm graph completion graphId ${graphId} worktreeId ${event.worktreeId} seq ${event.seq} cause ${event.cause ?? ""}`;
                ledger.seedReceipt({ id, at: event.at, graphId, detail });
                kernelEvent = { ...kernelEvent, evidenceRef: `${RECEIPT_PREFIX}${id}` };
              }
              const refusal = drive(ledger, deriveNodeId(graphId, event.worktreeId), graphId, kernelEvent);
              if (refusal === null) report.noop += 1;
              else if (refusal) report.refused.push({ key, seq: event.seq, why: refusal });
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
