// The sender against graph logs written by the real appendEvent (needs `npm run build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
// Fails loudly (rather than skipping) when dist/ is missing: a skip would report missing coverage as a pass.
const { appendEvent } = await import(new URL("../../dist/src/session/graph-events.js", import.meta.url));
const test = nodeTest;
import { firstCsvField, isCountOne, lit, sanitizeSnapshotStrings, schemaCreateStatements, send } from "./send.mjs";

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

test("schemaCreateStatements: comments before or inside a CREATE TABLE cannot hide or fragment it", () => {
  const statements = schemaCreateStatements(
    [
      "-- ledger; draft",
      "-- more; draft",
      "CREATE TABLE IF NOT EXISTS a (id VARCHAR); /* ledger; draft */",
      "create table b (id VARCHAR /* inline; draft */, note VARCHAR DEFAULT '; -- not a comment');",
      "-- trailing; draft",
      "CREATE TABLE IF NOT EXISTS c (id VARCHAR)",
    ].join("\n"),
  );
  assert.deepEqual(
    statements.map((s) => s.match(/TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/i)[1]),
    ["a", "b", "c"],
  );
  assert.ok(statements.every((s) => !s.includes("draft")), JSON.stringify(statements));
  assert.ok(statements[1].includes("'; -- not a comment'"), statements[1]);
  const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "schema.sql"), "utf8");
  assert.deepEqual(
    schemaCreateStatements(schema).map((s) => s.match(/TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/i)[1]),
    ["continuum_graphs", "continuum_transitions", "continuum_snapshots", "continuum_receipts"],
  );
});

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
      [4, "LAND", "landed", "ledger://receipts/rcpt-realm-g/w1-6"],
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
    const v = literals[3] ?? "";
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
  assert.ok(hold.includes("'o\\'brien\\\\"), hold);
  assert.ok(hold.includes("\\n\\'; DROP"), hold);
  assert.ok(!hold.includes("\n'; DROP"), hold);
  // Real plane path (SQL literal round-trip via fake bendsql): XState 5.33 persisted snapshot carries top-level .value.
  const savedSnapshots = queries.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((q) => q.includes("INSERT INTO continuum_snapshots"));
  const snapLiterals = [...savedSnapshots.at(-1).matchAll(/'((?:\\.|''|[^'\\])*)'/g)].map((m) => m[1].replace(/\\(.)|''/g, (_, c) => c ?? "'"));
  const persisted = JSON.parse(snapLiterals[5]);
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

test("held->failed partially applied (crash after RESUME) retries only the HOLD", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w1", "running", "waiting"],
    ["w1", "waiting", "failed"],
  ]);
  const { ledger, transitions } = memoryLedger();
  let publishes = 0;
  const origPublish = ledger.publish.bind(ledger);
  ledger.publish = (...args) => {
    publishes += 1;
    if (publishes === 4) throw new Error("jetstream unavailable");
    return origPublish(...args);
  };
  const first = send(stateDir, ledger);
  assert.equal(first.sent, 3);
  assert.equal(first.failed.length, 1);
  const second = send(stateDir, ledger);
  assert.deepEqual(second.refused, []);
  assert.deepEqual([...transitions.values()].map((row) => row.event), ["ACTIVATE", "HOLD", "RESUME", "HOLD"]);
});

test("garbage lock holder is taken over after grace instead of wedging", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  mkdirSync(join(stateDir, "continuum"), { recursive: true });
  writeFileSync(join(stateDir, "continuum", "sender.lock"), "not-a-pid");
  assert.equal(send(stateDir, memoryLedger().ledger).sent, 1);
});

test("a new malformed line at a lower line number is reported, not skipped", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const ev = JSON.stringify({ graphId: "g", seq: 1, worktreeId: "w1", from: "queued", to: "running", at: "2026-12-23T00:00:00.000Z" });
  const logFile = join(stateDir, "graph-events", "g.jsonl");
  writeFileSync(logFile, [ev, "{bad-a", "{bad-b"].join("\n") + "\n");
  const { ledger } = memoryLedger();
  assert.equal(send(stateDir, ledger).failed.filter((f) => /malformed/.test(f.why)).length, 2);
  assert.equal(send(stateDir, ledger).failed.filter((f) => /malformed/.test(f.why)).length, 0);
  const lines = readFileSync(logFile, "utf8").split("\n");
  lines.unshift("{bad-c");
  writeFileSync(logFile, lines.join("\n"));
  assert.ok(send(stateDir, ledger).failed.some((f) => /malformed graph event line 1/.test(f.why)));
});

test("events with invalid at timestamps are malformed, not sent", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const ev = (seq, at) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from: "queued", to: "running", at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, ""), ev(2, "not-a-date")].join("\n") + "\n");
  const report = send(stateDir, memoryLedger().ledger);
  assert.equal(report.sent, 0);
  assert.equal(report.failed.filter((f) => /malformed/.test(f.why)).length, 2);
});

test("the CLI exits 1 when events are refused", (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at: "2026-12-23T00:00:00.000Z" });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), ev(2, "completed", "running")].join("\n") + "\n");
  writeFileSync(join(dir, "pass"), "x\n");
  let status = 0;
  let out = "";
  try {
    out = execFileSync(process.execPath, [SENDER, stateDir], {
      encoding: "utf8",
      env: { ...process.env, CONTINUUM_BENDSQL: "/bin/true", CONTINUUM_PYTHON: "/bin/true", CONTINUUM_PASS_FILE: join(dir, "pass") },
    });
  } catch (error) {
    status = error.status;
    out = error.stdout;
  }
  assert.equal(status, 1);
  assert.equal(JSON.parse(out).refused.length, 1);
});

test("cause null/empty/overlong is normalised, not malformed, and repeated same-type events at one timestamp are distinct", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to, cause) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at, cause });
  writeFileSync(
    join(stateDir, "graph-events", "g.jsonl"),
    [ev(1, "queued", "running", null), ev(2, "running", "waiting", ""), ev(3, "waiting", "running", "x".repeat(2000)), ev(4, "running", "waiting", "again")].join("\n") + "\n",
  );
  const { ledger, transitions } = memoryLedger();
  const report = send(stateDir, ledger);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.refused, []);
  // The second HOLD shares type+at with the first but is a distinct graph event and must be sent.
  assert.deepEqual([...transitions.values()].map((r) => r.event), ["ACTIVATE", "HOLD", "RESUME", "HOLD"]);
  assert.ok([...transitions.values()].at(-1).note.length <= 1024);
});

test("malformed line with no worktreeId stops later lines this run, then progresses next run", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), "{bad", ev(2, "running", "waiting")].join("\n") + "\n");
  const { ledger, transitions } = memoryLedger();
  const first = send(stateDir, ledger);
  assert.equal(first.sent, 1);
  assert.ok(first.failed.some((f) => f.key === "g/?" && /malformed/.test(f.why)), JSON.stringify(first));
  assert.equal(transitions.size, 1);
  const second = send(stateDir, ledger);
  assert.equal(second.sent, 1);
  assert.equal(transitions.size, 2);
});

test("lock release keeps a successor's lock recreated with the same pid (inode differs)", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  const mem = memoryLedger();
  const lock = join(stateDir, "continuum", "sender.lock");
  const origPublish = mem.ledger.publish.bind(mem.ledger);
  mem.ledger.publish = (...args) => {
    rmSync(lock, { force: true });
    writeFileSync(lock, String(process.pid));
    return origPublish(...args);
  };
  assert.equal(send(stateDir, mem.ledger).sent, 1);
  assert.equal(readFileSync(lock, "utf8"), String(process.pid));
});

test("astral cause at the truncation boundary and lone surrogates are normalised, not wedged", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to, cause) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at, cause });
  const cause = "x".repeat(1023) + "\uD83D\uDE00" + "tail";
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), ev(2, "running", "waiting", cause), ev(3, "waiting", "running", "a\ud800b")].join("\n") + "\n");
  const { ledger, transitions } = memoryLedger();
  const report = send(stateDir, ledger);
  assert.deepEqual(report.failed, []);
  const notes = [...transitions.values()].map((r) => r.note ?? "");
  assert.ok(notes[1].includes("\uD83D\uDE00"), notes[1].slice(-10));
  assert.ok([...notes[1]].length <= 1024);
  assert.ok(!notes[1].includes("\uFFFD"));
});

test("already-applied replay after saveSnapshot is not counted as sent", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  const { ledger, transitions, published } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 1);
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.equal(replay.sent, 0);
  assert.equal(transitions.size, 1);
  // Snapshot-ahead does not prove publish: replay republishes under the same Nats-Msg-Id.
  assert.deepEqual(published, ["g/w1:1", "g/w1:1"]);
});

test("lit uses consistent backslash escaping; COUNT parsing tolerates quoted/decimal forms", () => {
  assert.equal(lit("o'brien\\"), "'o\\'brien\\\\'");
  assert.equal(lit("trail\\"), "'trail\\\\'");
  assert.ok(isCountOne(firstCsvField("1")));
  assert.ok(isCountOne(firstCsvField('"1"')));
  assert.ok(isCountOne(firstCsvField("1.0")));
  assert.ok(isCountOne(firstCsvField(" 1 ")));
  assert.ok(isCountOne("1.00"));
  assert.ok(!isCountOne("01") && !isCountOne("1e0") && !isCountOne("+1") && !isCountOne("0x1") && !isCountOne("1."));
  assert.ok(!isCountOne(firstCsvField("0")));
  // Unsupported controls become U+FFFD instead of throwing (never wedge a worktree).
  assert.equal(lit("a\u0001b"), "'a\uFFFDb'");
  assert.equal(lit("a\nb"), "'a\\nb'");
  assert.equal(firstCsvField('"a,b\nc",2'), "a,b\nc");
});

test("out-of-order seq is malformed; a duplicate seq is a distinct transition, not discarded", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(2, "queued", "running"), ev(1, "running", "waiting"), ev(2, "running", "waiting")].join("\n") + "\n");
  const { ledger, transitions } = memoryLedger();
  const report = send(stateDir, ledger);
  assert.equal(report.failed.filter((f) => /malformed/.test(f.why)).length, 1, JSON.stringify(report));
  assert.deepEqual([...transitions.values()].map((r) => r.event), ["ACTIVATE", "HOLD"]);
});

test("replay pre-state is not guessed from a non-immediate history entry across a seq gap", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  mkdirSync(join(stateDir, "continuum"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), ev(2, "running", "failed"), ev(3, "failed", "queued"), ev(5, "queued", "running")].join("\n") + "\n");
  writeFileSync(join(stateDir, "continuum", "cursor.json"), JSON.stringify({ "g/w1": 2 }));
  const { ledger, transitions } = memoryLedger();
  ledger.loadSnapshot = () => ({ value: "active", context: { history: [
    { ref: "g/w1#1:0:ACTIVATE:aaaaaaaaaaaa", from: "proposed", to: "active", event: "ACTIVATE", at },
    { ref: "g/w1#5:0:ACTIVATE:bbbbbbbbbbbb", from: "proposed", to: "active", event: "ACTIVATE", at },
  ] } });
  const replay = send(stateDir, ledger);
  assert.equal(transitions.size, 0);
  assert.ok(replay.refused.some((f) => f.seq === 3 && /requires kernelState/.test(f.why)), JSON.stringify(replay));
});

test("orphan cleanup keeps a .stale- file with non-numeric content (no ownership proof)", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  mkdirSync(join(stateDir, "continuum"), { recursive: true });
  const staleFile = join(stateDir, "continuum", "sender.lock.stale-2147483647");
  writeFileSync(staleFile, "garbage");
  const past = new Date(Date.now() - 120_000);
  utimesSync(staleFile, past, past);
  assert.equal(send(stateDir, memoryLedger().ledger).sent, 1);
  assert.equal(existsSync(staleFile), true);
});

test("queued->paused->failed from proposed is a no-op, never an invented ACTIVATE+HOLD", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "paused"],
    ["w1", "paused", "failed"],
  ]);
  const { ledger, transitions, published } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 0, noop: 2, refused: [], failed: [] });
  assert.equal(transitions.size, 0);
  assert.equal(published.length, 0);
});

test("multi-event replay after cursor loss replans held events from their original kernel state", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w1", "running", "waiting"],
    ["w1", "waiting", "running"],
    ["w1", "running", "completed"],
  ]);
  const { ledger, transitions, published } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 4);
  const before = [...transitions.values()].map((row) => [row.seq, row.event, row.to]);
  published.length = 0;
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.deepEqual(replay, { sent: 0, noop: 4, refused: [], failed: [] });
  assert.deepEqual([...transitions.values()].map((row) => [row.seq, row.event, row.to]), before);
  // Only the last matched history entry is republished on replay; earlier ones are proven
  // published by the later entries' snapshots.
  assert.deepEqual(published, ["g/w1:4"]);
});

test("replay after a later REPROPOSE does not replan an applied RESUME as ACTIVATE", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "running"],
    ["w1", "running", "waiting"],
    ["w1", "waiting", "running"],
    ["w1", "running", "paused"],
    ["w1", "paused", "queued"],
  ]);
  const { ledger, transitions } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 5);
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.deepEqual(replay, { sent: 0, noop: 5, refused: [], failed: [] });
  assert.deepEqual([...transitions.values()].map((row) => row.event), ["ACTIVATE", "HOLD", "RESUME", "HOLD", "REPROPOSE"]);
});

test("replay of a proposed no-op after later activation stays a no-op", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "paused"],
    ["w1", "paused", "failed"],
    ["w1", "failed", "queued"],
    ["w1", "queued", "running"],
  ]);
  const { ledger, transitions } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 1, noop: 3, refused: [], failed: [] });
  rmSync(join(stateDir, "continuum", "cursor.json"));
  assert.deepEqual(send(stateDir, ledger), { sent: 0, noop: 4, refused: [], failed: [] });
  assert.deepEqual([...transitions.values()].map((row) => row.event), ["ACTIVATE"]);
});

test("receipt ids are unambiguous across hyphenated graph/worktree splits", (t) => {
  const stateDir = scratch(t);
  appendEvent(stateDir, "a-b", { worktreeId: "c", from: "queued", to: "running" });
  appendEvent(stateDir, "a-b", { worktreeId: "c", from: "running", to: "completed" });
  appendEvent(stateDir, "a", { worktreeId: "b-c", from: "queued", to: "running" });
  appendEvent(stateDir, "a", { worktreeId: "b-c", from: "running", to: "completed" });
  const { ledger, transitions } = memoryLedger();
  assert.deepEqual(send(stateDir, ledger), { sent: 4, noop: 0, refused: [], failed: [] });
  const refs = [...transitions.values()].filter((row) => row.event === "LAND").map((row) => row.evidenceRef).toSorted();
  assert.deepEqual(refs, ["ledger://receipts/rcpt-realm-a-2db/c-2", "ledger://receipts/rcpt-realm-a/b-2dc-2"]);
  assert.ok(refs.every((ref) => ledger.hasReceipt(ref.slice("ledger://receipts/".length))));
});

test("cause-only log rewrite replays as already-applied, not a wedge", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"], ["w1", "running", "waiting", "original cause"]]);
  const { ledger, transitions } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 2);
  const logFile = join(stateDir, "graph-events", "g.jsonl");
  const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  lines[1].cause = "edited cause";
  writeFileSync(logFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.deepEqual(replay.refused, []);
  assert.equal(transitions.size, 2);
});

test("malformed line from another graph does not stop this graph's worktree", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at });
  const foreign = JSON.stringify({ graphId: "other", seq: 1, worktreeId: "w1", from: "queued", to: "running", at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), foreign, ev(2, "running", "waiting")].join("\n") + "\n");
  const { ledger } = memoryLedger();
  const first = send(stateDir, ledger);
  assert.ok(first.failed.some((f) => f.key === "g/?" && /graphId mismatch: line has other, file is g/.test(f.why)), JSON.stringify(first));
  assert.ok(!first.failed.some((f) => f.key === "g/w1"));
  assert.equal(send(stateDir, ledger).sent, 1);
});

test("truncated replay with later history but unknown pre-state refuses instead of guessing proposed", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [
    ["w1", "queued", "paused"],
    ["w1", "paused", "failed"],
    ["w1", "failed", "queued"],
    ["w1", "queued", "running"],
  ]);
  const { ledger } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 1);
  const logFile = join(stateDir, "graph-events", "g.jsonl");
  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  writeFileSync(logFile, lines.slice(2).join("\n") + "\n"); // drop the queued->paused/failed proof
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.equal(replay.sent, 0);
  assert.ok(replay.refused.some((f) => f.seq === 3), JSON.stringify(replay));
});

test("saveSnapshot failure after successful publish retries without duplicating transitions", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"]]);
  const { ledger, transitions, published } = memoryLedger();
  const origSave = ledger.saveSnapshot;
  let failSave = true;
  ledger.saveSnapshot = (...args) => { if (failSave) { failSave = false; throw new Error("snapshot store unavailable"); } return origSave(...args); };
  const first = send(stateDir, ledger);
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0].why, /snapshot store unavailable/);
  assert.equal(transitions.size, 1); // record+publish landed, only snapshot is missing
  assert.deepEqual(published, ["g/w1:1"]);
  const second = send(stateDir, ledger);
  assert.deepEqual(second.refused, []);
  assert.equal(transitions.size, 1);
  assert.equal(second.sent, 1);
});

test("blank log lines are skipped silently, not malformed", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "graph-events"), { recursive: true });
  const at = "2026-12-23T00:00:00.000Z";
  const ev = (seq, from, to) => JSON.stringify({ graphId: "g", seq, worktreeId: "w1", from, to, at });
  writeFileSync(join(stateDir, "graph-events", "g.jsonl"), [ev(1, "queued", "running"), "", ev(2, "running", "waiting")].join("\n") + "\n\n");
  const { ledger, transitions } = memoryLedger();
  const report = send(stateDir, ledger);
  assert.deepEqual(report.failed, []);
  assert.equal(transitions.size, 2);
});

test("cursor-loss replay starting mid-log at paused->running resumes from the held snapshot", (t) => {
  const stateDir = scratch(t);
  record(stateDir, [["w1", "queued", "running"], ["w1", "running", "paused"]]);
  const { ledger, transitions } = memoryLedger();
  assert.equal(send(stateDir, ledger).sent, 2); // snapshot now held (not proposed)
  const logFile = join(stateDir, "graph-events", "g.jsonl");
  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  const resumed = JSON.stringify({ graphId: "g", seq: 3, worktreeId: "w1", from: "paused", to: "running", at: "2026-12-23T00:01:00.000Z" });
  writeFileSync(logFile, [resumed].join("\n") + "\n"); // log now starts at seq 3; no queued->paused proof in-loop
  rmSync(join(stateDir, "continuum", "cursor.json"));
  const replay = send(stateDir, ledger);
  assert.deepEqual(replay.refused, []);
  assert.deepEqual([...transitions.values()].map((r) => r.event), ["ACTIVATE", "HOLD", "RESUME"]);
});

test("schemaCreateStatements keeps -- inside a DEFAULT expression (not a comment without following whitespace)", () => {
  const statements = schemaCreateStatements("CREATE TABLE d (n INT DEFAULT 1--2, m INT);");
  assert.equal(statements.length, 1);
  assert.ok(statements[0].includes("1--2") && statements[0].includes("m INT"), statements[0]);
});

test("loaded snapshots are lone-surrogate sanitised once (lit no longer mutates them)", () => {
  assert.deepEqual(sanitizeSnapshotStrings({ context: { holdReason: "a\ud800b", history: ["x\udc00y"] } }), { context: { holdReason: "a\uFFFDb", history: ["x\uFFFDy"] } });
});

test("non-object cursor JSON is the documented corrupt-cursor error", (t) => {
  for (const content of ["[]", "null", "123", "\"x\""]) {
    const stateDir = scratch(t);
    record(stateDir, [["w1", "queued", "running"]]);
    mkdirSync(join(stateDir, "continuum"), { recursive: true });
    writeFileSync(join(stateDir, "continuum", "cursor.json"), content);
    assert.throws(() => send(stateDir, memoryLedger().ledger), /corrupt cursor file/, content);
  }
});
