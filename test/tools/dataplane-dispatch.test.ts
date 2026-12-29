import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeCallDigestOf } from "../../src/audit/checkpoint-chain.js";
import type { Policy } from "../../src/contract/validate.js";
import { createEventBus } from "../../src/core/events.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { AdmittedWrite, DataplaneGate, PushDetail } from "../../src/knowledge/dataplane.js";
import type { DataplaneRuntime } from "../../src/knowledge/dataplane-runtime.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { capturePreImage } from "../../src/rollback/store.js";
import { ToolDispatcher, type ToolDispatcherDeps, type ToolOutcome } from "../../src/tools/dispatch.js";
import { ADVISORY, REQUIRED, SESSION, makeHarness, refusal, type Harness } from "../support/fake-tools.js";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function dispatcherOn(h: Harness, extra: Partial<ToolDispatcherDeps>, policy: Policy = ADVISORY): ToolDispatcher {
  const events = createEventBus();
  return new ToolDispatcher({
    sessionId: SESSION,
    boundRoot: h.root,
    policy,
    controller: {
      events,
      snapshot: () => h.machine.snapshot(),
      mutationGate: () => gateMutation(policy, h.machine.snapshot().state),
      create: () => Promise.resolve(h.machine.snapshot()),
    },
    locks: h.locks,
    stateDir: h.stateDir,
    runOpenShell: (argv) => Promise.resolve({ exitCode: 0, stdout: argv.join(" "), stderr: "", truncated: false }),
    ...extra,
  });
}

// A gate that admits every write with the given answer and records what it was asked.
function gateAnswering(answer: Partial<AdmittedWrite> & { readonly late?: string }) {
  const asked: unknown[][] = [];
  const gate = {
    admitWrite: (path: string, current: string | null, content: string) => {
      asked.push([path, current, content]);
      return Promise.resolve({
        ...(answer.ifMatchSha256 === undefined ? {} : { ifMatchSha256: answer.ifMatchSha256 }),
        warning: answer.warning ?? null,
        committed: () => Promise.resolve(answer.late ?? null),
      });
    },
  } as unknown as DataplaneGate;
  return { gate, asked };
}

function valueOf(outcome: ToolOutcome): Record<string, unknown> {
  assert.equal(outcome.outcome, "done", JSON.stringify(outcome));
  return (outcome as unknown as { value: Record<string, unknown> }).value;
}

void test("a write and an edit ask the gate with the digest they replace and the content they leave", async (t) => {
  const h = makeHarness(t);
  const { gate, asked } = gateAnswering({});
  const dispatcher = dispatcherOn(h, { dataplane: gate });
  assert.equal(valueOf(await dispatcher.call({ write: { path: "doc.txt", content: "one" } }))["warning"], null);
  valueOf(await dispatcher.call({ write: { path: "new.txt", content: "fresh" } }));
  valueOf(await dispatcher.call({ edit: { path: "doc.txt", find: "one", replace: "two" } }));
  assert.equal(h.doc(), "two");
  assert.deepEqual(asked, [
    ["doc.txt", sha("original"), "one"],
    ["new.txt", null, "fresh"],
    ["doc.txt", sha("one"), "two"],
  ]);
});

void test("the gate's warnings, before and after the write, reach the caller", async (t) => {
  const h = makeHarness(t);
  const { gate } = gateAnswering({ warning: "claim unavailable", late: "not recorded" });
  const value = valueOf(await dispatcherOn(h, { dataplane: gate }).call({ write: { path: "doc.txt", content: "one" } }));
  assert.equal(value["warning"], "claim unavailable; not recorded");
  assert.equal(h.doc(), "one");
});

void test("an approved digest is required of the write unless the caller named its own", async (t) => {
  const h = makeHarness(t);
  const { gate } = gateAnswering({ ifMatchSha256: sha("approved base") });
  const dispatcher = dispatcherOn(h, { dataplane: gate });
  assert.deepEqual(await dispatcher.call({ write: { path: "doc.txt", content: "one" } }), refusal("write", "LOCK_CONFLICT", true));
  assert.equal(h.doc(), "original");
  valueOf(await dispatcher.call({ write: { path: "doc.txt", content: "one", ifMatchSha256: sha("original") } }));
  assert.equal(h.doc(), "one");
});

void test("a write the state or the phase refuses never reaches the gate", async (t) => {
  const h = makeHarness(t, { state: "error", policy: REQUIRED });
  const { gate, asked } = gateAnswering({});
  assert.deepEqual(await dispatcherOn(h, { dataplane: gate }, REQUIRED).call({ write: { path: "doc.txt", content: "x" } }), refusal("write", "REALM_NOT_ACTIVE", true));
  assert.deepEqual(await dispatcherOn(h, { dataplane: gate }, REQUIRED).call({ edit: { path: "doc.txt", find: "original", replace: "x" } }), refusal("edit", "REALM_NOT_ACTIVE", true));
  const active = makeHarness(t);
  const phased = dispatcherOn(active, {
    dataplane: gate,
    admitPath: () => {
      throw makeRealmError("POLICY_DENIED");
    },
  });
  assert.deepEqual(await phased.call({ write: { path: "doc.txt", content: "x" } }), refusal("write", "POLICY_DENIED", false));
  assert.deepEqual(asked, []);
});

void test("under the live data plane writes, edits and execs run through the runtime", async (t) => {
  const h = makeHarness(t);
  const seen: unknown[] = [];
  const runtime = {
    write: (path: string, run: () => Promise<unknown>) => {
      seen.push(path);
      return run();
    },
    exec: (workload: readonly string[], run: (workload: readonly string[]) => Promise<unknown>) => run([...workload, "marked"]),
  } as unknown as DataplaneRuntime;
  const dispatcher = dispatcherOn(h, { runtime });
  valueOf(await dispatcher.call({ write: { path: "doc.txt", content: "one" } }));
  valueOf(await dispatcher.call({ edit: { path: "doc.txt", find: "one", replace: "two" } }));
  const ran = valueOf(await dispatcher.call({ exec: { argv: ["/bin/true"] } }));
  assert.match(String(ran["stdout"]), /marked/);
  assert.equal(h.doc(), "two");
  assert.deepEqual(seen, ["doc.txt", "doc.txt"]);
});

// Audited writes of doc.txt as checkpoint records 1..count, each with a pre-image.
function checkpointed(h: Harness, count: number): void {
  mkdirSync(join(h.stateDir, "ledger"), { recursive: true });
  let prev = "0".repeat(64);
  let chain = "";
  for (let seq = 1; seq <= count; seq += 1) {
    const correlationId = `c${String(seq)}`;
    const line = JSON.stringify({ at: "2026-01-01T00:00:00.000Z", sessionId: SESSION, correlationId, tool: "write", outcome: "ok", call: writeCallDigestOf("doc.txt", Buffer.byteLength(h.doc()), sha(h.doc())), auditSeq: seq, seq, prev });
    chain += `${line}\n`;
    prev = sha(line);
    capturePreImage({ stateDir: h.stateDir, sessionId: SESSION, correlationId, path: "doc.txt", preImage: Buffer.from("before"), existed: true, tooLarge: false });
  }
  writeFileSync(join(h.stateDir, "ledger", `${SESSION}.chain.jsonl`), chain);
}

void test("a rollback plan lists the external effects, and compensation that cannot be asked for is null", async (t) => {
  const h = makeHarness(t);
  checkpointed(h, 1);
  const effects = [{ callSeq: 1, effect: "git push", state: "journalled", compensator: null }];
  const gate = {
    ...gateAnswering({}).gate,
    externalEffects: () => Promise.resolve(effects),
    compensateEffects: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
  } as unknown as DataplaneGate;
  const dispatcher = dispatcherOn(h, { dataplane: gate });
  const plan = valueOf(await dispatcher.call({ rollback: { seq: 0, dryRun: true } }));
  assert.deepEqual(plan["externalEffects"], effects);
  const executed = valueOf(await dispatcher.call({ rollback: { seq: 0 } }));
  assert.deepEqual(executed["externalEffects"], effects);
  assert.equal(executed["compensated"], null);
});

async function pushedSeq(t: TestContext, records: number): Promise<{ readonly seq: number; readonly push: PushDetail }[]> {
  const h = makeHarness(t);
  if (records > 0) {
    checkpointed(h, records);
  }
  const journalled: { seq: number; push: PushDetail }[] = [];
  const gate = {
    journalPush: (seq: number, push: PushDetail) => {
      journalled.push({ seq, push });
      return Promise.resolve({ unchanged: () => Promise.resolve() });
    },
  } as unknown as DataplaneGate;
  const answers: Record<string, string> = {
    "symbolic-ref": "main\n",
    remote: "https://github.com/o/r.git\n",
    "rev-parse": `${"b".repeat(40)}\n`,
    "ls-remote": "",
  };
  const policy = { ...ADVISORY, gitCredentials: { enabled: true, source: "gh", hosts: ["github.com"], repos: ["o/r"], ttlSeconds: 60 } } as const;
  const dispatcher = dispatcherOn(h, { dataplane: gate, runGit: (argv) => Promise.resolve({ exitCode: 0, stdout: answers[argv[0] ?? ""] ?? "", stderr: "" }) }, policy as unknown as Policy);
  valueOf(await dispatcher.call({ git: { op: "push" } }));
  return journalled;
}

void test("a push is journalled after the newest checkpoint, with zeros for a ref the remote did not have", async (t) => {
  const push = { remote: "github.com/o/r", ref: "refs/heads/main", before: "0".repeat(40), after: "b".repeat(40) };
  assert.deepEqual(await pushedSeq(t, 0), [{ seq: 1, push }]);
  assert.deepEqual(await pushedSeq(t, 2), [{ seq: 3, push }]);
});

void test("a heal with no injected repair runs the doctor's own over the bound root and changes nothing on a dry run", async (t) => {
  const h = makeHarness(t);
  const value = valueOf(await h.dispatcher.call({ heal: { dryRun: true } }));
  assert.ok(Array.isArray(value["actions"]));
  assert.ok((value["actions"] as { outcome: string }[]).every((action) => action.outcome !== "applied"));
  assert.equal(typeof value["healthy"], "boolean");
  assert.equal(h.doc(), "original");
});

void test("a write two directories deep is PATH_ESCAPE, and a path the session already holds needs no probe", async (t) => {
  const h = makeHarness(t);
  assert.deepEqual(await h.dispatcher.call({ write: { path: "a/b/c.txt", content: "x" } }), refusal("write", "PATH_ESCAPE", false));
  const held = h.locks.acquire(join(h.root.realPath, "doc.txt"), SESSION);
  valueOf(await h.dispatcher.call({ write: { path: "doc.txt", content: "mine" } }));
  assert.equal(h.doc(), "mine");
  // The write does not release a lock its owner took elsewhere.
  assert.equal(h.locks.isHeldBy(held.realPath, SESSION), true);
});
