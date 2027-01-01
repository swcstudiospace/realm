// Continuum adapter pins (Graph Phase Continuum upgrade, Wave 5). The pure
// planner is proved over EVERY legal (from, to) pair in graph-states.ts:
// each pair must map to the kernel events, the documented no-op, or the
// refusal that kernel/adapters/realm.md prescribes. The disabled-adapter
// test pins the strangler seam: with REALM_CONTINUUM_ADAPTER unset the
// mirror is inert and appendEvent's hook changes nothing.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  GRAPH_STATES,
  deriveNodeId,
  initContinuumAdapter,
  isEnabled,
  kernelStateFor,
  mirrorEvent,
  mirrorGraphTransition,
  planKernelEvents,
  sanitiseSegment,
  type MappingPlan,
} from "../../src/session/graph-continuum-adapter.js";
import { isLegalTransition, type GraphState } from "../../src/session/graph-states.js";

const AT = "2026-12-23T00:00:00.000Z";

type Expectation =
  | { kind: "events"; events: string[] }
  | { kind: "noop" }
  | { kind: "refused" };

// The full legal-pair table (graph-states.ts TRANSITIONS), each row's
// expected planner outcome per kernel/adapters/realm.md.
const EXPECTED: Readonly<Record<string, Expectation>> = Object.freeze({
  "queued->running": { kind: "events", events: ["ACTIVATE"] },
  "queued->paused": { kind: "noop" },
  "queued->failed": { kind: "noop" },
  "running->waiting": { kind: "events", events: ["HOLD"] },
  "running->reconciling": { kind: "noop" },
  "running->conflicted": { kind: "events", events: ["BLOCK"] },
  "running->paused": { kind: "events", events: ["HOLD"] },
  "running->failed": { kind: "events", events: ["HOLD"] },
  "running->completed": { kind: "events", events: ["LAND"] },
  "waiting->running": { kind: "events", events: ["RESUME"] },
  "waiting->paused": { kind: "noop" },
  "waiting->failed": { kind: "noop" },
  "reconciling->running": { kind: "noop" },
  "reconciling->conflicted": { kind: "events", events: ["BLOCK"] },
  "reconciling->failed": { kind: "events", events: ["HOLD"] },
  "reconciling->completed": { kind: "events", events: ["LAND"] },
  "conflicted->reconciling": { kind: "events", events: ["RESUME"] },
  "conflicted->paused": { kind: "noop" },
  "conflicted->failed": { kind: "noop" },
  "paused->queued": { kind: "events", events: ["REPROPOSE"] },
  "paused->running": { kind: "events", events: ["RESUME"] },
  "paused->failed": { kind: "noop" },
  "failed->queued": { kind: "events", events: ["REPROPOSE"] },
});

function planFor(from: GraphState, to: GraphState, cause?: string): MappingPlan {
  return planKernelEvents({ from, to, ...(cause === undefined ? {} : { cause }) }, AT);
}

void test("planner covers every legal (from, to) pair per the adapter spec", () => {
  let legal = 0;
  for (const from of GRAPH_STATES) {
    for (const to of GRAPH_STATES) {
      if (!isLegalTransition(from, to)) continue;
      legal++;
      const key = `${from}->${to}`;
      const expected = EXPECTED[key];
      assert.ok(expected, `no expectation recorded for legal pair ${key}`);
      const plan = planFor(from, to);
      assert.equal(plan.kind, expected.kind, `${key}: expected kind ${expected.kind}, got ${plan.kind}`);
      if (expected.kind === "events" && plan.kind === "events") {
        assert.deepEqual(
          plan.events.map((e) => e.type),
          expected.events,
          `${key}: event sequence`,
        );
      }
    }
  }
  // The expectation table is exactly the legal set: 23 legal pairs.
  assert.equal(legal, Object.keys(EXPECTED).length);
  assert.equal(legal, 23);
});

void test("illegal pairs are refused, never guessed", () => {
  for (const [from, to] of [
    ["queued", "completed"],
    ["queued", "waiting"],
    ["waiting", "completed"],
    ["failed", "running"],
    ["completed", "running"],
    ["completed", "queued"],
  ] as Array<[GraphState, GraphState]>) {
    assert.equal(isLegalTransition(from, to), false, `${from}->${to} should be illegal locally`);
    const plan = planFor(from, to);
    assert.equal(plan.kind, "refused", `${from}->${to}`);
  }
});

void test("hold reasons carry the cause, defaulting to the graph move", () => {
  const withCause = planFor("running", "waiting", "waiting on review");
  assert.ok(withCause.kind === "events");
  assert.ok(withCause.events[0]?.type === "HOLD" && withCause.events[0].reason === "waiting on review");
  const noCause = planFor("running", "paused");
  assert.ok(noCause.kind === "events");
  assert.ok(noCause.events[0]?.type === "HOLD" && noCause.events[0].reason === "graph running->paused");
  const block = planFor("reconciling", "conflicted", "digest mismatch");
  assert.ok(block.kind === "events");
  assert.ok(block.events[0]?.type === "BLOCK" && block.events[0].reason === "digest mismatch");
});

void test("failure holds note kind=failure in the reason text", () => {
  for (const from of ["running", "reconciling"] as GraphState[]) {
    const plan = planFor(from, "failed", "worker exited 1");
    assert.ok(plan.kind === "events");
    const hold = plan.events[0];
    assert.ok(hold?.type === "HOLD");
    assert.ok(hold.reason.includes("kind=failure"), hold.reason);
    assert.ok(hold.reason.includes("worker exited 1"));
  }
});

void test("LAND is planned with an empty placeholder ref (the mirror seeds the receipt)", () => {
  const plan = planFor("running", "completed");
  assert.ok(plan.kind === "events");
  assert.ok(plan.events[0]?.type === "LAND" && plan.events[0].evidenceRef === "");
});

void test("state map matches kernel/adapters/realm.md", () => {
  assert.equal(kernelStateFor("queued"), "proposed");
  assert.equal(kernelStateFor("running"), "active");
  assert.equal(kernelStateFor("reconciling"), "active");
  assert.equal(kernelStateFor("waiting"), "held");
  assert.equal(kernelStateFor("paused"), "held");
  assert.equal(kernelStateFor("conflicted"), "held");
  assert.equal(kernelStateFor("failed"), "held");
  assert.equal(kernelStateFor("completed"), "landed");
});

void test("node identity is sanitised (no dots or whitespace in either segment)", () => {
  assert.equal(sanitiseSegment("a.b c\td"), "a-b-c-d");
  assert.equal(deriveNodeId("g.1 x", "wt.2"), "g-1-x/wt-2");
  // Realm ids are already SAFE_ID; sanitising is a no-op for them.
  assert.equal(deriveNodeId("realm-w5-conf-1", "wt-alpha"), "realm-w5-conf-1/wt-alpha");
});

void test("the adapter is inert unless REALM_CONTINUUM_ADAPTER is exactly '1'", () => {
  assert.equal(isEnabled({}), false);
  assert.equal(isEnabled({ REALM_CONTINUUM_ADAPTER: "0" }), false);
  assert.equal(isEnabled({ REALM_CONTINUUM_ADAPTER: "true" }), false);
  assert.equal(isEnabled({ REALM_CONTINUUM_ADAPTER: "1" }), true);
});

void test("an adapter nobody initialised: mirrorGraphTransition is a no-op refusal and never throws", (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  assert.equal(initContinuumAdapter({ REALM_CONTINUUM_ADAPTER: "1" }), false);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /HOME is not set/);
  assert.equal(initContinuumAdapter({}), false);
  assert.equal(warned.mock.callCount(), 1);
  const results = mirrorGraphTransition({
    seq: 1,
    graphId: "g-disabled",
    worktreeId: "wt-a",
    from: "queued",
    to: "running",
    at: AT,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.refused, true);
  assert.match(results[0].why ?? "", /disabled/);
});

void test("enabled: only legal transitions with resolved evidence reach the ledger, and the password never reaches argv", () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-continuum-test-"));
  const log = join(dir, "argv.log");
  const script = (name: string, body: string): string => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  writeFileSync(join(dir, "pass"), "pw-only-in-env");
  const seen = join(dir, "child-env.log");
  const env: Record<string, string> = {
    REALM_CONTINUUM_ADAPTER: "1",
    PATH: "/usr/bin:/bin",
    HOME: dir,
    UNRELATED_SECRET: "never-handed-on",
    PYTHONPATH: join(dir, "poison"),
    CONTINUUM_BENDSQL: script("bendsql", `printf '%s\\n' "$*" >> '${log}'\nenv >> '${seen}'`),
    CONTINUUM_PYTHON: script("python", "echo seq=1"),
    CONTINUUM_PASS_FILE: join(dir, "pass"),
    CONTINUUM_OUTBOX: join(dir, "outbox.jsonl"),
  };
  try {
    assert.equal(initContinuumAdapter(env), true);
    const node = `test-${String(process.pid)}/wt`;
    // Changing the caller's object after init changes nothing.
    env["CONTINUUM_BENDSQL"] = "/nonexistent/bendsql";
    const at = "2026-12-23T00:00:00.000Z";
    assert.equal(mirrorEvent(node, { type: "GATE_APPROVE", at }).refused, true);
    assert.deepEqual({ ...mirrorEvent(node, { type: "ACTIVATE", at }), seq: undefined }, { nodeId: node, event: "ACTIVATE", refused: false, seq: undefined, toState: "active" });
    assert.match(mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/none" }).why ?? "", /does not resolve/);
    const argv = readFileSync(log, "utf8");
    assert.equal(argv.match(/INSERT INTO continuum_transitions/g)?.length, 1);
    assert.doesNotMatch(argv, /pw-only-in-env/);
    const childSaw = readFileSync(seen, "utf8");
    assert.match(childSaw, /^BENDSQL_DSN=/m);
    assert.doesNotMatch(childSaw, /never-handed-on/);
    assert.doesNotMatch(childSaw, /^PYTHONPATH=/m);
  } finally {
    assert.equal(initContinuumAdapter({}), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
