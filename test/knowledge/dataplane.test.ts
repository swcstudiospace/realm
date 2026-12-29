import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { RealmError } from "../../src/core/errors.js";
import { createCompensatorRegistry, type CompensatorRegistry } from "../../src/effects/compensators.js";
import { createDataplaneGate, releaseCrewClaims, type DataplaneGate } from "../../src/knowledge/dataplane.js";
import { fakeDataplane } from "../support/fake-dataplane.js";
import { substrateServer, type Call } from "./substrate-server.js";

// The data plane gates against a fake substrate MCP server: the tests pin which refusals stop the daemon.

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

async function gateOn(
  t: TestContext,
  answer: (call: Call) => unknown,
  crewId?: () => string,
  extra: { readonly compensators?: CompensatorRegistry; readonly writerSurface?: string } = {},
): Promise<{ gate: DataplaneGate; calls: Call[] }> {
  const { config, calls } = await substrateServer(t, answer);
  const gate = createDataplaneGate({
    config: extra.writerSurface === undefined ? config : { ...config, writerSurface: extra.writerSurface },
    sessionId: "s1",
    compensators: extra.compensators ?? createCompensatorRegistry("/nonexistent"),
    ...(crewId === undefined ? {} : { crewId }),
  });
  return { gate, calls };
}

const admits = { ok: true, result: { writes: true, epoch: null, writePaths: [], reviewPaths: ["src"] } };
const record = (state: string, data: Record<string, unknown> = {}) => ({ ok: true, record: { key: "s1:k", state, data } });

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("a write under a review path is held until approved, then applied with the digest it wrote", async (t) => {
  let state = "staged";
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return call.args["query"] === "approved" ? { ok: true, result: [] } : admits;
    return record(call.args["action"] === "create" ? state : "applied");
  });
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
  state = "approved";
  const admitted = await gate.admitWrite("src/a.ts", sha("old"), "new");
  assert.equal(admitted.ifMatchSha256, sha("old"));
  assert.equal(await admitted.committed(), null);
  const last = calls.at(-1);
  assert.equal(last?.args["action"], "apply");
  assert.deepEqual(last.args["input"], { observedDigest: sha("new") });
});

void test("an approval found already applied after a restart is recorded, one the file moved past is marked stale", async (t) => {
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") {
      if (call.args["query"] !== "approved") return admits;
      return {
        ok: true,
        result: [
          { key: "s1:done", state: "approved", data: { path: "src/a.ts", beforeDigest: sha("v1"), afterDigest: sha("v2") } },
          { key: "s1:old", state: "approved", data: { path: "src/a.ts", beforeDigest: sha("v0"), afterDigest: sha("v9") } },
        ],
      };
    }
    return record("applied");
  });
  await gate.admitWrite("src/a.ts", sha("v2"), "v2");
  const moves = calls.filter((call) => call.name === "dataplane_act").map((call) => [call.args["key"], call.args["action"]]);
  assert.deepEqual(moves, [["s1:done", "apply"], ["s1:old", "markStale"]]);
});

void test("a session that failed a narrowing epoch cannot write, and a secret is not released without a redeemed lease", async (t) => {
  const { gate } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return { ok: true, result: { writes: false } };
    if (call.args["action"] === "issue") return { ok: false, code: "dataplane.refused", error: "not declared" };
    return record("requested");
  });
  await assert.rejects(gate.admitWrite("docs/a.md", null, "x"), refusedWith("POLICY_DENIED"));
  await assert.rejects(gate.leaseSecret("npm", "registry.example"), refusedWith("POLICY_DENIED"));
});

void test("a crew claim substrate refuses, or one another member holds, stops the write", async (t) => {
  let claim: unknown = { ok: false, code: "dataplane.refused", error: "this claim would deadlock" };
  const { gate } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return { ok: true, result: { writes: true, writePaths: [], reviewPaths: [] } };
    return claim;
  }, () => "crew-1");
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  claim = record("waiting");
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  claim = { ok: false, code: "dataplane.unavailable", error: "down" };
  assert.match((await gate.admitWrite("a.ts", null, "x")).warning ?? "", /claims are unavailable/);
});

void test("a lapsed review is followed by a new request, a declined change stays declined", async (t) => {
  let decidedBy: string | null = null;
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return call.args["query"] === "approved" ? { ok: true, result: [] } : admits;
    const input = call.args["input"] as { generation?: number } | undefined;
    if (call.args["action"] !== "create") return record("applied");
    return input?.generation === 0 ? record("rejected", { decidedBy }) : record("approved");
  });
  await gate.admitWrite("src/a.ts", sha("old"), "new");
  decidedBy = "claude-code";
  const before = calls.length;
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
  assert.equal(calls.slice(before).filter((call) => call.args["action"] === "create").length, 1);
});

void test("a push is journalled with what it moves, and one that moved nothing is voided", async (t) => {
  const { gate, calls } = await gateOn(t, () => record("recorded"));
  const entry = await gate.journalPush(3, { remote: "github.com/o/r", ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) });
  await entry.unchanged();
  const [made, voided] = calls.map((call) => call.args);
  assert.equal((made?.["input"] as { effect: string }).effect, `git push github.com/o/r refs/heads/main ${"a".repeat(40)}..${"b".repeat(40)}`);
  assert.equal(voided?.["action"], "void");
});

const push = { remote: "github.com/o/r", ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) };
const open = { ok: true, result: { writes: true, writePaths: [], reviewPaths: [] } };

void test("the epochs in force bound where this session writes", async (t) => {
  let reply: unknown = { ok: true, result: { writes: true, writePaths: ["docs", 7], reviewPaths: [] } };
  const { gate } = await gateOn(t, () => reply);
  const admitted = await gate.admitWrite("docs/a.md", null, "x");
  assert.equal(admitted.warning, null);
  assert.equal(await admitted.committed(), null);
  await assert.rejects(gate.admitWrite("docs/../src/a.ts", null, "x"), refusedWith("POLICY_DENIED"));
  await assert.rejects(gate.admitWrite("docsite/a.md", null, "x"), refusedWith("POLICY_DENIED"));
  for (const bad of [{ ok: false }, { ok: true }, { ok: true, result: { writes: "yes" } }]) {
    reply = bad;
    await assert.rejects(gate.admitWrite("docs/a.md", null, "x"), refusedWith("POLICY_DENIED"));
  }
});

void test("a granted crew claim is renewed and the write proceeds without a warning", async (t) => {
  const { gate, calls } = await gateOn(t, (call) => (call.name === "dataplane_query" ? open : record("claimed")), () => "crew-1");
  assert.equal((await gate.admitWrite("a.ts", null, "x")).warning, null);
  const event = calls.find((call) => call.name === "events_emit");
  assert.deepEqual(event?.args["payload"], { action: "realm.intent.renewed", intent: "s1:k" });
});

void test("ended claim generations are walked past once, and never taken as proof the path is free", async (t) => {
  const { gate, calls } = await gateOn(t, (call) => (call.name === "dataplane_query" ? open : record("released")), () => "crew-1");
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  const generations = calls.filter((call) => call.args["action"] === "create").map((call) => (call.args["input"] as { generation: number }).generation);
  assert.deepEqual(generations, Array.from({ length: 32 }, (_, index) => index));
});

void test("claims substrate cannot answer for only warn: they are advisory", async (t) => {
  const { gate } = await gateOn(t, (call) => (call.name === "dataplane_query" ? open : "garbage"), () => "crew-1");
  assert.match((await gate.admitWrite("a.ts", null, "x")).warning ?? "", /claims are unavailable/);
});

void test("a reviewed write of a new file names the writer surface, needs no prior digest and warns when it cannot be recorded", async (t) => {
  const { gate, calls } = await gateOn(
    t,
    (call) => {
      if (call.name === "dataplane_query") return call.args["query"] === "approved" ? { ok: true, result: [{ key: "s1:other", data: { path: "src/b.ts" } }] } : admits;
      return call.args["action"] === "create" ? record("approved") : { ok: false, code: "dataplane.unavailable" };
    },
    undefined,
    { writerSurface: "codex" },
  );
  const admitted = await gate.admitWrite("src/new.ts", null, "new");
  assert.equal("ifMatchSha256" in admitted, false);
  assert.match((await admitted.committed()) ?? "", /could not record/);
  const input = calls.find((call) => call.args["action"] === "create")?.args["input"] as Record<string, unknown>;
  assert.equal(input["writerSurface"], "codex");
  assert.equal(input["beforeDigest"], "0".repeat(64));
  assert.equal(calls.some((call) => call.args["key"] === "s1:other"), false);
});

void test("a write that changes nothing needs no review, and an unreadable approval list stops the write", async (t) => {
  let approved: unknown = { ok: true, result: [] };
  const { gate, calls } = await gateOn(t, (call) => (call.args["query"] === "approved" ? approved : admits));
  const same = await gate.admitWrite("src/a.ts", sha("same"), "same");
  assert.equal(await same.committed(), null);
  assert.equal(calls.some((call) => call.name === "dataplane_act"), false);
  approved = { ok: false };
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
  approved = { ok: true, result: "nonsense" };
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
});

void test("a push is journalled reversible only with a registered compensator, and a refused void is an error", async (t) => {
  const registry = createCompensatorRegistry("/nonexistent");
  let refuse = false;
  const { gate, calls } = await gateOn(t, () => (refuse ? { ok: false } : record("recorded")), undefined, { compensators: registry });
  await gate.journalPush(1, push);
  registry.register("git-push", () => Promise.resolve());
  const entry = await gate.journalPush(2, push);
  assert.deepEqual(
    calls.map((call) => (call.args["input"] as { compensator: string | null }).compensator),
    [null, "git-push"],
  );
  refuse = true;
  await assert.rejects(entry.unchanged(), refusedWith("POLICY_DENIED"));
});

void test("a rollback sees the journalled effects, and an unreadable journal stops it", async (t) => {
  const effects = [{ callSeq: 4, effect: "git push", state: "recorded", compensator: null }];
  let reply: unknown = { ok: true, result: { effects } };
  const { gate } = await gateOn(t, () => reply);
  assert.deepEqual(await gate.externalEffects(2), effects);
  for (const bad of [{ ok: false }, { ok: true, result: {} }, { ok: true, result: 1 }]) {
    reply = bad;
    await assert.rejects(gate.externalEffects(2), refusedWith("REALM_NOT_ACTIVE"));
  }
});

void test("the gate runs compensators for a rollback and resumes the ones left in flight", async (t) => {
  const registry = createCompensatorRegistry("/nonexistent");
  const undone: number[] = [];
  registry.register("git-push", ({ callSeq }) => {
    undone.push(callSeq);
    return Promise.resolve();
  });
  const effect = { key: "s1:e", state: "undoing", data: { compensator: "git-push", token: "t", callSeq: 4, effect: "git push" } };
  const { gate } = await gateOn(
    t,
    (call) => {
      if (call.name === "dataplane_query") return { ok: true, result: { effects: [{ key: "s1:e", compensator: "git-push" }] } };
      if (call.name === "dataplane_get") return { ok: true, record: effect, records: [effect] };
      return { ok: true, record: { ...effect, state: "undone" } };
    },
    undefined,
    { compensators: registry },
  );
  assert.deepEqual(await gate.compensateEffects(2), [{ callSeq: 4, effect: "git push", undone: true }]);
  await gate.resumeCompensations();
  assert.deepEqual(undone, [4, 4]);
});

void test("each secret release issues and redeems its own lease, and a refused issue is recorded as refused", async (t) => {
  let refuse = false;
  const { gate, calls } = await gateOn(t, (call) => (refuse && call.args["action"] === "issue" ? { ok: false } : record("issued")));
  await gate.leaseSecret("npm", "registry.example");
  await gate.leaseSecret("npm", "registry.example");
  assert.deepEqual(
    calls.map((call) => call.args["action"]),
    ["create", "issue", "redeem", "create", "issue", "redeem"],
  );
  const [first, second] = calls.filter((call) => call.args["action"] === "create").map((call) => (call.args["input"] as { ordinal: number }).ordinal);
  assert.notEqual(first, second);
  refuse = true;
  calls.length = 0;
  await assert.rejects(gate.leaseSecret("npm", "registry.example"), refusedWith("POLICY_DENIED"));
  assert.deepEqual(
    calls.map((call) => call.args["action"]),
    ["create", "issue", "refuse"],
  );
});

void test("closing the gate tells substrate the session ended, and does not fail when it cannot", async (t) => {
  let reply: unknown = { ok: true };
  const { gate, calls } = await gateOn(t, () => reply);
  await gate.close();
  assert.equal(calls[0]?.args["kind"], "session.end");
  reply = { isError: true };
  await gate.close();
  assert.equal(calls.length, 2);
});

void test("ending a crew turn releases the paths that member holds and no one else's", async () => {
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: String(input["key"]), state: "claimed", data: input }),
    act: (held, action) => (action === "release" ? { ...held, state: "released" } : undefined),
  });
  await fake.client.create("CF-REALM-07", { key: "crew-1:mine", member: "s1" });
  await fake.client.create("CF-REALM-07", { key: "crew-1:theirs", member: "s2" });
  await fake.client.create("CF-REALM-07", { key: "crew-2:mine", member: "s1" });
  await releaseCrewClaims(fake.client, "crew-1", "s1");
  assert.deepEqual(
    fake.acts.map((entry) => entry.key),
    ["crew-1:mine"],
  );
});
