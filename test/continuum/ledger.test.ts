import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openContinuum, type ContinuumOptions } from "../../src/continuum/ledger.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";

const ABOUT = { title: "heal the gateway", owner: "heal" };

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-continuum-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const ledgerFile = (stateDir: string): string => join(stateDir, "continuum", "graphs", "g", "ledger.jsonl");

const refused = (code: ErrorCode) => (error: unknown) => error instanceof RealmError && error.code === code;

function open(stateDir: string, options: Omit<ContinuumOptions, "stateDir"> = {}) {
  return openContinuum({ stateDir, ...options });
}

void test("a node's state, hold and history survive a restart", (t) => {
  const stateDir = scratch(t);
  const first = open(stateDir);
  first.propose("g", "n", ABOUT);
  first.activate("g", "n");
  first.gate("g", "n", "retry again?");
  first.hold("g", "n", { reason: "cooldown", blocked: true, notBefore: "2999-01-01T00:00:00.000Z" });

  const second = open(stateDir);
  assert.deepEqual(second.graphs(), ["g"]);
  const node = second.node("g", "n");
  assert.equal(node?.state, "held");
  assert.equal(node.holdOrigin, "gated");
  assert.equal(node.holdReason, "cooldown");
  assert.equal(node.gateQuestion, "retry again?");
  assert.deepEqual(node.history.map((step) => [step.seq, step.event.type, step.to]), [
    [1, "ACTIVATE", "active"],
    [2, "GATE", "gated"],
    [3, "BLOCK", "held"],
  ]);
  assert.throws(() => second.resume("g", "n"), refused("REALM_INVALID_TRANSITION"));
  assert.equal(statSync(ledgerFile(stateDir)).mode & 0o777, 0o600);
});

void test("writers sharing a graph act on the current state, and a refusal writes nothing", (t) => {
  const stateDir = scratch(t);
  const a = open(stateDir);
  const b = open(stateDir);
  a.propose("g", "n", ABOUT);
  b.activate("g", "n");
  a.hold("g", "n", { reason: "wait" });
  const before = readFileSync(ledgerFile(stateDir), "utf8");
  assert.throws(() => b.gate("g", "n", "q"), refused("REALM_INVALID_TRANSITION"));
  assert.throws(() => b.activate("g", "other"), refused("REALM_INVALID_TRANSITION"));
  assert.throws(() => b.hold("g", "n", { reason: "" }), refused("SCHEMA_INVALID"));
  assert.throws(() => b.propose("g", "n", { ...ABOUT, owner: "someone else" }), refused("REALM_INVALID_TRANSITION"));
  assert.equal(b.propose("g", "n", ABOUT).state, "held");
  assert.equal(readFileSync(ledgerFile(stateDir), "utf8"), before);
  assert.throws(() => a.propose("../g", "n", ABOUT), refused("SCHEMA_INVALID"));
  assert.deepEqual(readdirSync(stateDir), ["continuum"]);
});

void test("landing needs evidence the resolver accepts", async (t) => {
  const stateDir = scratch(t);
  const start = open(stateDir);
  start.propose("g", "n", ABOUT);
  start.activate("g", "n");
  await assert.rejects(start.land("g", "n", "receipt:1"), refused("REALM_INVALID_TRANSITION"));
  const ledger = open(stateDir, { resolveEvidence: (ref) => ref === "receipt:1" });
  await assert.rejects(ledger.land("g", "n", "receipt:2"), refused("REALM_INVALID_TRANSITION"));
  await assert.rejects(ledger.land("g", "n", ""), refused("SCHEMA_INVALID"));
  assert.equal(ledger.node("g", "n")?.state, "active");
  const landed = await ledger.land("g", "n", "receipt:1");
  assert.equal(landed.state, "landed");
  assert.equal(open(stateDir).node("g", "n")?.evidenceRef, "receipt:1");
});

void test("a slow resolver times out, and evidence never lands a node that moved while it was checked", async (t) => {
  const stateDir = scratch(t);
  const slow = open(stateDir, {
    resolveEvidence: () => new Promise<boolean>(() => undefined),
    evidenceTimeoutMs: 20,
  });
  slow.propose("g", "n", ABOUT);
  slow.activate("g", "n");
  await assert.rejects(slow.land("g", "n", "receipt:1"), refused("TOOL_TIMEOUT"));

  const other = open(stateDir);
  const racing = open(stateDir, {
    resolveEvidence: () => {
      other.hold("g", "n", { reason: "restart" });
      other.resume("g", "n");
      return true;
    },
  });
  await assert.rejects(racing.land("g", "n", "receipt:1"), refused("REALM_INVALID_TRANSITION"));
  assert.equal(racing.node("g", "n")?.state, "active");
});

void test("an uncommitted tail is ignored and cut off; a committed line that does not replay is refused", (t) => {
  const stateDir = scratch(t);
  const ledger = open(stateDir);
  ledger.propose("g", "n", ABOUT);
  ledger.activate("g", "n");
  appendFileSync(ledgerFile(stateDir), '{"kind":"transition","nodeId":"n","seq":2');
  assert.equal(open(stateDir).node("g", "n")?.state, "active");
  assert.equal(ledger.hold("g", "n", { reason: "wait" }).history.length, 2);
  assert.equal(open(stateDir).node("g", "n")?.state, "held");

  appendFileSync(
    ledgerFile(stateDir),
    `${JSON.stringify({ kind: "transition", nodeId: "n", seq: 3, from: "active", to: "gated", at: "2026-12-24T00:00:00.000Z", event: { type: "GATE", question: "q" } })}\n`,
  );
  assert.throws(() => ledger.node("g", "n"), refused("SCHEMA_INVALID"));
  assert.throws(() => open(stateDir).resume("g", "n"), refused("SCHEMA_INVALID"));
});

void test("a file where a graph directory belongs is refused as malformed, not as a raw fs error", (t) => {
  const stateDir = scratch(t);
  mkdirSync(join(stateDir, "continuum", "graphs"), { recursive: true });
  writeFileSync(join(stateDir, "continuum", "graphs", "g"), "");
  assert.throws(() => open(stateDir).propose("g", "n", ABOUT), refused("SCHEMA_INVALID"));

  const blocked = join(stateDir, "file");
  writeFileSync(blocked, "");
  assert.throws(() => open(blocked).propose("g", "n", ABOUT), refused("SCHEMA_INVALID"));
});
