// Phase 64 U5: the pre-admission refusal rule. A call refused before its
// admission line leaves no audit line (D-90); the structured refusal log
// carries the call's id instead, so no refusal is a silent drop. Calls that
// reach admission join through their audit lines and log nothing extra; an
// unreadable tool and a malformed context id stay silent with no phantom id.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus } from "../../src/core/events.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { OpenShellRunnerError } from "../../src/runtime/openshell.js";
import { createLogger } from "../../src/observe/logger.js";
import { ToolDispatcher } from "../../src/tools/dispatch.js";
import {
  ADVISORY,
  SESSION,
  WORKLOAD,
  makeHarness,
  refusal,
  type Harness,
} from "../support/fake-tools.js";

const STAMP = "2026-10-21T09:30:00.000Z";
const CALLER = "caller-refusal-1";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function loggedDispatcher(h: Harness, lines: string[]): ToolDispatcher {
  const logger = createLogger({
    sink: {
      write: (line) => {
        lines.push(line);
        return true;
      },
    },
    level: "debug",
    now: () => new Date(STAMP),
  });
  return new ToolDispatcher({
    sessionId: SESSION,
    boundRoot: h.root,
    policy: ADVISORY,
    controller: {
      events: createEventBus(),
      snapshot: () => h.machine.snapshot(),
      mutationGate: () => gateMutation(ADVISORY, h.machine.snapshot().state),
      create: () => Promise.resolve(h.machine.snapshot()),
    },
    locks: h.locks,
    stateDir: h.stateDir,
    runOpenShell: () => Promise.reject(new Error("the runner never runs before admission")),
    logger,
  });
}

function refusedLines(lines: string[]): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["event"] === "tool.refused");
}

void test("U5: an exec refused before admission logs the caller id and writes no audit line", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ exec: { shell: true, script: "echo hi" } }, { correlationId: CALLER });
  assert.deepEqual(outcome, refusal("exec", "SHELL_NOT_ALLOWED", false));
  assert.equal(h.auditText(), "", "no audit line before admission");
  const logged = refusedLines(lines);
  assert.equal(logged.length, 1);
  const first = logged[0];
  assert.ok(first);
  assert.equal(first["correlationId"], CALLER);
  assert.equal(first["tool"], "exec");
  assert.equal(first["code"], "SHELL_NOT_ALLOWED");
});

void test("U5: a state denial without a caller id logs one minted id and writes no audit line", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.deepEqual(outcome, refusal("exec", "REALM_NOT_ACTIVE", true));
  assert.equal(h.auditText(), "", "no audit line for a refused call");
  const logged = refusedLines(lines);
  assert.equal(logged.length, 1);
  const minted = logged[0];
  assert.ok(minted);
  assert.match(String(minted["correlationId"]), ID_PATTERN);
  assert.equal(minted["tool"], "exec");
  assert.equal(minted["code"], "REALM_NOT_ACTIVE");
});

void test("U5: a retry refused before admission logs the caller id", async (t) => {
  const h = makeHarness(t, { state: "unbound" });
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ retry: {} }, { correlationId: CALLER });
  assert.deepEqual(outcome, refusal("retry", "REALM_UNBOUND", false));
  assert.equal(h.auditText(), "", "no audit line before admission");
  const logged = refusedLines(lines);
  assert.equal(logged.length, 1);
  const retryLogged = logged[0];
  assert.ok(retryLogged);
  assert.equal(retryLogged["correlationId"], CALLER);
  assert.equal(retryLogged["code"], "REALM_UNBOUND");
});

void test("U5: a refusal log carries upId, host and kid only when supplied-and-valid", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call(
    { exec: { shell: true, script: "echo hi" } },
    { correlationId: CALLER, upId: "up-1", principal: { host: "claude", kid: "k1" } },
  );
  assert.deepEqual(outcome, refusal("exec", "SHELL_NOT_ALLOWED", false));
  const logged = refusedLines(lines);
  assert.equal(logged.length, 1);
  const scoped = logged[0];
  assert.ok(scoped);
  assert.equal(scoped["upId"], "up-1");
  assert.equal(scoped["host"], "claude");
  assert.equal(scoped["kid"], "k1");
});

void test("U5: an admitted call joins through its audit lines and logs no refusal", async (t) => {
  const h = makeHarness(t);
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ status: {} }, { correlationId: CALLER });
  assert.equal(outcome.outcome, "done");
  const joined = h.auditLines().filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
  );
  assert.deepEqual(refusedLines(lines), [], "an audited call logs no refusal");
});

void test("U5: an execution failure joins through its audit lines and logs no refusal", async (t) => {
  const h = makeHarness(t);
  const lines: string[] = [];
  h.setRunner(() => Promise.reject(new OpenShellRunnerError("timed-out")));
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ exec: { argv: [...WORKLOAD] } }, { correlationId: CALLER });
  assert.equal(outcome.outcome, "refused");
  const joined = h.auditLines().filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
  );
  assert.deepEqual(refusedLines(lines), [], "an audited denial logs no refusal");
});

void test("U5: an unreadable tool stays silent with no phantom id", async (t) => {
  const h = makeHarness(t);
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ nope: {} }, { correlationId: CALLER });
  assert.deepEqual(outcome, refusal(null, "SCHEMA_INVALID", false));
  assert.equal(h.auditText(), "");
  assert.deepEqual(refusedLines(lines), []);
});

void test("U5: a malformed context id is refused silently without writing", async (t) => {
  const h = makeHarness(t);
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ status: {} }, { correlationId: "not valid!!" });
  assert.deepEqual(outcome, refusal("status", "SCHEMA_INVALID", false));
  assert.equal(h.auditText(), "");
  assert.deepEqual(refusedLines(lines), [], "a malformed id writes nothing and logs nothing");
  const badUp = await dispatcher.call({ status: {} }, { correlationId: CALLER, upId: "bad up!!" });
  assert.deepEqual(badUp, refusal("status", "SCHEMA_INVALID", false));
  assert.equal(h.auditText(), "");
  assert.deepEqual(refusedLines(lines), []);
});
