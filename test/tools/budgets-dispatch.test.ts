import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceededError } from "../../src/core/budgets.js";
import { ERROR_CATALOGUE } from "../../src/core/errors.js";
import { createEventEmitter } from "../../src/events/emitter.js";
import type { EventDraft } from "../../src/events/envelope.js";
import type { EventSink } from "../../src/events/sink.js";
import { createRealmHandle, type CreateRealmHandleOptions, type RealmHandle } from "../../src/realm/compose.js";
import { OpenShellRunnerError, type OpenShellRunOptions } from "../../src/runtime/openshell.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { refusal } from "../support/fake-tools.js";

// End to end through the composition root: the real controller, dispatcher, audit log and budget gate, with the runner and the
// execution service as the only doubles (the same seams test/realm/compose.test.ts uses). No container or process starts.

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-10-21T09:30:00.000Z";
const SESSION = "sess-budgets";

interface Fixture {
  readonly base: string;
  readonly ws: string;
  readonly stateDir: string;
}

function makeDirs(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-budgets-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  return { base, ws, stateDir: join(base, "state") };
}

function optionsFor(fixture: Fixture, policy: Record<string, unknown>, extra: Partial<CreateRealmHandleOptions> = {}): CreateRealmHandleOptions {
  const policyPath = join(fixture.base, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ mode: "fail-closed", workspaceRoots: [fixture.ws], ...policy }));
  return {
    runtimeInput: { image: IMAGE, stateDir: fixture.stateDir, workspaceRoot: fixture.ws },
    policyPath,
    sessionId: SESSION,
    exec: new FakeExecutionService(),
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    ...extra,
  };
}

// Brings the session to active, as an exec or a write under fail-closed requires.
async function activate(handle: RealmHandle, fixture: Fixture): Promise<void> {
  const snapshot = await handle.controller.create(fixture.ws);
  assert.equal(snapshot.state, "active");
}

function auditLines(fixture: Fixture): Record<string, unknown>[] {
  const file = join(fixture.stateDir, "audit", `${SESSION}.jsonl`);
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function budgetLines(fixture: Fixture): Record<string, unknown>[] {
  return auditLines(fixture).filter((line) => typeof line["tool"] === "string" && line["tool"].startsWith("budget."));
}

// A sink that keeps every draft the emitter hands it, so the real emitter's bus bridge and the budget reporter's events are
// observed as they would be delivered.
function recordingEvents(drafts: EventDraft[]): ReturnType<typeof createEventEmitter> {
  const sink: EventSink = {
    deliver(draft) {
      drafts.push(draft);
      return {
        ok: true,
        envelope: {
          schemaVersion: 1,
          eventId: `event-${String(drafts.length)}`,
          name: draft.name,
          sessionId: draft.sessionId,
          seq: drafts.length,
          correlationId: draft.correlationId,
          ts: draft.ts,
          payload: draft.payload,
        },
      };
    },
  };
  return createEventEmitter({ sink, clock: () => new Date(CLOCK_ISO) });
}

const WRITE_POLICY = { budgets: { writeBytesPerMin: 1024 } };

// ---- write budget --------------------------------------------------------------------------------------------------

void test("a write that would take the minute past writeBytesPerMin is refused with BUDGET_EXCEEDED, is not written and is audited", async (t) => {
  const fixture = makeDirs(t);
  const handle = createRealmHandle(optionsFor(fixture, WRITE_POLICY));
  try {
    await activate(handle, fixture);
    const first = await handle.dispatcher.call({ write: { path: "a.txt", content: "x".repeat(600) } });
    assert.equal(first.outcome, "done");
    assert.equal(readFileSync(join(fixture.ws, "a.txt"), "utf8"), "x".repeat(600));

    const second = await handle.dispatcher.call({ write: { path: "b.txt", content: "y".repeat(600) } });
    assert.deepEqual(second, refusal("write", "BUDGET_EXCEEDED", false));
    assert.equal(existsSync(join(fixture.ws, "b.txt")), false, "a refused write leaves nothing behind");

    const lines = budgetLines(fixture);
    assert.equal(lines.length, 1, "one hard breach line, and no soft line for the 600 byte write");
    assert.equal(lines[0]?.["tool"], "budget.hard.writeBytesPerMin");
    assert.equal(lines[0]["outcome"], "BUDGET_EXCEEDED");
    assert.equal(lines[0]["sessionId"], SESSION);
  } finally {
    await handle.close();
  }
});

void test("a write crossing softRatio is allowed and audited as a soft breach", async (t) => {
  const fixture = makeDirs(t);
  const handle = createRealmHandle(optionsFor(fixture, { budgets: { writeBytesPerMin: 1024, softRatio: 0.5 } }));
  try {
    await activate(handle, fixture);
    const written = await handle.dispatcher.call({ write: { path: "a.txt", content: "x".repeat(600) } });
    assert.equal(written.outcome, "done");
    const lines = budgetLines(fixture);
    assert.deepEqual(
      lines.map((line) => [line["tool"], line["outcome"]]),
      [["budget.soft.writeBytesPerMin", "ok"]],
    );
  } finally {
    await handle.close();
  }
});

void test("a hard write breach is emitted as realm.budget.breach through the events emitter", async (t) => {
  const fixture = makeDirs(t);
  const drafts: EventDraft[] = [];
  const handle = createRealmHandle(optionsFor(fixture, WRITE_POLICY, { events: recordingEvents(drafts) }));
  try {
    await activate(handle, fixture);
    await handle.dispatcher.call({ write: { path: "a.txt", content: "x".repeat(600) } });
    await handle.dispatcher.call({ write: { path: "b.txt", content: "y".repeat(600) } });
    const breaches = drafts.filter((draft) => draft.name === "realm.budget.breach");
    assert.equal(breaches.length, 1);
    assert.equal(breaches[0]?.sessionId, SESSION);
    assert.deepEqual(breaches[0].payload, { dimension: "writeBytesPerMin", level: "hard", limit: 1024, observed: 1200, unit: "bytes/min" });
    assert.ok(breaches[0].correlationId.length > 0);
  } finally {
    await handle.close();
  }
});

void test("a policy with no budgets key builds no gate and no write is limited", async (t) => {
  const fixture = makeDirs(t);
  const handle = createRealmHandle(optionsFor(fixture, {}));
  try {
    assert.equal(handle.budgets, undefined);
    assert.equal(Object.hasOwn(handle, "budgets"), false);
    await activate(handle, fixture);
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      const outcome = await handle.dispatcher.call({ write: { path: name, content: "z".repeat(100_000) } });
      assert.equal(outcome.outcome, "done", name);
    }
    assert.deepEqual(budgetLines(fixture), []);
  } finally {
    await handle.close();
  }
});

// ---- session budgets -----------------------------------------------------------------------------------------------

void test("a session budget above the policy's makes createRealmHandle throw BUDGET_EXCEEDED synchronously, before anything is created", (t) => {
  const fixture = makeDirs(t);
  const options = optionsFor(fixture, { budgets: { memoryMb: 512, writeBytesPerMin: 4096 } }, { sessionBudgets: { memoryMb: 1024 } });
  assert.throws(
    () => createRealmHandle(options),
    (error: unknown) => error instanceof BudgetExceededError && error.code === "BUDGET_EXCEEDED" && error.breach.dimension === "memoryMb",
  );
  assert.equal(existsSync(fixture.stateDir), false, "no state, audit or ledger file was created");
});

void test("a session budget tighter than the policy's is the one enforced", async (t) => {
  const fixture = makeDirs(t);
  const handle = createRealmHandle(
    optionsFor(fixture, { budgets: { writeBytesPerMin: 1_000_000, diskMb: 50 } }, { sessionBudgets: { writeBytesPerMin: 1024 } }),
  );
  try {
    assert.equal(handle.budgets?.budgets.writeBytesPerMin, 1024);
    assert.equal(handle.budgets.budgets.diskMb, 50, "a dimension the session omits keeps the policy's value");
    await activate(handle, fixture);
    assert.equal((await handle.dispatcher.call({ write: { path: "a.txt", content: "x".repeat(600) } })).outcome, "done");
    assert.deepEqual(await handle.dispatcher.call({ write: { path: "b.txt", content: "y".repeat(600) } }), refusal("write", "BUDGET_EXCEEDED", false));
  } finally {
    await handle.close();
  }
});

void test("a session budget with no policy budgets key builds the gate from the session alone", async (t) => {
  const fixture = makeDirs(t);
  const handle = createRealmHandle(optionsFor(fixture, {}, { sessionBudgets: { writeBytesPerMin: 1024 } }));
  try {
    assert.deepEqual(handle.budgets?.budgets, { writeBytesPerMin: 1024, softRatio: 0.8 });
    await activate(handle, fixture);
    await handle.dispatcher.call({ write: { path: "a.txt", content: "x".repeat(600) } });
    assert.deepEqual(await handle.dispatcher.call({ write: { path: "b.txt", content: "y".repeat(600) } }), refusal("write", "BUDGET_EXCEEDED", false));
  } finally {
    await handle.close();
  }
});

// ---- exec wall budget ----------------------------------------------------------------------------------------------

void test("the runner deadline of an exec is the execWallMs budget, and the exec still succeeds under it", async (t) => {
  const fixture = makeDirs(t);
  const seen: OpenShellRunOptions[] = [];
  const handle = createRealmHandle(
    optionsFor(fixture, { budgets: { execWallMs: 5000 } }, {
      runOpenShell: (_argv, options) => {
        seen.push(options);
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false });
      },
    }),
  );
  try {
    await activate(handle, fixture);
    const outcome = await handle.dispatcher.call({ exec: { argv: ["/usr/bin/true"] } });
    if (outcome.outcome !== "done" || outcome.tool !== "exec") {
      assert.fail("expected a done exec");
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.timeoutMs, 5000);
    assert.equal(seen[0].captureOutput, true);
    assert.deepEqual(budgetLines(fixture), [], "a fast exec reports nothing");
  } finally {
    await handle.close();
  }
});

void test("without an execWallMs budget the runner deadline is the dispatcher's bound less the runner margin", async (t) => {
  const fixture = makeDirs(t);
  const seen: OpenShellRunOptions[] = [];
  const handle = createRealmHandle(
    optionsFor(fixture, WRITE_POLICY, {
      runOpenShell: (_argv, options) => {
        seen.push(options);
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false });
      },
    }),
  );
  const plain = makeDirs(t);
  const unbudgeted = createRealmHandle(
    optionsFor(plain, {}, {
      runOpenShell: (_argv, options) => {
        seen.push(options);
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false });
      },
    }),
  );
  try {
    await activate(handle, fixture);
    await activate(unbudgeted, plain);
    assert.equal((await handle.dispatcher.call({ exec: { argv: ["/usr/bin/true"] } })).outcome, "done");
    assert.equal((await unbudgeted.dispatcher.call({ exec: { argv: ["/usr/bin/true"] } })).outcome, "done");
    assert.deepEqual(
      seen.map((options) => options.timeoutMs),
      [28_000, 28_000],
    );
  } finally {
    await handle.close();
    await unbudgeted.close();
  }
});

void test("a runner timeout under an execWallMs budget is refused as BUDGET_EXCEEDED and audited; without the budget it stays TOOL_TIMEOUT", async (t) => {
  const fixture = makeDirs(t);
  const timedOut = (): Promise<never> => Promise.reject(new OpenShellRunnerError("timed-out"));
  const budgeted = createRealmHandle(optionsFor(fixture, { budgets: { execWallMs: 5000 } }, { runOpenShell: timedOut }));
  const plain = makeDirs(t);
  const unbudgeted = createRealmHandle(optionsFor(plain, {}, { runOpenShell: timedOut }));
  try {
    await activate(budgeted, fixture);
    await activate(unbudgeted, plain);

    const outcome = await budgeted.dispatcher.call({ exec: { argv: ["/usr/bin/true"] } });
    assert.deepEqual(outcome, refusal("exec", "BUDGET_EXCEEDED", false));
    const lines = budgetLines(fixture);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.["tool"], "budget.hard.execWallMs");
    assert.equal(lines[0]["outcome"], "BUDGET_EXCEEDED");

    const baseline = await unbudgeted.dispatcher.call({ exec: { argv: ["/usr/bin/true"] } });
    assert.deepEqual(baseline, refusal("exec", "TOOL_TIMEOUT", ERROR_CATALOGUE["TOOL_TIMEOUT"].retryable));
    assert.deepEqual(budgetLines(plain), []);
  } finally {
    await budgeted.close();
    await unbudgeted.close();
  }
});

// ---- lifecycle events ----------------------------------------------------------------------------------------------

void test("lifecycle transitions reach the events emitter as realm.lifecycle.transition until close() detaches it", async (t) => {
  const fixture = makeDirs(t);
  const drafts: EventDraft[] = [];
  const handle = createRealmHandle(optionsFor(fixture, {}, { events: recordingEvents(drafts) }));
  await activate(handle, fixture);

  const transitions = (): EventDraft[] => drafts.filter((draft) => draft.name === "realm.lifecycle.transition");
  assert.ok(
    transitions().some((draft) => draft.sessionId === SESSION && draft.payload["to"] === "active"),
    "the move to active was emitted",
  );

  const before = drafts.length;
  handle.controller.events.publish({ type: "state.transition", sessionId: SESSION, from: "active", to: "error", reason: "probe", at: CLOCK_ISO });
  assert.equal(drafts.length, before + 1);
  assert.deepEqual(drafts.at(-1)?.payload, { from: "active", to: "error", reason: "probe" });
  assert.equal(drafts.at(-1)?.ts, CLOCK_ISO);

  const beforeClose = drafts.length;
  await handle.close();
  assert.equal(drafts.length, beforeClose, "stopping the session after close() emits nothing");
  handle.controller.events.publish({ type: "state.transition", sessionId: SESSION, from: "error", to: "active", reason: "late", at: CLOCK_ISO });
  assert.equal(drafts.length, beforeClose, "a closed handle's bus no longer reaches the emitter");
});
