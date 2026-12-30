#!/usr/bin/env node
// Mirrors the continuum ledger (src/continuum/ledger.ts, docs/continuum.md) into the estate Graph Phase Continuum.
//
//   node scripts/continuum/send.mjs <state-dir>
//
// The local ledger is the record and the outbox; this script only copies it. It writes no evidence, inserts a
// transition only when the estate has no row for that node and seq, and never changes one. A node stops at its first
// failure and a later run retries it from there. Nothing in the daemon calls it: running it is the opt-in.
//
// Needs `npm run build`, bendsql, and a python with nats-py. Environment:
//   CONTINUUM_BENDSQL         bendsql binary (default: bendsql on PATH)
//   CONTINUUM_PASS_FILE       Databend password file (default: ~/.continuum/databend-omega.pass)
//   CONTINUUM_DATABEND_HOST   default 127.0.0.1; any host but 127.0.0.1, localhost or ::1 is reached over TLS
//   CONTINUUM_DATABEND_PORT   default 18000
//   CONTINUUM_DATABEND_USER   default omega_prime
//   CONTINUUM_PYTHON          python with nats-py (default: python3)
//   CONTINUUM_NATS_URL, CONTINUUM_NATS_TOKEN_FILE, CONTINUUM_NATS_CONF  read by publish.py

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openContinuum } from "../../dist/src/continuum/ledger.js";
import { transition } from "../../dist/src/continuum/machine.js";
import { atomicWriteFile, observeSha256 } from "../../dist/src/fs/atomic-write.js";
import { acquireSessionLock, releaseSessionLock } from "../../dist/src/session/checkpoint-lock.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const KERNEL_VERSION = "1.0.0";
const PHASE_MACHINE_VERSION = "1.1.0";
const RECEIPT_PREFIX = "ledger://receipts/";
const COMMAND_TIMEOUT_MS = 60_000;
// Only these are reached without TLS: the password must not cross a network in the clear.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

// A SQL string literal. Databend reads backslash escapes inside literals, so backslashes are escaped before quotes, and
// NUL and line breaks are written as escapes so a statement stays on one line.
const lit = (value) =>
  `'${String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "''")
    .replaceAll("\0", "\\0")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")}'`;
const litOrNull = (value) => (value ? lit(value) : "NULL");

/** The Databend ledger and JetStream publisher, reached through bendsql and publish.py. */
function planeLedger(env) {
  const password = readFileSync(env.CONTINUUM_PASS_FILE ?? join(homedir(), ".continuum", "databend-omega.pass"), "utf8").trim();
  const bendsql = env.CONTINUUM_BENDSQL ?? "bendsql";
  // The password goes in the environment (an argv is readable by every local user), and in its own variable so no
  // character of it has to survive URL parsing. A DSN inherited from the caller would override the flags below.
  const childEnv = { ...env, BENDSQL_PASSWORD: password };
  delete childEnv.BENDSQL_DSN;
  const host = env.CONTINUUM_DATABEND_HOST ?? "127.0.0.1";
  const connection = [
    "--host", host,
    "--port", env.CONTINUUM_DATABEND_PORT ?? "18000",
    "--user", env.CONTINUUM_DATABEND_USER ?? "omega_prime",
    "--database", "default",
    "--tls", String(!LOOPBACK_HOSTS.has(host)),
    "--non-interactive",
    "--output", "tsv",
  ];
  const run = (command, args, options) => {
    try {
      return execFileSync(command, args, {
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...options,
      }).trim();
    } catch (error) {
      const raw = String(error.stderr || error.message);
      const detail = (password ? raw.replaceAll(password, "***") : raw).slice(0, 500);
      throw new Error(`${basename(command)} failed: ${detail}`, { cause: error });
    }
  };
  // Statements go on stdin: an argument has a size limit that a long history would reach.
  const sql = (query) => run(bendsql, connection, { env: childEnv, input: `SET ROLE omega_plane;\nUSE kanbanos_bridge;\n${query};\n` });
  return {
    ensureSchema() {
      const statements = readFileSync(join(HERE, "schema.sql"), "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .map((line) => line.replace(/\s+--.*$/, ""))
        .join(" ")
        .split(";")
        .map((statement) => statement.trim())
        .filter((statement) => statement.startsWith("CREATE TABLE"));
      for (const statement of statements) sql(statement);
    },
    ensureGraph(graphId, title, at) {
      if (sql(`SELECT COUNT(*) FROM continuum_graphs WHERE graph_id = ${lit(graphId)}`) !== "0") return;
      sql(
        `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES (${lit(graphId)}, ${lit(title)}, 'realm', ${lit(KERNEL_VERSION)}, ${lit(PHASE_MACHINE_VERSION)}, ${lit(at)})`,
      );
    },
    hasReceipt: (id) => sql(`SELECT COUNT(*) FROM continuum_receipts WHERE receipt_id = ${lit(id)}`) !== "0",
    // Insert if absent. A row that is already there must be this transition.
    recordTransition(row) {
      const columns = [
        `graph_id = ${lit(row.graphId)}`,
        `from_state = ${lit(row.from)}`,
        `to_state = ${lit(row.to)}`,
        `event = ${lit(row.event)}`,
        `at = ${lit(row.at)}`,
        `COALESCE(origin_state, '') = ${lit(row.origin)}`,
        `COALESCE(evidence_ref, '') = ${lit(row.evidenceRef)}`,
        `COALESCE(note, '') = ${lit(row.note)}`,
      ];
      const [total, same] = sql(
        `SELECT COUNT(*), COUNT_IF(${columns.join(" AND ")}) FROM continuum_transitions WHERE node_id = ${lit(row.nodeId)} AND seq = ${row.seq}`,
      ).split("\t");
      if (total !== "0") {
        if (same === total) return;
        throw new Error(`the estate ledger holds a different transition ${row.seq} for ${row.nodeId}`);
      }
      sql(
        `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES (${lit(row.nodeId)}, ${lit(row.graphId)}, ${row.seq}, ${lit(row.from)}, ${lit(row.to)}, ${lit(row.event)}, ${litOrNull(row.origin)}, ${litOrNull(row.evidenceRef)}, ${lit(row.at)}, ${lit(row.note)})`,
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
    // The snapshot is a cache of the transitions (schema.sql), replaced in one statement so a failed write keeps the old one.
    saveSnapshot({ nodeId, graphId, state, context, snapshot, at }) {
      sql(
        `REPLACE INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) ON (node_id) VALUES (${lit(nodeId)}, ${lit(graphId)}, ${lit(state)}, ${lit(context.gateQuestion)}, ${lit(context.holdReason)}, ${lit(context.holdOrigin)}, ${lit(JSON.stringify(snapshot))}, ${lit(`${KERNEL_VERSION}/${PHASE_MACHINE_VERSION}`)}, ${lit(at)})`,
      );
    },
  };
}

// The estate shapes of a node's history: one ledger row per transition, and the context after the last of them.
function mirrorOf(node, nodeId) {
  let phase = { state: "proposed" };
  const history = [];
  return node.history.map(({ seq, from, to, at, event }) => {
    phase = transition(phase, event, at);
    const evidenceRef = event.type === "LAND" ? event.evidenceRef : "";
    const note = evidenceRef || (event.question ?? event.reason ?? event.note ?? "");
    const origin = to === "held" ? from : "";
    history.push({ from, to, event: event.type, at, ...(note ? { note } : {}), ...(origin ? { origin } : {}) });
    const { state } = phase;
    // The kernel context has no state of its own and no not-before.
    /** @type {Record<string, unknown>} */
    const context = { nodeId, title: node.title, owner: node.owner, ...phase, history: [...history] };
    delete context.state;
    delete context.notBefore;
    return {
      seq,
      at,
      row: { from, to, event: event.type, origin, evidenceRef, at, note },
      record: history.at(-1),
      state,
      context,
      // The XState persisted-snapshot shape the estate kernel restores from.
      snapshot: { status: state === "landed" ? "done" : "active", value: state, historyValue: {}, context, children: {} },
    };
  });
}

// Node ids carry the installation, so two state directories never share an estate node.
function installationId(workDir) {
  const file = join(workDir, "installation-id");
  if (observeSha256(file) === null) {
    atomicWriteFile(file, randomBytes(8).toString("hex"), { expectedPriorSha256: null });
  }
  const id = readFileSync(file, "utf8");
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error(`${file} does not hold an installation id`);
  return id;
}

const reason = (error) => (error instanceof Error ? error.message : String(error));

/** Mirrors every unsent transition under stateDir: how many were sent, and the failures a later run retries. */
export function send(stateDir, plane) {
  const root = realpathSync(stateDir);
  const workDir = join(root, "continuum", "sender");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  // Realm's own lock: it records pid, start time and boot id, so a dead sender's lock is taken over.
  const lock = acquireSessionLock(workDir);
  try {
    const install = installationId(workDir);
    const cursorFile = join(workDir, "cursor.json");
    const cursor = observeSha256(cursorFile) === null ? {} : JSON.parse(readFileSync(cursorFile, "utf8"));
    const local = openContinuum({ stateDir: root });
    const report = { sent: 0, failed: [] };
    let schema = false;
    for (const graphId of local.graphs()) {
      const estateGraph = `realm-${install}-${graphId}`;
      let nodes;
      try {
        nodes = local.graph(graphId);
      } catch (error) {
        report.failed.push({ key: graphId, why: reason(error) });
        continue;
      }
      let graphEnsured = false;
      for (const node of nodes) {
        const key = `${graphId}/${node.nodeId}`;
        const sent = cursor[key] ?? 0;
        try {
          if (sent > node.history.length) throw new Error(`the local ledger is shorter than what was already sent (${sent})`);
          if (sent === node.history.length) continue;
          const nodeId = `${estateGraph}/${node.nodeId}`;
          for (const step of mirrorOf(node, nodeId).slice(sent)) {
            if (!schema) {
              plane.ensureSchema();
              schema = true;
            }
            if (!graphEnsured) {
              plane.ensureGraph(estateGraph, `realm graph ${graphId}`, step.at);
              graphEnsured = true;
            }
            const { evidenceRef } = step.row;
            // A ref into the estate receipts must already resolve there; the sender never creates one.
            if (evidenceRef.startsWith(RECEIPT_PREFIX) && !plane.hasReceipt(evidenceRef.slice(RECEIPT_PREFIX.length))) {
              throw new Error(`evidence ref does not resolve: ${evidenceRef}`);
            }
            plane.recordTransition({ nodeId, graphId: estateGraph, seq: step.seq, ...step.row });
            plane.publish(nodeId, step.seq, { node_id: nodeId, seq: step.seq, ...step.record });
            plane.saveSnapshot({ nodeId, graphId: estateGraph, state: step.state, context: step.context, snapshot: step.snapshot, at: step.at });
            cursor[key] = step.seq;
            atomicWriteFile(cursorFile, JSON.stringify(cursor), { expectedPriorSha256: observeSha256(cursorFile) });
            report.sent += 1;
          }
        } catch (error) {
          report.failed.push({ key, why: reason(error) });
        }
      }
    }
    return report;
  } finally {
    const released = releaseSessionLock(lock);
    if (!released.ok) console.error(`${join(workDir, ".lock")}: ${released.error.message}`);
  }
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
