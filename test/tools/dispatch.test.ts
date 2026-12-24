import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { OpenShellRunnerError } from "../../src/runtime/openshell.js";
import { type ErrorCode, makeRealmError } from "../../src/core/errors.js";
import type { State } from "../../src/core/states.js";
import { createEventBus } from "../../src/core/events.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import type { AuditTenancy } from "../../src/audit/log.js";
import type { CheckResult } from "../../src/doctor/checks.js";
import type { FixAction } from "../../src/doctor/fix.js";
import { runHeal, type HealFinding, type HealReport } from "../../src/doctor/heal.js";
import { type DispatcherController, ToolDispatcher, type ToolOutcome } from "../../src/tools/dispatch.js";
import {
  ADVISORY,
  REQUIRED,
  SESSION,
  WORKLOAD,
  makeHarness,
  nextTurn,
  refusal,
  type Harness,
} from "../support/fake-tools.js";

// TOOL-03 six-stage pipeline proof (D-88, D-89). Every test drives the real
// ToolDispatcher over a real workspace, real locks, and the real audit log.
// The only fake is the OpenShell runner, which starts no process. Refusals
// are compared with the refusal() helper, so the retryable flag is always the
// catalogue value for the code.

function stagesOf(h: Harness): string[] {
  return h.observations.map((observation) => observation.stage);
}

function expectDone(outcome: ToolOutcome, tool: string): void {
  assert.equal(outcome.outcome, "done");
  if (outcome.tool !== tool) {
    assert.fail(`expected a done ${tool}`);
  }
}

void test("TOOL-03: an exec runs schema, state, admission, execution, and result in order (D-89)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.deepEqual(outcome, {
    outcome: "done",
    tool: "exec",
    value: { exitCode: 0, stdout: "", stderr: "", truncated: false },
  });
  assert.deepEqual(stagesOf(h), ["snapshot", "runner"]);
  assert.deepEqual(h.observations[0]?.phases, [], "the state check reads no audit line");
  assert.deepEqual(h.observations[1]?.phases, ["admission"], "admission is written before execution");
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.runs.length, 1);
});

void test("TOOL-03: a write runs schema, state, lock, admission, execution, and result in order (D-89)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "updated" } });
  expectDone(outcome, "write");
  assert.deepEqual(stagesOf(h).slice(0, 3), ["snapshot", "gate", "lock"]);
  assert.ok(
    stagesOf(h).every((stage) => stage === "snapshot" || stage === "gate" || stage === "lock"),
    "a write reaches no other stage",
  );
  const locks = h.observations.filter((observation) => observation.stage === "lock");
  assert.ok(locks.length >= 1, "the lock stage probes the path lock");
  assert.deepEqual(locks[0]?.phases, [], "the pre-check runs before admission");
  assert.ok(
    locks.some((observation) => observation.phases.includes("admission")),
    "the authoritative acquire runs after admission",
  );
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.doc(), "updated");
});

void test("TOOL-03: read, list, and status run with no gate and no lock probe, between admission and result lines (D-89)", async (t) => {
  const h = makeHarness(t);
  const read = await h.dispatcher.call({ read: { path: "doc.txt", maxBytes: 1024 } });
  expectDone(read, "read");
  const list = await h.dispatcher.call({ list: { path: ".", depth: 1 } });
  expectDone(list, "list");
  const status = await h.dispatcher.call({ status: {} });
  expectDone(status, "status");
  if (status.outcome !== "done" || status.tool !== "status") {
    assert.fail("expected a done status");
  }
  assert.equal(status.value.snapshot.state, "active");
  assert.deepEqual(stagesOf(h), ["snapshot"], "only status reads the state");
  assert.deepEqual(h.phases(), ["admission", "result", "admission", "result", "admission", "result"]);
});

void test("TOOL-03: a retry in error recreates from the bound root between admission and result (D-95)", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ retry: {} });
  expectDone(outcome, "retry");
  assert.deepEqual(stagesOf(h), ["snapshot", "snapshot", "create"], "the pre-check and the decision point each read the state");
  assert.deepEqual(h.observations[1]?.phases, ["admission"], "the decision point reads inside the admitted window");
  assert.deepEqual(h.creates, [h.root.realPath]);
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("CRASH-06: a retry whose create raises a cause returns the refused outcome with that causeCode", async (t) => {
  const h = makeHarness(t, {
    state: "error",
    create: () => Promise.reject(makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN")),
  });
  const outcome = await h.dispatcher.call({ retry: {} });
  assert.deepEqual(outcome, refusal("retry", "OPENSHELL_START_FAILED", true, "PODMAN_MACHINE_DOWN"));
  assert.deepEqual(h.phases(), ["admission", "result"], "the refusal is audited as before");
});

void test("CRASH-06: a retry whose create raises no cause returns a refused outcome with no causeCode key", async (t) => {
  const h = makeHarness(t, {
    state: "error",
    create: () => Promise.reject(makeRealmError("OPENSHELL_START_FAILED")),
  });
  const outcome = await h.dispatcher.call({ retry: {} });
  assert.deepEqual(outcome, refusal("retry", "OPENSHELL_START_FAILED", true));
  assert.equal("causeCode" in outcome, false);
});

void test("TOOL-03: a schema failure has zero side effects and reaches no later stage (D-89)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ nope: true });
  assert.deepEqual(outcome, refusal(null, "SCHEMA_INVALID", false));
  assert.deepEqual(h.observations, [], "schema runs before the state check");
  assert.deepEqual(h.phases(), []);
  assert.equal(h.runs.length, 0);
  assert.deepEqual(h.creates, []);
  assert.equal(h.doc(), "original");
});

void test("TOOL-03: SHELL_NOT_ALLOWED precedes the state check (D-89)", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ exec: { shell: true, script: "echo hi" } });
  assert.deepEqual(outcome, refusal("exec", "SHELL_NOT_ALLOWED", false));
  assert.deepEqual(h.observations, [], "the shell form never reaches the state check");
  assert.deepEqual(h.phases(), []);
  assert.equal(h.runs.length, 0);
});

void test("TOOL-03: a malformed argv is refused before any admission line (D-89)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ exec: { argv: [""] } });
  assert.deepEqual(outcome, refusal("exec", "SCHEMA_INVALID", false));
  assert.deepEqual(h.phases(), []);
  assert.equal(h.runs.length, 0);
});

void test("TOOL-03: an admission failure runs no execution (D-89, S-21)", async (t) => {
  const h = makeHarness(t, { stateDir: (base) => join(base, "ws", "doc.txt") });
  const outcome = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.deepEqual(outcome, refusal("exec", "AUDIT_WRITE_FAILED", true));
  assert.equal(h.runs.length, 0, "the runner never ran");
  assert.equal(h.doc(), "original");
});

void test("TOOL-03: exec is refused unless active, in both modes (D-89, D-109)", async (t) => {
  const cases: ReadonlyArray<{ readonly state: State; readonly code: ErrorCode; readonly retryable: boolean }> = [
    { state: "unbound", code: "REALM_UNBOUND", retryable: false },
    { state: "error", code: "REALM_NOT_ACTIVE", retryable: true },
    { state: "stopping", code: "REALM_STOPPING", retryable: false },
  ];
  for (const policy of [ADVISORY, REQUIRED]) {
    for (const kase of cases) {
      const h = makeHarness(t, { state: kase.state, policy });
      const outcome = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
      assert.deepEqual(outcome, refusal("exec", kase.code, kase.retryable), `${kase.state} in ${policy.mode}`);
      assert.equal(h.runs.length, 0, "no execution outside active");
      assert.deepEqual(h.phases(), [], "no audit line for a refused call");
    }
  }
});

void test("TOOL-03: a write in error under advisory policy proceeds with a warning (D-98)", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "advisory" } });
  expectDone(outcome, "write");
  if (outcome.outcome !== "done" || outcome.tool !== "write") {
    assert.fail("expected a done write");
  }
  assert.equal(typeof outcome.value.warning, "string");
  assert.equal(h.doc(), "advisory");
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("TOOL-03: a write in error under required policy is refused with no audit line (D-98)", async (t) => {
  const h = makeHarness(t, { state: "error", policy: REQUIRED });
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "blocked" } });
  assert.deepEqual(outcome, refusal("write", "REALM_NOT_ACTIVE", true));
  assert.equal(h.doc(), "original");
  assert.deepEqual(h.phases(), [], "the gate refuses before admission");
});

void test("TOOL-03: retry follows the state, returning the snapshot except from error, unbound, and stopping (D-95)", async (t) => {
  for (const state of ["connecting", "active"] as const) {
    const h = makeHarness(t, { state });
    const outcome = await h.dispatcher.call({ retry: {} });
    expectDone(outcome, "retry");
    if (outcome.outcome !== "done" || outcome.tool !== "retry") {
      assert.fail(`expected a done retry in ${state}`);
    }
    assert.equal(outcome.value.state, state);
    assert.deepEqual(h.creates, [], `no create in ${state}`);
  }
  const unbound = makeHarness(t, { state: "unbound" });
  assert.deepEqual(await unbound.dispatcher.call({ retry: {} }), refusal("retry", "REALM_UNBOUND", false));
  assert.deepEqual(unbound.phases(), []);
  const stopping = makeHarness(t, { state: "stopping" });
  assert.deepEqual(await stopping.dispatcher.call({ retry: {} }), refusal("retry", "REALM_STOPPING", false));
  assert.deepEqual(stopping.phases(), []);
});

void test("TOOL-03: the dispatcher consults the shared lock table, so a path another owner holds is LOCK_CONFLICT (D-96)", async (t) => {
  const h = makeHarness(t);
  const target = join(h.root.realPath, "doc.txt");
  const handle = h.locks.acquire(target, "other-owner");
  try {
    const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "blocked" } });
    assert.deepEqual(outcome, refusal("write", "LOCK_CONFLICT", true));
    assert.equal(h.doc(), "original");
    assert.deepEqual(h.phases(), [], "the lock probe refuses before admission");
  } finally {
    h.locks.release(handle);
  }
  const retry = await h.dispatcher.call({ write: { path: "doc.txt", content: "after release" } });
  assert.equal(retry.outcome, "done");
  assert.equal(h.doc(), "after release");
});

// Builds a dispatcher over the harness's real machine, lock table, and bound root. Its first state read is
// the retry pre-check. The machine then takes the given transitions, so the state moves between the
// pre-check and the audited decision point. The creates it runs are recorded.
function dispatcherMovingAfterPrecheck(
  h: Harness,
  moves: readonly State[],
): { readonly dispatcher: ToolDispatcher; readonly creates: string[] } {
  const creates: string[] = [];
  let reads = 0;
  const controller: DispatcherController = {
    events: createEventBus(),
    snapshot: () => {
      reads += 1;
      const snapshot = h.machine.snapshot();
      if (reads === 1) {
        for (const next of moves) {
          h.machine.transition(next, "moved after the pre-check");
        }
      }
      return snapshot;
    },
    mutationGate: () => gateMutation(ADVISORY, h.machine.snapshot().state),
    create: (workspaceRoot) => {
      creates.push(workspaceRoot);
      return Promise.resolve(h.machine.snapshot());
    },
  };
  const dispatcher = new ToolDispatcher({
    sessionId: SESSION,
    boundRoot: h.root,
    policy: ADVISORY,
    controller,
    locks: h.locks,
    stateDir: h.stateDir,
    runOpenShell: () => Promise.reject(new Error("retry never runs the runner")),
  });
  return { dispatcher, creates };
}

void test("TOOL-03: an unrecognized tool name is refused with SCHEMA_INVALID before any stage, with no create and no audit line (D-89, H-03)", async (t) => {
  for (const call of [{ create: {} }, { delete: {} }, { RETRY: {} }]) {
    const h = makeHarness(t, { state: "error" });
    const outcome = await h.dispatcher.call(call);
    assert.deepEqual(outcome, refusal(null, "SCHEMA_INVALID", false));
    assert.deepEqual(h.observations, [], "no stage runs");
    assert.equal(h.auditText(), "", "no audit line is written");
    assert.deepEqual(h.creates, [], "no create runs, even in error");
    assert.equal(h.runs.length, 0, "the runner never runs");
    assert.equal(h.doc(), "original");
  }
});

void test("TOOL-03: retry decides on the state current at its decision point, not the pre-check read (D-95, M-01)", async (t) => {
  const cases: ReadonlyArray<{
    readonly start: State;
    readonly moves: readonly State[];
    readonly end: State;
    readonly recreates: boolean;
  }> = [
    { start: "error", moves: ["connecting", "active"], end: "active", recreates: false },
    { start: "active", moves: ["error"], end: "error", recreates: true },
  ];
  for (const kase of cases) {
    const h = makeHarness(t, { state: kase.start });
    const { dispatcher, creates } = dispatcherMovingAfterPrecheck(h, kase.moves);
    const outcome = await dispatcher.call({ retry: {} });
    if (outcome.outcome !== "done" || outcome.tool !== "retry") {
      assert.fail(`expected a done retry from ${kase.start}`);
    }
    assert.equal(outcome.value.state, kase.end, `${kase.start} then ${kase.end}: the reported state`);
    assert.deepEqual(
      creates,
      kase.recreates ? [h.root.realPath] : [],
      `${kase.start} then ${kase.end}: create runs only when the decision-point state is error`,
    );
    assert.deepEqual(h.phases(), ["admission", "result"]);
  }
});

void test("OBS-02: a call mints one correlation id for both audit lines and keeps the result shape (D-1703)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ status: {} });
  expectDone(outcome, "status");
  assert.equal("correlationId" in outcome, false);
  const minted = auditIds(h.auditText());
  assert.equal(minted.length, 2);
  assert.equal(minted[0], minted[1]);
  assert.match(minted[0] ?? "", /^[A-Za-z0-9_-]{1,64}$/);

  const passed = await h.dispatcher.call({ status: {} }, { correlationId: "call-7" });
  expectDone(passed, "status");
  const ids = auditIds(h.auditText());
  assert.deepEqual(ids.slice(2), ["call-7", "call-7"]);
});

function auditIds(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { correlationId?: string }).correlationId ?? "");
}

void test("R1: a bound session write stamps graphId on both audit lines", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ write: { path: "doc.txt", content: "stamped" } }, { graphId: "graph-1" }), "write");
  assert.equal(h.doc(), "stamped");
  const lines = h.auditLines();
  assert.deepEqual(lines.map((line) => line["phase"]), ["admission", "result"]);
  assert.deepEqual(lines.map((line) => line["graphId"]), ["graph-1", "graph-1"]);
});

void test("R1: an unbound session write carries no graphId key on either audit line", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ write: { path: "doc.txt", content: "plain" } }), "write");
  assert.equal(h.doc(), "plain");
  const lines = h.auditLines();
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => !("graphId" in line)));
  assert.doesNotMatch(h.auditText(), /"graphId"/);
});

void test("R1: a malformed graphId in the call context is refused before any audit line", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { graphId: "bad graph!" });
  assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
  assert.deepEqual(h.phases(), []);
  assert.equal(h.auditText(), "");
  assert.equal(h.doc(), "original");
});
void test("R3: a bound session write stamps tenancy on both audit lines", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ write: { path: "doc.txt", content: "stamped" } }, { tenancy: { kind: "swarm-lane", work: { claimId: "claim-1" } } }), "write");
  assert.equal(h.doc(), "stamped");
  const lines = h.auditLines();
  assert.deepEqual(lines.map((line) => line["phase"]), ["admission", "result"]);
  assert.deepEqual(lines.map((line) => line["tenancy"]), [
    { kind: "swarm-lane", work: { claimId: "claim-1" } },
    { kind: "swarm-lane", work: { claimId: "claim-1" } },
  ]);
});

void test("R3: the other two work shapes stamp through the dispatcher", async (t) => {
  const h1 = makeHarness(t);
  expectDone(await h1.dispatcher.call({ write: { path: "doc.txt", content: "gsd" } }, { tenancy: { kind: "gsd-phase", work: { planPhase: "phase-2", planStep: "step-1" } } }), "write");
  assert.deepEqual(h1.auditLines().map((line) => line["tenancy"]), [
    { kind: "gsd-phase", work: { planPhase: "phase-2", planStep: "step-1" } },
    { kind: "gsd-phase", work: { planPhase: "phase-2", planStep: "step-1" } },
  ]);
  const h2 = makeHarness(t);
  expectDone(await h2.dispatcher.call({ write: { path: "doc.txt", content: "auto" } }, { tenancy: { kind: "autonogrammer-machine", work: { machineId: "machine-1" } } }), "write");
  assert.deepEqual(h2.auditLines().map((line) => line["tenancy"]), [
    { kind: "autonogrammer-machine", work: { machineId: "machine-1" } },
    { kind: "autonogrammer-machine", work: { machineId: "machine-1" } },
  ]);
  for (const bad of [
    { kind: "gsd-phase", work: { planPhase: "bad phase!" } },
    { kind: "autonogrammer-machine", work: { machineId: "bad id" } },
  ] as const) {
    const h = makeHarness(t);
    const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { tenancy: bad });
    assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
    assert.equal(h.doc(), "original");
  }
  const empty = makeHarness(t);
  const rejected = await empty.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { tenancy: { kind: "autonogrammer-machine", work: {} } as unknown as AuditTenancy });
  assert.deepEqual(rejected, refusal("write", "SCHEMA_INVALID", false));
  assert.equal(empty.doc(), "original");
});

void test("R3: an unbound session write carries no tenancy key on either audit line", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ write: { path: "doc.txt", content: "plain" } }), "write");
  assert.equal(h.doc(), "plain");
  const lines = h.auditLines();
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => !("tenancy" in line)));
  assert.doesNotMatch(h.auditText(), /"tenancy"/);
});

void test("R3: a malformed tenancy in the call context is refused before any audit line", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { tenancy: { kind: "swarm-lane", work: { claimId: "bad claim!" } } });
  assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
  assert.deepEqual(h.phases(), []);
  assert.equal(h.auditText(), "");
  assert.equal(h.doc(), "original");
});


void test("R3: a tenancy that is not an object, or a work that is not a work object, is SCHEMA_INVALID before any audit line", async (t) => {
  // isTenancy / isTenancyWork non-object guards: null, a string and an array at
  // either level all refuse at the context check, with no audit line.
  const malformed: readonly unknown[] = [
    null,
    "swarm-lane",
    ["swarm-lane"],
    { kind: "human", work: null },
    { kind: "human", work: ["claim-1"] },
    { kind: "human", work: "claim-1" },
  ];
  for (const tenancy of malformed) {
    const h = makeHarness(t);
    const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { tenancy } as never);
    assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
    assert.equal(h.doc(), "original");
    assert.equal(h.auditText(), "");
  }
});

void test("R3: a tenancy without exactly the kind and work keys is SCHEMA_INVALID before any audit line", async (t) => {
  const malformed: readonly unknown[] = [
    { kind: "human" },
    { kind: "human", work: { claimId: "claim-1" }, extra: true },
    { kind2: "human", work2: { claimId: "claim-1" } },
  ];
  for (const tenancy of malformed) {
    const h = makeHarness(t);
    const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "never" } }, { tenancy } as never);
    assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
    assert.equal(h.doc(), "original");
    assert.equal(h.auditText(), "");
  }
});

void test("R3: a swarm-lane tenancy carrying a correlation stamps through, a malformed correlation refuses", async (t) => {
  const h = makeHarness(t);
  const tenancy = { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-9" } } as const;
  expectDone(await h.dispatcher.call({ write: { path: "doc.txt", content: "stamped" } }, { tenancy }), "write");
  assert.deepEqual(h.auditLines().map((line) => line["tenancy"]), [tenancy, tenancy]);

  const bad = makeHarness(t);
  const outcome = await bad.dispatcher.call(
    { write: { path: "doc.txt", content: "never" } },
    { tenancy: { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "bad corr!" } } },
  );
  assert.deepEqual(outcome, refusal("write", "SCHEMA_INVALID", false));
  assert.equal(bad.doc(), "original");
  assert.equal(bad.auditText(), "");
});

void test("EXEC-03: the audit lines of an argv exec name the caller's argv and carry no watchdog text, while the runner got the wrapper", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } }), "exec");
  const text = h.auditText();
  assert.ok(text.includes("/usr/bin/agent") && text.includes("--serve"), "the audit lines carry the caller's argv");
  assert.doesNotMatch(text, /realm-exec-wd|\/usr\/bin\/bash|wait -n/);
  assert.deepEqual(h.runs[0]?.argv.slice(-4), ["realm-exec-wd", "28.5", ...WORKLOAD]);
});

void test("EXEC-03: the audit line of a shell exec carries the script's size and hash and no wrapper text, and the run ends with the shell and the script", async (t) => {
  const h = makeHarness(t, { policy: { ...ADVISORY, shellEnabled: true } });
  expectDone(await h.dispatcher.call({ exec: { shell: true, script: "echo hi" } }), "exec");
  const text = h.auditText();
  assert.match(text, /"scriptBytes":7/);
  assert.match(text, /"sha256":"[0-9a-f]{64}"/);
  assert.doesNotMatch(text, /realm-exec-wd|\/usr\/bin\/bash|wait -n|echo hi/);
  assert.deepEqual(h.runs[0]?.argv.slice(-5), ["realm-exec-wd", "28.5", "/bin/sh", "-c", "echo hi"]);
});

void test("EXEC-03: a runner that rejects as timed out still gives the retryable TOOL_TIMEOUT refusal with no cause code, audited admission then result", async (t) => {
  const h = makeHarness(t);
  h.setRunner(() => Promise.reject(new OpenShellRunnerError("timed-out")));
  const outcome = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.deepEqual(outcome, refusal("exec", "TOOL_TIMEOUT", true));
  assert.equal("causeCode" in outcome, false);
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.auditLines()[1]?.["outcome"], "TOOL_TIMEOUT");
  assert.equal(h.runs[0]?.options.timeoutMs, 28000);
});

void test("TOOL-03 rollback: a correlationId addressing seq 0 is SCHEMA_INVALID before any plan is derived (F-4)", async (t) => {
  const h = makeHarness(t);
  const ledger = join(h.stateDir, "ledger");
  mkdirSync(ledger, { recursive: true });
  const record = {
    seq: 0,
    prev: "0".repeat(64),
    at: "2026-01-01T00:00:00.000Z",
    sessionId: SESSION,
    correlationId: "c0",
    tool: "write",
    outcome: "ok",
    call: "1".repeat(64),
    auditSeq: 1,
  };
  writeFileSync(join(ledger, `${SESSION}.chain.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
  const outcome = await h.dispatcher.call({ rollback: { correlationId: "c0", dryRun: true } });
  assert.deepEqual(outcome, refusal("rollback", "SCHEMA_INVALID", false));
  assert.equal(h.doc(), "original", "no plan is executed");
});

void test("TOOL-03: a throwing audit-line observer is contained and never fails the call", async (t) => {
  // #append's catch: appendAudit has already made the line durable when the
  // observer (the ledger poke) throws, so the call still lands its pair.
  let calls = 0;
  const h = makeHarness(t, {
    onAuditLine: () => {
      calls += 1;
      throw new Error("ledger poke failed");
    },
  });
  expectDone(await h.dispatcher.call({ status: {} }), "status");
  assert.equal(calls, 2, "the observer was poked for admission and result, and threw both times");
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("TOOL-03: checkpoint_create with a session id that is not the bound workspace's derives no entry and refuses SCHEMA_INVALID", async (t) => {
  // makeHarness injects no checkpointEntry and stores no registry entry for
  // SESSION, so #checkpointScope reaches workspaceEntryOf, which rejects any
  // id other than the one derived from the pinned root.
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  assert.deepEqual(outcome, refusal("checkpoint_create", "SCHEMA_INVALID", false));
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.auditLines()[1]?.["outcome"], "SCHEMA_INVALID");
});

void test("TOOL-04: a write in connecting is held open, then lands when active is reached (D-91)", async (t) => {
  const h = makeHarness(t, { state: "connecting", policy: { ...ADVISORY, toolQueueMs: 5000 } });
  const pending = h.dispatcher.call({ write: { path: "doc.txt", content: "queued" } });
  await nextTurn();
  assert.equal(h.listeners(), 1, "the write is subscribed to the state bus while it waits");
  assert.equal(h.doc(), "original", "nothing is written while connecting");
  h.machine.transition("active", "container running");
  const outcome = await pending;
  expectDone(outcome, "write");
  assert.equal(h.doc(), "queued");
  assert.equal(h.listeners(), 0, "settling removed the queue listener");
});

void test("TOOL-04: an edit in connecting is held open, then lands when active is reached (D-91)", async (t) => {
  const h = makeHarness(t, { state: "connecting", policy: { ...ADVISORY, toolQueueMs: 5000 } });
  const pending = h.dispatcher.call({ edit: { path: "doc.txt", find: "original", replace: "edited-after-queue" } });
  await nextTurn();
  assert.equal(h.listeners(), 1, "the edit is subscribed to the state bus while it waits");
  assert.equal(h.doc(), "original", "nothing is edited while connecting");
  h.machine.transition("active", "container running");
  const outcome = await pending;
  expectDone(outcome, "edit");
  assert.equal(h.doc(), "edited-after-queue");
  assert.equal(h.listeners(), 0, "settling removed the queue listener");
});

function healCheck(id: CheckResult["id"], status: CheckResult["status"]): CheckResult {
  return { id, status, detail: "test", fix: status === "pass" ? null : "manual step" };
}

const healNoFindings = (): Promise<readonly HealFinding[]> => Promise.resolve([]);

// The dispatcher's heal seam, backed by the real runHeal loop over scripted doctor checks.
// Every runHeal seam that would read stateDir is injected, so the stateDir below is never
// read; the last scripted diagnosis repeats for any later round.
function scriptedHeal(script: {
  readonly diagnoses: readonly (readonly CheckResult[])[];
  readonly applyFixes?: (dryRun: boolean) => readonly FixAction[];
  readonly ensureDaemon?: () => Promise<void>;
}): (dryRun: boolean) => Promise<HealReport> {
  let round = 0;
  return (dryRun) =>
    runHeal({
      stateDir: "scripted-heal-state",
      env: {},
      dryRun,
      runChecks: () => {
        const checks = script.diagnoses[Math.min(round, script.diagnoses.length - 1)] ?? [];
        round += 1;
        return Promise.resolve(checks);
      },
      ...(script.applyFixes !== undefined ? { applyFixes: script.applyFixes } : {}),
      ...(script.ensureDaemon !== undefined ? { ensureDaemon: script.ensureDaemon } : {}),
      preDiagnose: healNoFindings,
    });
}

function expectHeal(outcome: ToolOutcome): HealReport {
  expectDone(outcome, "heal");
  if (outcome.outcome !== "done" || outcome.tool !== "heal") {
    assert.fail("expected a done heal");
  }
  return outcome.value;
}

void test("TOOL-03 heal: healthy checks return a done healthy report between its audit pair", async (t) => {
  const h = makeHarness(t, {
    heal: scriptedHeal({ diagnoses: [[healCheck("state-dir", "pass"), healCheck("podman", "pass")]] }),
  });
  const report = expectHeal(await h.dispatcher.call({ heal: {} }));
  assert.deepEqual(report, { attempts: 0, actions: [], remaining: [], healthy: true, preDiagnosis: [], notices: [] });
  assert.deepEqual(h.phases(), ["admission", "result"]);
  const lines = h.auditLines();
  assert.deepEqual(
    lines.map((line) => line["tool"]),
    ["heal", "heal"],
  );
  assert.deepEqual(
    lines.map((line) => line["outcome"]),
    ["ok", "ok"],
  );
  assert.equal(typeof lines[0]?.["correlationId"], "string");
  assert.equal(lines[0]?.["correlationId"], lines[1]?.["correlationId"], "the pair shares one correlation id");
});

void test("TOOL-03 heal: a failing check repaired by the scripted fix seam re-diagnoses healthy", async (t) => {
  const appliedWith: boolean[] = [];
  const h = makeHarness(t, {
    heal: scriptedHeal({
      diagnoses: [[healCheck("state-dir", "fail")], [healCheck("state-dir", "pass")]],
      applyFixes: (dryRun) => {
        appliedWith.push(dryRun);
        return [{ kind: "create-directory", path: "scripted-heal-state/run", mode: 0o700 }];
      },
    }),
  });
  const report = expectHeal(await h.dispatcher.call({ heal: {} }));
  assert.equal(report.healthy, true);
  assert.equal(report.attempts, 1);
  assert.deepEqual(report.remaining, []);
  assert.deepEqual(report.actions, [
    { check: "state-dir", action: "safe-0700-fixes", outcome: "applied", detail: "1 fix(es)" },
  ]);
  assert.deepEqual(appliedWith, [false], "an omitted dryRun reaches the seam as an applying run");
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("TOOL-03 heal: an unfixable check is a done outcome naming the remaining check, never a refusal", async (t) => {
  const h = makeHarness(t, {
    heal: scriptedHeal({ diagnoses: [[healCheck("podman", "fail")]] }),
  });
  const report = expectHeal(await h.dispatcher.call({ heal: {} }));
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["podman"]);
  assert.equal(report.attempts, 1);
  assert.deepEqual(report.actions, [
    { check: "podman", action: "none", outcome: "unsupported", detail: "manual step" },
  ]);
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("TOOL-03 heal: a dry run plans repairs without applying any", async (t) => {
  const appliedWith: boolean[] = [];
  let ensureCalls = 0;
  const h = makeHarness(t, {
    heal: scriptedHeal({
      diagnoses: [[healCheck("state-dir", "fail"), healCheck("control-channel", "fail")]],
      applyFixes: (dryRun) => {
        appliedWith.push(dryRun);
        return [{ kind: "create-directory", path: "scripted-heal-state/run", mode: 0o700 }];
      },
      ensureDaemon: () => {
        ensureCalls += 1;
        return Promise.resolve();
      },
    }),
  });
  const report = expectHeal(await h.dispatcher.call({ heal: { dryRun: true } }));
  assert.deepEqual(appliedWith, [true], "the fix seam is only ever asked to plan, never to apply");
  assert.equal(ensureCalls, 0, "no daemon seam runs on a dry run");
  assert.deepEqual(report.actions, [
    { check: "state-dir", action: "safe-0700-fixes", outcome: "would-apply", detail: "1 fix(es)" },
    { check: "control-channel", action: "ensure-daemon", outcome: "would-apply" },
  ]);
  assert.equal(report.attempts, 1);
  assert.equal(report.healthy, false, "a dry run changes nothing, so the failures remain");
  assert.deepEqual(report.remaining, ["state-dir", "control-channel"]);
  assert.deepEqual(h.phases(), ["admission", "result"]);
});

void test("write, edit and checkpoint restore ask the call's lease again before changing anything", async (t) => {
  const h = makeHarness(t);
  const lease = {
    recheck: (): void => {
      throw makeRealmError("LEASE_STALE_TOKEN");
    },
    remainingMs: (): undefined => undefined,
  };
  for (const call of [
    { write: { path: "doc.txt", content: "changed" } },
    { edit: { path: "doc.txt", find: "original", replace: "changed" } },
    { checkpoint_restore: { id: "one" } },
  ]) {
    const outcome = await h.dispatcher.call(call, { lease });
    assert.equal(outcome.outcome === "refused" ? outcome.code : outcome.outcome, "LEASE_STALE_TOKEN", JSON.stringify(call));
  }
  assert.equal(h.doc(), "original");
});

void test("kb_search neither searches nor reports a file outside the phase path scope", async (t) => {
  const h = makeHarness(t, {
    admitPath: (relPath) => {
      if (!relPath.startsWith("sub/")) {
        throw makeRealmError("POLICY_DENIED");
      }
    },
  });
  writeFileSync(join(h.ws, "out.md"), "needle outside");
  writeFileSync(join(h.ws, "sub", "in.md"), "needle inside");
  const outcome = await h.dispatcher.call({ kb_search: { query: "needle" } });
  if (outcome.outcome !== "done" || outcome.tool !== "kb_search") {
    assert.fail("expected a done kb_search");
  }
  const text = JSON.stringify(outcome.value.hits);
  assert.equal(text.includes("in.md"), true);
  assert.equal(text.includes("out.md"), false);
});
