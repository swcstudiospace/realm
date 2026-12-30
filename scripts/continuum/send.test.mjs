// The sender against ledgers written by the real continuum API (needs `npm run build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openContinuum } from "../../dist/src/continuum/ledger.js";
import { send } from "./send.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SENDER = join(HERE, "send.mjs");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "continuum-send-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function started(stateDir, nodeId, resolveEvidence) {
  // The compiled module's inferred types make every hold option required, so the optional ones are declared here.
  const ledger =
    /** @type {ReturnType<typeof openContinuum> & { hold(graphId: string, nodeId: string, hold: { reason: string }): unknown }} */ (
      openContinuum({ stateDir, resolveEvidence })
    );
  ledger.propose("g", nodeId, { title: nodeId, owner: "test" });
  ledger.activate("g", nodeId);
  return ledger;
}

// An in-memory plane with the same contract as the real one. Receipts exist only when a test adds them.
function memoryPlane() {
  const transitions = new Map();
  const snapshots = new Map();
  const published = [];
  const receipts = new Set();
  const plane = {
    failNextPublish: false,
    ensureSchema() {},
    ensureGraph() {},
    hasReceipt: (id) => receipts.has(id),
    recordTransition(row) {
      const key = `${row.nodeId}#${row.seq}`;
      const held = transitions.get(key);
      if (held !== undefined && held.event !== row.event) throw new Error(`conflicting row ${row.seq}`);
      transitions.set(key, held ?? row);
    },
    publish(nodeId, seq) {
      if (plane.failNextPublish) {
        plane.failNextPublish = false;
        throw new Error("jetstream unavailable");
      }
      published.push(`${nodeId.split("/")[1]}:${seq}`);
    },
    saveSnapshot: (saved) => snapshots.set(saved.nodeId.split("/")[1], saved),
  };
  return { plane, transitions, snapshots, published, receipts };
}

test("a node's transitions are sent once, in order, with a restorable snapshot", async (t) => {
  const stateDir = scratch(t);
  const ledger = started(stateDir, "n", () => true);
  ledger.gate("g", "n", "ship?");
  ledger.hold("g", "n", { reason: "later" });
  ledger.resume("g", "n");
  ledger.approve("g", "n");
  await ledger.land("g", "n", "receipt:abc");
  const { plane, transitions, snapshots } = memoryPlane();
  assert.deepEqual(send(stateDir, plane), { sent: 6, failed: [] });
  assert.deepEqual(
    [...transitions.values()].map((row) => [row.seq, row.event, row.to, row.origin, row.evidenceRef]),
    [
      [1, "ACTIVATE", "active", "", ""],
      [2, "GATE", "gated", "", ""],
      [3, "HOLD", "held", "gated", ""],
      [4, "RESUME", "gated", "", ""],
      [5, "GATE_APPROVE", "active", "", ""],
      [6, "LAND", "landed", "", "receipt:abc"],
    ],
  );
  const { snapshot } = snapshots.get("n");
  assert.equal(snapshot.status, "done");
  assert.equal(snapshot.value, "landed");
  assert.equal(snapshot.context.evidenceRef, "receipt:abc");
  assert.equal(snapshot.context.history.length, 6);
  assert.deepEqual(send(stateDir, plane), { sent: 0, failed: [] });
});

test("a failed publish stops that node, and the next run resumes it without duplicates", (t) => {
  const stateDir = scratch(t);
  started(stateDir, "a").hold("g", "a", { reason: "wait" });
  started(stateDir, "b");
  const { plane, transitions, published } = memoryPlane();
  plane.failNextPublish = true;
  const first = send(stateDir, plane);
  assert.equal(first.sent, 1);
  assert.deepEqual(first.failed, [{ key: "g/a", why: "jetstream unavailable" }]);
  assert.deepEqual(send(stateDir, plane), { sent: 2, failed: [] });
  assert.deepEqual(published, ["b:1", "a:1", "a:2"]);
  assert.equal(transitions.size, 3);
});

test("an estate receipt ref that does not resolve holds the landing until another producer writes it", async (t) => {
  const stateDir = scratch(t);
  await started(stateDir, "n", () => true).land("g", "n", "ledger://receipts/r1");
  const { plane, receipts, transitions } = memoryPlane();
  const first = send(stateDir, plane);
  assert.equal(first.sent, 1);
  assert.match(first.failed[0].why, /does not resolve/);
  assert.equal(transitions.size, 1);
  receipts.add("r1");
  assert.deepEqual(send(stateDir, plane), { sent: 1, failed: [] });
});

test("two state directories never share an estate node", (t) => {
  const ids = [scratch(t), scratch(t)].map((stateDir) => {
    started(stateDir, "n");
    const { plane, transitions } = memoryPlane();
    send(stateDir, plane);
    return [...transitions.values()][0].nodeId;
  });
  assert.notEqual(ids[0], ids[1]);
});

test("the command line sends statements on stdin and keeps the password off argv", (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  started(stateDir, "n").hold("g", "n", { reason: "o'brien\\\n" });
  const log = join(dir, "calls.log");
  const bendsql = `#!/usr/bin/env node
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), input, password: process.env.BENDSQL_PASSWORD }) + "\\n");
if (input.includes("SELECT COUNT(*), COUNT_IF")) process.stdout.write("0\\t0\\n");
else if (input.includes("SELECT COUNT(*)")) process.stdout.write("0\\n");
`;
  writeFileSync(join(dir, "bendsql.cjs"), bendsql);
  writeFileSync(join(dir, "python"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "bendsql.cjs"), 0o755);
  chmodSync(join(dir, "python"), 0o755);
  writeFileSync(join(dir, "pass"), "pw-only-in-env@:/#%\n");
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    CONTINUUM_BENDSQL: join(dir, "bendsql.cjs"),
    CONTINUUM_PYTHON: join(dir, "python"),
    CONTINUUM_PASS_FILE: join(dir, "pass"),
  };
  delete env.CONTINUUM_DATABEND_HOST;
  const out = execFileSync(process.execPath, [SENDER, stateDir], { encoding: "utf8", env });
  assert.deepEqual(JSON.parse(out), { sent: 2, failed: [] });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  for (const call of calls) {
    assert.equal(call.password, "pw-only-in-env@:/#%");
    assert.ok(!call.argv.join(" ").includes("pw-only-in-env") && !call.argv.join(" ").includes("SELECT"));
    assert.equal(call.argv[call.argv.indexOf("--tls") + 1], "false");
  }
  const inputs = calls.map((call) => call.input);
  assert.ok(!inputs.some((input) => input.includes("INSERT INTO continuum_receipts")));
  const hold = inputs.find((input) => input.includes("INSERT INTO continuum_transitions") && input.includes("'HOLD'"));
  assert.ok(hold.includes("'o''brien\\\\\\n'"), hold);

  // A host off this machine is never sent the password in the clear.
  rmSync(log);
  started(stateDir, "remote");
  execFileSync(process.execPath, [SENDER, stateDir], { env: { ...env, CONTINUUM_DATABEND_HOST: "db.example.com" } });
  for (const line of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
    const { argv } = JSON.parse(line);
    assert.equal(argv[argv.indexOf("--tls") + 1], "true");
  }
});

test("the publisher takes its token only from the authorization block of the NATS conf", (t) => {
  const conf = join(scratch(t), "nats.conf");
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, CONTINUUM_NATS_CONF: conf, PYTHONDONTWRITEBYTECODE: "1" };
  delete env.CONTINUUM_NATS_TOKEN_FILE;
  const token = () =>
    execFileSync("python3", ["-c", "import publish; print(publish.extract_token())"], { cwd: HERE, env, stdio: "pipe" })
      .toString()
      .trim();
  writeFileSync(conf, 'leafnodes { token: "other" }\nauthorization { token: s3cret}\n');
  assert.equal(token(), "s3cret");
  writeFileSync(conf, 'leafnodes { token: "other" }\nauthorization {\n  timeout: 1\n}\n');
  assert.throws(token, /no token found/);
});

test("the publisher refuses to send its token off this machine without TLS", () => {
  const check = (url) =>
    execFileSync("python3", ["-c", "import publish, sys; publish.check_transport(sys.argv[1])", url], {
      cwd: HERE,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: "pipe",
    });
  for (const url of ["nats://127.0.0.1:4422", "localhost:4422", "nats://[::1]:4422", "tls://nats.example.com:4222"]) check(url);
  for (const url of ["nats://nats.example.com:4222", "nats.example.com:4222"]) assert.throws(() => check(url), /needs a tls/);
  assert.throws(
    () => execFileSync("python3", [join(HERE, "publish.py"), "s", "f", "id"], {
      env: { ...process.env, CONTINUUM_NATS_URL: "nats://nats.example.com:4222", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: "pipe",
    }),
    /needs a tls/,
  );
});
