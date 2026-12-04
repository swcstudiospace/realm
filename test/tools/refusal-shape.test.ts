// Phase 79 U2: structured refusals. Every refusal the dispatcher emits carries the
// catalogue-sourced envelope {state, reason, retryable} beside the human message, and
// parseRefusal maps the emitted reply to the typed envelope without ever string-matching
// the message: `reason` is re-derived from the catalogue by `code`, never parsed out of
// text. Semantics are unchanged — same codes, same retryable values, same admission
// outcomes, a cause still carried when present — and a v1 refusal that omits the envelope
// fields parses to the same envelope, so lenient readers keep working.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createEventBus } from "../../src/core/events.js";
import { ERROR_CATALOGUE, makeRealmError } from "../../src/core/errors.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { createLogger } from "../../src/observe/logger.js";
import { parseRefusal, ToolDispatcher } from "../../src/tools/dispatch.js";
import { ADVISORY, SESSION, WORKLOAD, makeHarness, type Harness } from "../support/fake-tools.js";

const STAMP = "2026-10-21T09:30:00.000Z";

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

void test("U2: an exec refused outside active carries the envelope and parses to the typed shape", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.equal(outcome.outcome, "refused", "expected a refusal");
  assert.equal(outcome.code, "REALM_NOT_ACTIVE");
  assert.equal(outcome.state, "refused");
  assert.equal(outcome.reason, ERROR_CATALOGUE["REALM_NOT_ACTIVE"].reason);
  assert.equal(outcome.retryable, ERROR_CATALOGUE["REALM_NOT_ACTIVE"].retryable);
  assert.deepEqual(parseRefusal(outcome), {
    state: "refused",
    code: "REALM_NOT_ACTIVE",
    reason: ERROR_CATALOGUE["REALM_NOT_ACTIVE"].reason,
    retryable: true,
  });
  assert.deepEqual(
    parseRefusal(JSON.parse(JSON.stringify(outcome)) as unknown),
    parseRefusal(outcome),
    "the envelope survives the wire round-trip and parses identically",
  );
});

void test("U2: a sibling policy refusal (SHELL_NOT_ALLOWED) parses to the typed shape", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ exec: { shell: true, script: "echo hi" } });
  assert.equal(outcome.outcome, "refused");
  assert.deepEqual(parseRefusal(outcome), {
    state: "refused",
    code: "SHELL_NOT_ALLOWED",
    reason: ERROR_CATALOGUE["SHELL_NOT_ALLOWED"].reason,
    retryable: false,
  });
  assert.deepEqual(h.phases(), [], "refusal semantics unchanged: no admission line");
});

void test("U2: a retry refused in unbound parses, with no cause key", async (t) => {
  const h = makeHarness(t, { state: "unbound" });
  const outcome = await h.dispatcher.call({ retry: {} });
  const parsed = parseRefusal(outcome);
  assert.deepEqual(parsed, {
    state: "refused",
    code: "REALM_UNBOUND",
    reason: ERROR_CATALOGUE["REALM_UNBOUND"].reason,
    retryable: false,
  });
  assert.equal("causeCode" in parsed, false);
});

void test("U2: a refusal with a cause keeps it through the envelope and the parser", async (t) => {
  const h = makeHarness(t, {
    state: "error",
    create: () => Promise.reject(makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN")),
  });
  const outcome = await h.dispatcher.call({ retry: {} });
  assert.deepEqual(parseRefusal(outcome), {
    state: "refused",
    code: "OPENSHELL_START_FAILED",
    reason: ERROR_CATALOGUE["OPENSHELL_START_FAILED"].reason,
    retryable: true,
    causeCode: "PODMAN_MACHINE_DOWN",
  });
});

void test("U2: a v1 refusal without the envelope fields parses to the same envelope", () => {
  const v1 = { outcome: "refused", tool: "exec", code: "REALM_NOT_ACTIVE", retryable: true };
  assert.deepEqual(parseRefusal(v1), {
    state: "refused",
    code: "REALM_NOT_ACTIVE",
    reason: ERROR_CATALOGUE["REALM_NOT_ACTIVE"].reason,
    retryable: true,
  });
});

void test("U2: the parser refuses done outcomes, non-records and malformed refusals", () => {
  assert.equal(parseRefusal({ outcome: "done", tool: "exec", value: {} }), null);
  assert.equal(parseRefusal(null), null);
  assert.equal(parseRefusal([]), null);
  assert.equal(parseRefusal("REALM_NOT_ACTIVE"), null);
  assert.equal(parseRefusal({ outcome: "refused", tool: "exec", code: "NOT_A_CODE", retryable: true }), null);
  assert.equal(
    parseRefusal({ outcome: "refused", tool: "exec", code: "REALM_NOT_ACTIVE", retryable: "yes" }),
    null,
  );
  assert.equal(
    parseRefusal({ outcome: "refused", tool: "exec", code: "REALM_NOT_ACTIVE", retryable: true, causeCode: "NOPE" }),
    null,
  );
});

void test("U2: the refusal log line carries the envelope fields from the error", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const lines: string[] = [];
  const dispatcher = loggedDispatcher(h, lines);
  const outcome = await dispatcher.call({ exec: { argv: [...WORKLOAD] } }, { correlationId: "caller-u2-1" });
  assert.equal(outcome.outcome, "refused");
  const logged = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["event"] === "tool.refused");
  assert.equal(logged.length, 1);
  const first = logged[0];
  assert.ok(first);
  assert.equal(first["code"], "REALM_NOT_ACTIVE");
  assert.equal(first["state"], "refused");
  assert.equal(first["reason"], ERROR_CATALOGUE["REALM_NOT_ACTIVE"].reason);
  assert.equal(first["retryable"], true);
});
