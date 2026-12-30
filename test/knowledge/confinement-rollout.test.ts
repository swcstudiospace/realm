import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { ConfinementRollout } from "../../src/knowledge/confinement-rollout.js";
import type { DataplaneReply, StoredRecord } from "../../src/knowledge/dataplane-client.js";
import type { Confined, RuntimeState } from "../../src/knowledge/dataplane-ports.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";
import { fakePorts, memoryState, type FakePorts } from "./fake-ports.js";

interface Rig extends FakePorts {
  readonly rollout: ConfinementRollout;
  readonly fake: FakeDataplane;
  readonly file: ReturnType<typeof memoryState>;
  // The replies to the `pending`, `admits` and `enforce` queries.
  readonly replies: Record<"pending" | "admits" | "enforce", DataplaneReply>;
  readonly events: () => unknown[];
}

function rig(state: Partial<RuntimeState> = {}): Rig {
  const fake = fakeDataplane({ create: () => ({ key: "unused", state: "", data: {} }), act: () => undefined });
  const replies: Rig["replies"] = {
    pending: { ok: true, result: [] },
    admits: { ok: true, result: { writes: true, reviewPaths: [] } },
    enforce: { ok: true, result: { allows: [] } },
  };
  const faked = fakePorts({ ...fake.client, query: (_feature, query) => Promise.resolve(replies[query as keyof Rig["replies"]]) });
  const file = memoryState(state);
  return { ...faked, rollout: new ConfinementRollout(faked.ports, file), fake, file, replies, events: () => fake.emitted.map((entry) => entry.payload["action"]) };
}

const epoch = (state: string, data: Record<string, unknown> = {}): StoredRecord => ({
  key: "epoch:2",
  state,
  data: { epoch: 2, policyDigest: "d", narrowing: false, confinement: { egressHosts: ["api.example:8443", "web.example"] }, ...data },
});

const confined = (over: Partial<Confined> = {}): Confined => ({ epoch: 1, egress: null, commands: [], writePaths: [], ...over });

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

const denied = refusedWith("POLICY_DENIED");

void test("the applied epoch admits only its commands, by path or name, and only its write paths", () => {
  const { rollout } = rig({ applied: confined({ commands: ["node"], writePaths: ["src"] }) });
  rollout.admit(["node", "a.js"]);
  rollout.admit(["/usr/bin/node"]);
  rollout.admit([]);
  assert.throws(() => {
    rollout.admit(["/usr/bin/curl"]);
  }, denied);
  rollout.admitPath("src");
  rollout.admitPath("./src/a.ts");
  for (const outside of ["src/../docs/a.md", "srcfoo"]) {
    assert.throws(() => {
      rollout.admitPath(outside);
    }, denied);
  }
  const root = rig({ applied: confined({ writePaths: [""] }) });
  root.rollout.admitPath("anything");
});

void test("a command is refused when substrate does not admit writes or holds a path for review", async () => {
  const { rollout, replies } = rig();
  await rollout.admitCommand(["ls"]);
  // No answer is a refusal even before any epoch: a review hold could not be seen.
  for (const reply of [
    { ok: false, code: "dataplane.unavailable" },
    { ok: true },
    { ok: true, result: { writes: false } },
    { ok: true, result: { writes: true, reviewPaths: ["src"] } },
  ]) {
    replies.admits = reply;
    await assert.rejects(rollout.admitCommand(["ls"]), denied);
  }
});

void test("a rewrite is refused while substrate cannot answer, with or without write paths", async () => {
  for (const state of [{}, { applied: confined({ commands: ["node"] }) }]) {
    const { rollout, replies } = rig(state);
    replies.admits = { ok: false, code: "dataplane.unavailable" };
    await assert.rejects(rollout.admitRewrite(() => Promise.resolve(["src/a.ts"])), denied);
  }
});

void test("a review path spelled with a trailing slash or as \".\" still holds its tree", async () => {
  const { rollout, replies } = rig();
  for (const spelled of ["src/", "./src", "."]) {
    replies.admits = { ok: true, result: { writes: true, reviewPaths: [spelled] } };
    await assert.rejects(rollout.admitRewrite(() => Promise.resolve(["src/a.ts"])), denied);
  }
});

void test("a rewrite that touches a path held for review is refused", async () => {
  const { rollout, replies } = rig();
  replies.admits = { ok: true, result: { writes: true, reviewPaths: ["src"] } };
  await rollout.admitRewrite(() => Promise.resolve(["docs/a.md", "srcfoo"]));
  await assert.rejects(rollout.admitRewrite(() => Promise.resolve(["src/a.ts"])), denied);
});

void test("an approved epoch is reported drained once, after the work under way ends", async () => {
  const { rollout, replies, events } = rig();
  replies.pending = { ok: true, result: [epoch("approved", { narrowing: true }), epoch("active"), epoch("approved", { epoch: "x" }), epoch("approved", { policyDigest: 1 })] };
  await rollout.epochs(1);
  assert.deepEqual(events(), []);
  assert.throws(() => {
    rollout.admit();
  }, denied);
  await rollout.epochs(0);
  await rollout.epochs(0);
  assert.deepEqual(events(), ["realm.epoch.drained"]);
});

void test("an unreadable epoch or ticket reply is an error, not an empty one", async () => {
  const { rollout, replies } = rig();
  for (const reply of [{ ok: false, result: [] }, { ok: true, result: {} }]) {
    replies.pending = reply;
    await assert.rejects(rollout.epochs(0), refusedWith("REALM_NOT_ACTIVE"));
  }
  for (const reply of [{ ok: false, result: { allows: [] } }, { ok: true }, { ok: true, result: { allows: "all" } }]) {
    replies.enforce = reply;
    await assert.rejects(rollout.egress(), refusedWith("REALM_NOT_ACTIVE"));
  }
  replies.enforce = { ok: true, result: { allows: ["api.example"] } };
  await assert.rejects(rollout.egress(), refusedWith("SCHEMA_INVALID"));
});

void test("an applied epoch's egress hosts default to port 443, and it is confirmed only once substrate calls it active", async () => {
  const { rollout, replies, applied, fake, file, events } = rig();
  replies.pending = { ok: true, result: [epoch("draining")] };
  fake.records.set("epoch:2", epoch("draining"));
  await rollout.epochs(0);
  assert.deepEqual(applied, ["api.example:8443,web.example:443"]);
  assert.equal(file.state.confirmed, false);
  await rollout.epochs(0);
  assert.equal(applied.length, 1);
  fake.records.set("epoch:2", epoch("active"));
  await rollout.epochs(0);
  assert.equal(file.state.confirmed, true);
  assert.equal(file.state.previous, null);
  assert.deepEqual(events(), ["realm.epoch.applied"]);
});

void test("an epoch that declares no egress list leaves the base rules in force", async () => {
  const { rollout, replies, applied, file } = rig();
  replies.pending = { ok: true, result: [epoch("draining", { confinement: { commands: ["node"] } })] };
  await rollout.epochs(0);
  assert.equal(file.state.applied?.egress, null);
  assert.deepEqual(applied, ["base.example:443"]);
});

void test("an epoch rolled back elsewhere returns this session to the rules it had", async () => {
  const previous = confined({ commands: ["node"] });
  const { rollout, applied, fake, file } = rig({ applied: confined({ epoch: 2 }), previous, confirmed: false });
  fake.records.set("epoch:2", epoch("rolled_back"));
  await rollout.epochs(0);
  assert.deepEqual(file.state.applied, previous);
  assert.equal(file.state.confirmed, true);
  await rollout.egress();
  assert.deepEqual(applied, ["base.example:443"]);
});

void test("a failed widening epoch does not block, and the rules in force are put back", async () => {
  const { rollout, replies, applied, session, file, events } = rig();
  replies.pending = { ok: true, result: [epoch("draining", { confinement: null })] };
  session.applyEgress = () => Promise.reject(new RealmError("OPENSHELL_START_FAILED"));
  await rollout.epochs(0);
  assert.equal(file.state.blockedEpoch, null);
  rollout.admit();
  assert.deepEqual(events(), ["realm.epoch.failed"]);
  session.applyEgress = () => Promise.resolve();
  await rollout.egress();
  await rollout.egress();
  // The failed attempt, then the base rules put back once.
  assert.deepEqual(applied, ["", "base.example:443"]);
});

void test("an unexpected apply failure is not reported as an epoch failure, and a blocked epoch is not retried", async () => {
  const { rollout, replies, session, applied, events } = rig();
  replies.pending = { ok: true, result: [epoch("draining")] };
  session.applyEgress = () => Promise.reject(new TypeError("bug"));
  await assert.rejects(rollout.epochs(0), TypeError);
  assert.deepEqual(events(), []);
  const blocked = rig({ blockedEpoch: 2 });
  blocked.replies.pending = replies.pending;
  await blocked.rollout.epochs(0);
  assert.deepEqual(blocked.applied, []);
  assert.equal(applied.length, 1);
});

void test("a sandbox lost while the rules load is not reported applied", async () => {
  const { rollout, replies, session, file, events } = rig();
  replies.pending = { ok: true, result: [epoch("draining")] };
  session.applyEgress = () => {
    session.state = "stopped";
    return Promise.resolve();
  };
  await rollout.epochs(0);
  assert.equal(file.state.applied, null);
  assert.deepEqual(events(), []);
});

void test("a recreated sandbox gets the rules in force again, one without a sandbox is left alone", async () => {
  const { rollout, applied, session } = rig({ applied: confined({ egress: [{ host: "only.example", port: 443 }] }) });
  session.state = "stopped";
  await rollout.egress();
  assert.deepEqual(applied, []);
  session.state = "active";
  await rollout.egress();
  await rollout.egress();
  rollout.sandboxRecreated();
  await rollout.egress();
  assert.deepEqual(applied, ["only.example:443", "only.example:443"]);
});

void test("a revoked destination the standing rules still allow is not cut", async () => {
  const { rollout, runs, file } = rig({ grants: [{ host: "BASE.example", port: 443 }] });
  await rollout.egress();
  assert.deepEqual(runs, []);
  assert.deepEqual(file.state.grants, []);
});

void test("a cut that fails leaves the destination recorded open so the next round cuts it again", async () => {
  const grant = { host: "api.example", port: 443 };
  const { rollout, runs, session, file, events } = rig({ grants: [grant] });
  session.sandbox = () => ({ exitCode: 1 });
  await assert.rejects(rollout.egress(), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(file.state.grants, [grant]);
  session.sandbox = () => ({ exitCode: 0 });
  await rollout.egress();
  assert.equal(runs.length, 2);
  assert.deepEqual(file.state.grants, []);
  assert.deepEqual(events(), ["realm.egress.cut"]);
});
