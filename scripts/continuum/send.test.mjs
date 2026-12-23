// The sender against graph logs written by the real appendEvent (needs `npm run build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { appendEvent } from "../../dist/src/session/graph-events.js";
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
    ["w1", "running", "waiting", "o'brien\\\0"],
  ]);
  const log = join(dir, "queries.log");
  // Stand-in bendsql: logs each query and replays the last saved snapshot, so the HOLD drives a restored actor.
  const bendsql = `#!/usr/bin/env node
const fs = require("node:fs");
const query = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(query) + "\\n");
if (query.includes("SELECT snapshot FROM continuum_snapshots")) {
  const saved = fs.readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((q) => q.includes("INSERT INTO continuum_snapshots")).at(-1);
  if (saved) {
    const literals = [...saved.matchAll(/'((?:\\\\.|''|[^'\\\\])*)'/g)].map((m) => m[1].replace(/\\\\(.)|''/g, (_, c) => c ?? "'"));
    process.stdout.write(literals[6] ?? "");
  }
}
`;
  writeFileSync(join(dir, "bendsql"), bendsql);
  writeFileSync(join(dir, "python"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "bendsql"), 0o755);
  chmodSync(join(dir, "python"), 0o755);
  writeFileSync(join(dir, "pass"), "pw-only-in-env\n");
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
  assert.ok(!queries.includes("pw-only-in-env"));
  const hold = queries.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .find((query) => query.includes("INSERT INTO continuum_transitions") && query.includes("'HOLD'"));
  assert.ok(hold.includes("'o''brien\\\\\\0'"), hold);
});
