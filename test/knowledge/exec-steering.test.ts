import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import type { StoredRecord } from "../../src/knowledge/dataplane-client.js";
import { ExecSteering } from "../../src/knowledge/exec-steering.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";
import { fakePorts, type FakePorts } from "./fake-ports.js";

const moves: Record<string, string> = {
  pause: "pausing",
  frozen: "paused",
  resume: "running",
  stop: "terminating",
  reaped: "exited",
  returned: "exited",
  lost: "lost",
};

interface Rig extends FakePorts {
  readonly steering: ExecSteering;
  readonly fake: FakeDataplane;
  // Actions substrate refuses.
  readonly refused: Set<string>;
  readonly actions: () => string[];
}

function rig(): Rig {
  const refused = new Set<string>();
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: `s1:${String(input["execId"])}`, state: "running", data: input }),
    act: (record, action) => (refused.has(action) ? undefined : { ...record, state: moves[action] ?? record.state }),
  });
  const faked = fakePorts(fake.client);
  faked.session.sandbox = () => ({ exitCode: 0, stdout: "T\nT\n" });
  return { ...faked, steering: new ExecSteering(faked.ports), fake, refused, actions: () => fake.acts.map((entry) => entry.action) };
}

// One exec that runs until the test finishes it.
async function held(steering: ExecSteering): Promise<{ execId: string; finish: (exitCode: number) => Promise<{ exitCode: number }> }> {
  let release: (outcome: { exitCode: number }) => void = () => {};
  let started: (workload: readonly string[]) => void = () => {};
  const marked = new Promise<readonly string[]>((resolve) => {
    started = resolve;
  });
  const done = steering.run(["sleep", "60"], (workload) => {
    started(workload);
    return new Promise<{ exitCode: number }>((resolve) => {
      release = resolve;
    });
  });
  const execId = String((await marked)[1]).split("=")[1] ?? "";
  return {
    execId,
    finish: (exitCode) => {
      release({ exitCode });
      return done;
    },
  };
}

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("a command that cannot be marked or registered still runs, and cannot be steered", async () => {
  const { steering, ports, fake } = rig();
  const seen: (readonly string[])[] = [];
  const run = (workload: readonly string[]): Promise<{ exitCode: number }> => {
    seen.push(workload);
    return Promise.resolve({ exitCode: 0 });
  };
  await steering.run(["A=1", "x"], run);
  assert.equal(fake.records.size, 0);
  const down = new ExecSteering({ ...ports, client: { ...ports.client, create: () => Promise.resolve({ ok: false }) } });
  await down.run(["ls"], run);
  assert.deepEqual(seen, [["A=1", "x"], ["ls"]]);
  assert.deepEqual(down.list(), []);
});

void test("an exec's record is closed with its exit code, or 124 when the runner fails", async () => {
  const { steering, fake } = rig();
  await steering.run(["true"], () => Promise.resolve({ exitCode: 3 }));
  await assert.rejects(
    steering.run(["true"], () => Promise.reject(new Error("sandbox gone"))),
    /sandbox gone/,
  );
  assert.deepEqual(
    fake.acts.map((entry) => [entry.action, entry.input["code"]]),
    [
      ["returned", 3],
      ["returned", 124],
    ],
  );
  assert.deepEqual(steering.list(), []);
});

void test("no failure closing a record fails a returned exec or drops a paused one's tracking", async () => {
  const { ports } = rig();
  let failure: Error = new RealmError("REALM_NOT_ACTIVE");
  const steering = new ExecSteering({ ...ports, client: { ...ports.client, act: () => Promise.reject(failure) } });
  assert.deepEqual(await steering.run(["true"], () => Promise.resolve({ exitCode: 0 })), { exitCode: 0 });
  failure = new TypeError("bug");
  assert.deepEqual(await steering.run(["true"], () => Promise.resolve({ exitCode: 0 })), { exitCode: 0 });
  assert.deepEqual(steering.list(), []);
});

void test("pause freezes the exec's processes and resume thaws them, each only from the matching state", async () => {
  const { steering, runs, fake } = rig();
  const { execId, finish } = await held(steering);
  await assert.rejects(steering.directive("exec-resume", execId, 1), refusedWith("POLICY_DENIED"));
  assert.deepEqual(await steering.directive("exec-pause", execId, 1), { execId, state: "paused", seq: 1 });
  assert.deepEqual(fake.acts.at(-1)?.input, { processStates: ["T", "T"] });
  await assert.rejects(steering.directive("exec-pause", execId, 2), refusedWith("POLICY_DENIED"));
  assert.deepEqual(await steering.directive("exec-resume", execId, 2), { execId, state: "running", seq: 2 });
  assert.deepEqual(runs, [`realm-signal REALM_EXEC_ID=${execId} STOP`, `realm-signal REALM_EXEC_ID=${execId} CONT`]);
  await finish(0);
});

void test("a directive is refused for an unknown exec, a stale sequence or a session without a sandbox", async () => {
  const { steering, session, runs } = rig();
  const { execId, finish } = await held(steering);
  await assert.rejects(steering.directive("exec-stop", "nope", 1), refusedWith("REALM_NOT_ACTIVE"));
  await assert.rejects(steering.directive("exec-stop", execId, 0), refusedWith("POLICY_DENIED"));
  await assert.rejects(steering.directive("exec-stop", execId, 1.5), refusedWith("POLICY_DENIED"));
  session.state = "stopped";
  await assert.rejects(steering.directive("exec-stop", execId, 1), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(runs, []);
  await finish(0);
});

void test("a resume substrate does not record freezes the exec again", async () => {
  const { steering, runs, refused } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  refused.add("resume");
  await assert.rejects(steering.directive("exec-resume", execId, 2), refusedWith("POLICY_DENIED"));
  assert.equal(runs.at(-1), `realm-signal REALM_EXEC_ID=${execId} STOP`);
  assert.deepEqual(steering.list(), [{ execId, state: "paused", seq: 1 }]);
  await finish(0);
});

void test("a kill the sandbox cannot run is an error, and a stop under way is not repeated", async () => {
  const { steering, session, actions } = rig();
  const { execId, finish } = await held(steering);
  session.sandbox = () => ({ exitCode: 1 });
  await assert.rejects(steering.directive("exec-stop", execId, 1), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(steering.list(), [{ execId, state: "terminating", seq: 1 }]);
  await assert.rejects(steering.directive("exec-stop", execId, 2), refusedWith("POLICY_DENIED"));
  await finish(137);
  assert.deepEqual(actions(), ["stop"]);
});

void test("an exec whose deadline passes while paused is killed", async () => {
  const { steering, runs, fake } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 4);
  await finish(124);
  assert.deepEqual(fake.acts.find((entry) => entry.action === "stop")?.input, { seq: 5, why: "the exec deadline passed while paused" });
  assert.equal(runs.at(-1), `realm-signal REALM_EXEC_ID=${execId} KILL`);
  assert.equal(fake.acts.at(-1)?.action, "reaped");
});

void test("a deadline kill that fails is retried until the exec is reaped", async () => {
  const { steering, session, actions } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  session.sandbox = () => ({ exitCode: 1 });
  await finish(124);
  assert.deepEqual(steering.list(), [{ execId, state: "terminating", seq: 2 }]);
  session.sandbox = () => ({ exitCode: 0, stdout: "" });
  await steering.reconcile();
  assert.equal(actions().at(-1), "reaped");
  assert.deepEqual(steering.list(), []);
});

void test("after a restart an interrupted pause and stop are finished, and unreadable records are left alone", async () => {
  const { steering, session, runs, fake, actions } = rig();
  const stored: readonly StoredRecord[] = [
    { key: "s1:p", state: "pausing", data: { execId: "p", directiveSeq: 2 } },
    { key: "s1:t", state: "terminating", data: { execId: "t", directiveSeq: 3 } },
    { key: "s1:x", state: "running", data: { directiveSeq: 0 } },
    { key: "s1:y", state: "running", data: { execId: "y" } },
  ];
  for (const record of stored) {
    fake.records.set(record.key, record);
  }
  session.state = "unbound";
  await steering.reconcile();
  assert.deepEqual(actions(), []);
  session.state = "active";
  await steering.reconcile();
  assert.deepEqual(runs, ["realm-signal REALM_EXEC_ID=p STOP", "realm-signal REALM_EXEC_ID=t KILL"]);
  assert.deepEqual(actions(), ["frozen", "reaped"]);
  assert.deepEqual(fake.acts.at(-1)?.input, { code: 137, remaining: 2 });
  assert.deepEqual(steering.list(), [{ execId: "p", state: "paused", seq: 2 }]);
  await steering.reconcile();
  assert.equal(runs.length, 2);
});

void test("a resync whose record moved to terminating kills and reaps instead of clearing silently", async () => {
  const { steering, runs, fake, refused } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  refused.add("resume");
  await assert.rejects(steering.directive("exec-resume", execId, 2), refusedWith("POLICY_DENIED"));
  const record = fake.records.get(`s1:${execId}`);
  assert.ok(record);
  fake.records.set(record.key, { ...record, state: "terminating" });
  await steering.reconcile();
  assert.equal(runs.at(-1), `realm-signal REALM_EXEC_ID=${execId} KILL`);
  assert.equal(fake.acts.at(-1)?.action, "reaped");
  assert.deepEqual(steering.list(), []);
  await finish(0).catch(() => undefined);
});

void test("a failed re-freeze keeps the resume's refusal, and a record substrate closed is killed and dropped", async () => {
  const { steering, runs, session, fake, refused } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  refused.add("resume");
  session.sandbox = (_script, args) => ({ exitCode: args[1] === "STOP" ? 1 : 0, stdout: "S\n" });
  await assert.rejects(steering.directive("exec-resume", execId, 2), refusedWith("POLICY_DENIED"));
  const record = fake.records.get(`s1:${execId}`);
  assert.ok(record);
  fake.records.set(record.key, { ...record, state: "lost" });
  await steering.reconcile();
  assert.equal(runs.at(-1), `realm-signal REALM_EXEC_ID=${execId} KILL`);
  assert.deepEqual(steering.list(), []);
  await finish(0);
});

void test("a failed deadline stop whose record substrate closed still kills the frozen group", async () => {
  const { steering, runs, fake, refused } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  refused.add("stop");
  await finish(124);
  const record = fake.records.get(`s1:${execId}`);
  assert.ok(record);
  fake.records.set(record.key, { ...record, state: "lost" });
  await steering.reconcile();
  assert.equal(runs.at(-1), `realm-signal REALM_EXEC_ID=${execId} KILL`);
  assert.deepEqual(steering.list(), []);
});

void test("a deadline kill a generic error interrupts is retried, and a running record is stopped, not dropped", async () => {
  const { steering, ports, fake, session, actions } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 1);
  const act = ports.client.act.bind(ports.client);
  let boom = true;
  ports.client.act = (feature, key, action, input) => (boom && action === "stop" ? Promise.reject(new TypeError("transport down")) : act(feature, key, action, input));
  await finish(124);
  assert.deepEqual(steering.list(), [{ execId, state: "paused", seq: 1 }]);
  boom = false;
  ports.client.act = act;
  // Substrate never took the stop: it still reads running while the local exec wants it dead.
  const record = fake.records.get(`s1:${execId}`);
  assert.ok(record);
  fake.records.set(record.key, { ...record, state: "running" });
  session.sandbox = () => ({ exitCode: 0, stdout: "" });
  await steering.reconcile();
  assert.deepEqual(actions().slice(-2), ["stop", "reaped"]);
  assert.deepEqual(steering.list(), []);
});

void test("a resync never lowers the sequence to an older stored one", async () => {
  const { steering, fake, refused } = rig();
  const { execId, finish } = await held(steering);
  await steering.directive("exec-pause", execId, 4);
  refused.add("resume");
  await assert.rejects(steering.directive("exec-resume", execId, 5), refusedWith("POLICY_DENIED"));
  const record = fake.records.get(`s1:${execId}`);
  assert.ok(record);
  fake.records.set(record.key, { ...record, data: { ...record.data, directiveSeq: 1 } });
  await steering.reconcile();
  assert.deepEqual(steering.list(), [{ execId, state: "paused", seq: 4 }]);
  await assert.rejects(steering.directive("exec-resume", execId, 4), refusedWith("POLICY_DENIED"));
  await finish(0);
});
