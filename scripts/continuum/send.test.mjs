// The sender against graph logs written by the real appendEvent (needs `npm run build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
let appendEvent;
try {
  ({ appendEvent } = await import(new URL("../../dist/src/session/graph-events.js", import.meta.url)));
} catch {
  appendEvent = undefined;
}
const test = (name, fn) => nodeTest(name, { skip: appendEvent ? false : "needs prior build (`npm run test:scripts` builds first)" }, fn);
import { send } from "./send.mjs";

const SENDER = join(dirname(fileURLToPath(import.meta.url)), "send.mjs");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "continuum-send-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(stateDir, moves) {
  for (const [worktreeId, from, to, cause] of moves) {
    appendEvent(stateDir, "g", { worktreeId, from, to, ...(cause === undefined ? {} : { cause }) });
  }
}

// An in-memory ledger with the same contract as the plane one.
function memoryLedger() {
  const transitions = new Map();
  const snapshots = new Map();
  const receipts = new Set();
  const published = [];
  const ledger = {
    failNextPublish: false,
    ensureSchema() {},
    ensureGraph() {},
    seedReceipt: ({ id }) => receipts.add(id),
    hasReceipt: (id) => receipts.has(id),
    loadSnapshot: (nodeId) => (snapshots.has(nodeId) ? JSON.parse(snapshots.get(nodeId)) : undefined),
    recordTransition: (row) => transitions.set(`${row.nodeId}#${row.seq}`, row),
    publish(nodeId, seq) {
      if (ledger.failNextPublish) {
        ledger.failNextPublish = false;
        throw new Error("jetstream unavailable");
      }
      published.push(`${nodeId}:${seq}`);
    },
    saveSnapshot: ({ nodeId, snapshot }) => snapshots.set(nodeId, JSON.stringify(snapshot)),
  };
  return { ledger, transitions, published };
}

test("a worktree's lifecycle is sent once, in order", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w1", "running", "reconciling"],
    ["w1", "reconciling", "running"],
    ["w1", "running", "waiting"],
    ["w1", "waiting", "running"],
    ["w1", "running", "completed"],
  ]);
  const { ledger, transitions } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 4, noop: 2, refused: [], failed: [] });
  assert.deepEqual(
    [...transitions.values()].map((row) => [row.seq, row.event, row.to, row.evidenceRef]),
    [
      [1, "ACTIVATE", "active", ""],
      [2, "HOLD", "held", ""],
      [3, "RESUME", "active", ""],
      [4, "LAND", "landed", "ledger://receipts/rcpt-realm-g-w1-6"],
    ],
  );
  assert.deepEqual(send(stateDir, ledger), { sent: 0, noop: 0, refused: [], failed: [] });
});

test("a failed publish stops that worktree, and the next run resumes it without duplicates", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w2", "queued", "running"],
    ["w1", "running", "waiting"],
    ["w1", "waiting", "running"],
  ]);
  const { ledger, transitions, published } = memoryLedger();
  ledger.failNextPublish = true;
  const first = send(stateDir, ledger);
  assert.equal(first.sent, 1);
  assert.deepEqual(first.failed, [{ key: "g/w1", seq: 1, why: "jetstream unavailable" }]);
  assert.deepEqual(send(stateDir, ledger), { sent: 3, noop: 0, refused: [], failed: [] });
  assert.deepEqual(published, ["g/w2:1", "g/w1:1", "g/w1:2", "g/w1:3"]);
  assert.deepEqual([...transitions.keys()].toSorted(), ["g/w1#1", "g/w1#2", "g/w1#3", "g/w2#1"]);
});

test("the command line keeps the password off argv and hostile causes inside their literals", (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w1", "running", "waiting", "o'brien\\" + "\n'; DROP TABLE t; --"],
  ]);
  const log = join(dir, "queries.log");
  // Stand-in bendsql: logs each query and replays the last saved snapshot, so the HOLD drives a restored actor.
  const bendsql = `#!/usr/bin/env node
const fs = require("node:fs");
const query = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(query) + "\\n");
fs.appendFileSync(${JSON.stringify(join(dir, "dsn.log"))}, (process.env.BENDSQL_DSN || "") + "\\n");
if (query.includes("SELECT snapshot FROM continuum_snapshots")) {
  const saved = fs.readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((q) => q.includes("INSERT INTO continuum_snapshots")).at(-1);
  if (saved) {
    const literals = [...saved.matchAll(/'((?:\\\\.|''|[^'\\\\])*)'/g)].map((m) => m[1].replace(/\\\\(.)|''/g, (_, c) => c ?? "'"));
    const v = literals[6] ?? "";
    process.stdout.write(v.includes('"') ? '"' + v.replaceAll('"', '""') + '"' : v);
  }
}
`;
  writeFileSync(join(dir, "bendsql"), bendsql);
  writeFileSync(join(dir, "python"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "bendsql"), 0o755);
  chmodSync(join(dir, "python"), 0o755);
  const password = "p/w?d#%rd x";
  writeFileSync(join(dir, "pass"), `${password}\n`);
  const out = execFileSync(process.execPath, [SENDER, stateDir], {
    encoding: "utf8",
    env: {
      ...process.env,
      CONTINUUM_BENDSQL: join(dir, "bendsql"),
      CONTINUUM_PYTHON: join(dir, "python"),
      CONTINUUM_PASS_FILE: join(dir, "pass"),
    },
  });
  assert.deepEqual(JSON.parse(out), { sent: 2, noop: 0, refused: [], failed: [] });
  const queries = readFileSync(log, "utf8");
  assert.ok(!queries.includes(password));
  const dsn = readFileSync(join(dir, "dsn.log"), "utf8").trim().split("\n")[0];
  assert.ok(!dsn.includes(password), dsn);
  assert.equal(decodeURIComponent(new URL(dsn).password), password);
  const hold = queries.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .find((query) => query.includes("INSERT INTO continuum_transitions") && query.includes("'HOLD'"));
  assert.ok(hold.includes("'o''brien\\\\"), hold);
  assert.ok(hold.includes("\\n'; DROP"), hold);
  assert.ok(!hold.includes("\n'; DROP"), hold);
  // Real plane path (SQL literal round-trip via fake bendsql): XState 5.33 persisted snapshot carries top-level .value.
  const savedSnapshots = queries.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((q) => q.includes("INSERT INTO continuum_snapshots"));
  const snapLiterals = [...savedSnapshots.at(-1).matchAll(/'((?:\\.|''|[^'\\])*)'/g)].map((m) => m[1].replace(/\\(.)|''/g, (_, c) => c ?? "'"));
  const persisted = JSON.parse(snapLiterals[6]);
  assert.equal(typeof persisted.value, "string");
  assert.equal(persisted.value, "held");
  assert.equal(persisted.context.history.length, 2);
});

test("queued->paused->running still enters the continuum", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "paused"],
    ["w1", "paused", "running"],
    ["w1", "running", "completed"],
  ]);
  const { ledger, transitions } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 2, noop: 1, refused: [], failed: [] });
  assert.deepEqual(
    [...transitions.values()].map((row) => [row.seq, row.event, row.to]),
    [
      [1, "ACTIVATE", "active"],
      [2, "LAND", "landed"],
    ],
  );
});

test("lock takeover: dead holder is replaced, live holder blocks, release keeps a successor's lock", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  const workDir = join(stateDir, "continuum");
  const lock = join(workDir, "sender.lock");
  // Dead holder: taken over, and removed on release.
  mkdirSync(workDir, { recursive: true });
  writeFileSync(lock, "2147483647");
  const { ledger } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 1, noop: 0, refused: [], failed: [] });
  assert.equal(existsSync(lock), false);
  // Empty lock (crashed creator): taken over after a brief grace, not spun on forever.
  writeFileSync(lock, "");
  assert.deepEqual(send(stateDir, ledger), { sent: 0, noop: 0, refused: [], failed: [] });
  assert.equal(existsSync(lock), false);
  // Live holder (this process): refused, lock untouched.
  const stateDir2 = scratch(t);
  record(stateDir2, [["w1", "queued", "running"]]);
  mkdirSync(join(stateDir2, "continuum"), { recursive: true });
  const lock2 = join(stateDir2, "continuum", "sender.lock");
  writeFileSync(lock2, String(process.pid));
  assert.throws(() => send(stateDir2, memoryLedger().ledger), /another sender holds/);
  assert.equal(readFileSync(lock2, "utf8"), String(process.pid));
  // A successor that replaces the lock mid-run must not be deleted by our release.
  const stateDir3 = scratch(t);
  record(stateDir3, [["w1", "queued", "running"]]);
  const mem3 = memoryLedger();
  const origPublish = mem3.ledger.publish.bind(mem3.ledger);
  mem3.ledger.publish = (...args) => {
    writeFileSync(join(stateDir3, "continuum", "sender.lock"), "2147483647");
    return origPublish(...args);
  };
  assert.deepEqual(send(stateDir3, mem3.ledger), { sent: 1, noop: 0, refused: [], failed: [] });
  assert.equal(readFileSync(join(stateDir3, "continuum", "sender.lock"), "utf8"), "2147483647");
});

test("unrecognised snapshot shape fails retryably for ambiguous paused->running instead of assuming proposed", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "paused"],
    ["w1", "paused", "running"],
  ]);
  const { ledger, transitions } = memoryLedger();
  ledger.loadSnapshot = () => ({ context: { history: [] } });
  const report = send(stateDir, ledger);
  assert.equal(report.sent, 0);
  assert.deepEqual(report.refused, []);
  assert.equal(report.failed.length, 1);
  assert.match(report.failed[0].why, /unrecognised snapshot shape/);
  assert.equal(transitions.size, 0);
});

test("crash-window replay of an already-applied transition is sent, not refused, and malformed lines fail", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  const { ledger, transitions } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 1);
  // Simulate crash after saveSnapshot but before cursor rename: drop cursor, replay must not refuse/duplicate.
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.deepEqual(replay.refused, []);
  assert.equal(transitions.size, 1);
  // Malformed middle line is reported as failed, not silently skipped.
  const logFile = join(stateDir, "graph-events", "g.jsonl");
  const lines = readFileSync(logFile, "utf8").split("\n");
  lines.splice(1, 0, "{not json");
  writeFileSync(logFile, lines.join("\n"));
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const bad = send(stateDir, ledger);
  assert.ok(bad.failed.some((f) => /malformed graph event line 2/.test(f.why)), JSON.stringify(bad));
  // The corrupt line is remembered in the cursor: the next run progresses instead of failing forever.
  const again = send(stateDir, ledger);
  assert.ok(!again.failed.some((f) => /malformed/.test(f.why)), JSON.stringify(again));
});

test("a refused event does not advance the cursor and is retried next run", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at: "2026-12-23T00:00:00.000Z" });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), ev(2, "running", "waiting"), ev(3, "completed", "running")].join("\n") + "\n");
  const { ledger } = memoryLedger();
  const first = send(stateDir, ledger);
  assert.equal(first.sent, 2);
  assert.equal(first.refused.length, 1);
  assert.equal(first.refused[0].seq, 3);
  const second = send(stateDir, ledger);
  assert.equal(second.sent, 0);
  assert.deepEqual(second.refused, first.refused);
});
