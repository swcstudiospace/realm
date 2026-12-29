import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { fakeDataplane } from "../support/fake-dataplane.js";
import { fakePorts, type FakePorts } from "./fake-ports.js";
import type { DataplaneClient, StoredRecord } from "../../src/knowledge/dataplane-client.js";
import { createDataplaneRuntime, type DataplaneRequest, type DataplaneRuntime } from "../../src/knowledge/dataplane-runtime.js";

// The session runtime against a fake data plane and a fake sandbox: the tests pin what reaches the sandbox, in what
// order, and what is observed back.

interface Fake {
  readonly runtime: DataplaneRuntime;
  readonly log: string[];
}

interface Script {
  readonly records?: Record<string, StoredRecord[]>;
  readonly queries?: Record<string, unknown>;
  readonly sandbox?: (workload: readonly string[]) => string;
  readonly applyFails?: boolean;
  // The paths held for review, as substrate reports them.
  readonly reviewPaths?: readonly string[];
  readonly state?: string;
  readonly refuse?: string;
}

function fake(t: TestContext, script: Script): Fake {
  const log: string[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), "realm-dataplane-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const records = script.records ?? {};
  const find = (feature: string, key: string): StoredRecord | undefined => records[feature]?.find((record) => record.key === key);
  const client: DataplaneClient = {
    create: (feature) => Promise.resolve({ ok: true, record: records[feature]?.[0] ?? { key: "s1:k", state: "running", data: {} } }),
    act: (feature, key, action) => {
      log.push(`act ${feature} ${action}`);
      if (action === script.refuse) {
        return Promise.resolve({ ok: false, code: "dataplane.refused" });
      }
      return Promise.resolve({ ok: true, record: find(feature, key) ?? { key, state: "running", data: {} } });
    },
    get: (feature, key) => Promise.resolve(find(feature, key)),
    list: (feature, filter) => Promise.resolve((records[feature] ?? []).filter((record) => filter.state === undefined || record.state === filter.state)),
    query: (feature, query) =>
      Promise.resolve({
        ok: true,
        result:
          query === "admits"
            ? { writes: true, writePaths: [], reviewPaths: script.reviewPaths ?? [] }
            : (script.queries?.[feature] ?? (feature === "CF-REALM-04" ? { allows: [], cut: [] } : [])),
      }),
    emit: (_sessionId, _kind, _summary, payload) => {
      log.push(`emit ${String(payload["action"])}`);
      return Promise.resolve();
    },
  };
  const runtime = createDataplaneRuntime({
    sessionId: "s1",
    stateDir,
    client,
    state: () => script.state ?? "active",
    sandbox: (workload) => {
      log.push(`sandbox ${String(workload[3])} ${workload.slice(4).join(" ")}`);
      return Promise.resolve({ exitCode: 0, stdout: script.sandbox?.(workload) ?? "" });
    },
    baseEgress: () => [{ host: "base.example", port: 443 }],
    applyEgress: (rules) => {
      log.push(`apply ${rules.map((rule) => `${rule.host}:${String(rule.port)}`).join(",")}`);
      return script.applyFails === true ? Promise.reject(new RealmError("OPENSHELL_START_FAILED")) : Promise.resolve();
    },
    now: () => 0,
  });
  return { runtime, log };
}

const denied = (error: unknown): boolean => error instanceof RealmError && error.code === "POLICY_DENIED";

void test("a stop kills the exec's processes, and a late resume with a lower sequence does not thaw it", async (t) => {
  const { runtime, log } = fake(t, {});
  let finish: (() => void) | undefined;
  let execId = "";
  const running = runtime.exec(["sleep", "60"], async (workload) => {
    execId = String(workload[1]).split("=")[1] ?? "";
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { exitCode: 137 };
  });
  while (finish === undefined) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await runtime.control({ op: "exec-stop", execId, seq: 5 });
  await assert.rejects(runtime.control({ op: "exec-resume", execId, seq: 4 }), denied);
  finish();
  await running;
  assert.deepEqual(log, ["act CF-REALM-02 stop", `sandbox realm-signal REALM_EXEC_ID=${execId} KILL`, "act CF-REALM-02 reaped"]);
});

void test("after a restart a paused exec is adopted without a signal and a running one is reported lost", async (t) => {
  const { runtime, log } = fake(t, {
    records: {
      "CF-REALM-02": [
        { key: "s1:a", state: "paused", data: { execId: "a", directiveSeq: 1 } },
        { key: "s1:b", state: "running", data: { execId: "b", directiveSeq: 0 } },
      ],
    },
  });
  await runtime.tick();
  assert.deepEqual(log.filter((line) => !line.startsWith("emit")), ["act CF-REALM-02 lost"]);
  assert.deepEqual(await runtime.control({ op: "exec-list" }), { execs: [{ execId: "a", state: "paused", seq: 1 }] });
});

const epoch = (state: string): StoredRecord => ({
  key: "epoch:2",
  state,
  data: { epoch: 2, policyDigest: "d", narrowing: true, confinement: { egressHosts: ["only.example"], commands: ["node"], writePaths: ["src"] } },
});

void test("a draining epoch is rendered into the sandbox before it is reported applied, and then confines writes and execs", async (t) => {
  const { runtime, log } = fake(t, { queries: { "CF-REALM-03": [epoch("draining")] }, records: { "CF-REALM-03": [epoch("active")] } });
  await runtime.tick();
  assert.deepEqual(log.filter((line) => line !== "emit realm.session.state"), ["apply only.example:443", "emit realm.epoch.applied"]);
  await assert.rejects(runtime.write("docs/a.md", () => Promise.resolve(1)), denied);
  await assert.rejects(runtime.exec(["curl", "x"], () => Promise.resolve({ exitCode: 0 })), denied);
  assert.equal(await runtime.write("src/a.ts", () => Promise.resolve(1)), 1);
});

void test("an epoch the sandbox cannot load is reported failed, and a narrowing one then refuses writes", async (t) => {
  const { runtime, log } = fake(t, { queries: { "CF-REALM-03": [epoch("draining")] }, applyFails: true });
  await runtime.tick();
  assert.ok(log.includes("emit realm.epoch.failed"));
  assert.ok(!log.includes("emit realm.epoch.applied"));
  await assert.rejects(runtime.write("src/a.ts", () => Promise.resolve(1)), denied);
});

void test("a grant opens its destination, and its revocation closes it, cuts the open connection and audits the cut", async (t) => {
  const tickets = { allows: [{ host: "api.example", port: 443 }] as unknown[], cut: [] };
  const { runtime, log } = fake(t, { queries: { "CF-REALM-04": tickets }, sandbox: () => "1\n" });
  await runtime.tick();
  tickets.allows = [];
  await runtime.tick();
  assert.deepEqual(log.filter((line) => line !== "emit realm.session.state"), [
    "apply base.example:443,api.example:443",
    "apply base.example:443",
    "sandbox realm-cut api.example 443",
    "emit realm.egress.cut",
  ]);
});

const unit = (state: string, data: Record<string, unknown> = {}): StoredRecord => ({
  key: "s1:web",
  state,
  data: { serviceName: "web", argv: ["node", "server.js"], port: 3000, failures: 1, restartBudget: 3, retryAt: null, ...data },
});

void test("a live service is adopted after a restart and not started twice", async (t) => {
  const { runtime, log } = fake(t, { records: { "CF-REALM-06": [unit("starting")] }, sandbox: () => "1 - 1\n" });
  await runtime.tick();
  assert.deepEqual(log.filter((line) => line !== "emit realm.session.state"), ["sandbox realm-probe web 3000", "act CF-REALM-06 probe"]);
});

void test("an explicit stop during backoff starts nothing when the timer fires", async (t) => {
  const records = [unit("backing_off")];
  const { runtime, log } = fake(t, { records: { "CF-REALM-06": records } });
  await runtime.control({ op: "service-stop", name: "web" });
  await runtime.tick();
  assert.ok(log.includes("emit realm.service.stop"));
  assert.ok(!log.some((line) => line.startsWith("sandbox realm-service") || line === "act CF-REALM-06 retry"));
});

void test("no command runs while a path is held for review", async (t) => {
  const { runtime } = fake(t, { reviewPaths: ["src"] });
  let ran = false;
  await assert.rejects(
    runtime.exec(["sh", "-c", "echo x > src/a"], () => {
      ran = true;
      return Promise.resolve({ exitCode: 0 });
    }),
    denied,
  );
  assert.equal(ran, false);
});

void test("an epoch is not reported applied without a running sandbox", async (t) => {
  const { runtime, log } = fake(t, { state: "unbound", queries: { "CF-REALM-03": [epoch("draining")] } });
  await runtime.tick();
  assert.ok(!log.includes("emit realm.epoch.applied"));
});

void test("a closed runtime does nothing more", async (t) => {
  const { runtime, log } = fake(t, { queries: { "CF-REALM-03": [epoch("draining")] } });
  await runtime.close();
  const closed = log.length;
  await runtime.tick();
  assert.equal(log.length, closed);
});

void test("a command whose freeze is refused can still be stopped", async (t) => {
  const { runtime, log } = fake(t, { refuse: "frozen" });
  let finish: (() => void) | undefined;
  let execId = "";
  const running = runtime.exec(["sleep", "60"], async (workload) => {
    execId = String(workload[1]).split("=")[1] ?? "";
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { exitCode: 137 };
  });
  while (finish === undefined) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await assert.rejects(runtime.control({ op: "exec-pause", execId, seq: 1 }));
  await runtime.control({ op: "exec-stop", execId, seq: 2 });
  finish();
  await running;
  assert.ok(log.includes(`sandbox realm-signal REALM_EXEC_ID=${execId} KILL`));
});

function bare(t: TestContext): FakePorts & { runtime: DataplaneRuntime; errors: unknown[]; client: DataplaneClient; emitted: string[]; down: { emit: boolean } } {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-dataplane-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const emitted: string[] = [];
  const errors: unknown[] = [];
  const down = { emit: false };
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "s1:web", state: "declared", data: input }),
    act: (record, action) => ({ ...record, state: action === "start" ? "starting" : record.state }),
  });
  const client: DataplaneClient = {
    ...fake.client,
    query: (feature, query) =>
      Promise.resolve({
        ok: true,
        result: query === "admits" ? { writes: true, reviewPaths: [] } : feature === "CF-REALM-04" ? { allows: [] } : [{ key: "epoch:2", state: "approved", data: { epoch: 2, policyDigest: "d" } }],
      }),
    emit: (_sessionId, _kind, _summary, payload) => {
      if (down.emit) {
        return Promise.reject(new Error("substrate down"));
      }
      emitted.push([payload["action"], payload["from"], payload["to"]].filter((part) => typeof part === "string").join(" "));
      return Promise.resolve();
    },
  };
  const faked = fakePorts(client);
  const runtime = createDataplaneRuntime({ ...faked.ports, stateDir, onError: (error) => errors.push(error) });
  return { ...faked, runtime, errors, client, emitted, down };
}

void test("an epoch drains only once the writes under way have finished", async (t) => {
  const { runtime, emitted } = bare(t);
  let finish: () => void = () => {};
  const writing = runtime.write("a.ts", () => new Promise<void>((resolve) => {
    finish = resolve;
  }));
  await runtime.tick();
  assert.ok(!emitted.includes("realm.epoch.drained"));
  finish();
  await writing;
  await runtime.tick();
  assert.ok(emitted.includes("realm.epoch.drained"));
});

void test("services are declared, listed and stopped through the control method, unknown operations are refused", async (t) => {
  const { runtime, emitted } = bare(t);
  assert.deepEqual(await runtime.control({ op: "service-declare", name: "web", argv: ["node"], port: null }), { name: "web", state: "starting" });
  assert.equal(emitted[0], "realm.session.state unbound active");
  assert.deepEqual(await runtime.control({ op: "service-list" }), { services: [{ name: "web", state: "starting" }] });
  assert.deepEqual(await runtime.control({ op: "service-stop", name: "web" }), { services: [{ name: "web", state: "starting" }] });
  await assert.rejects(runtime.control({ op: "exec-pause", execId: "none", seq: 1 }));
  await assert.rejects(runtime.control({ op: "bogus" } as unknown as DataplaneRequest), (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
});

void test("state changes substrate could not be told are retried in order, and the failure is reported", async (t) => {
  const { runtime, emitted, errors, down, session } = bare(t);
  down.emit = true;
  await runtime.tick();
  assert.ok(errors.length > 0);
  session.state = "stopped";
  runtime.stateChanged("active", "stopped");
  await runtime.tick();
  down.emit = false;
  session.state = "active";
  runtime.stateChanged("stopped", "active");
  await runtime.tick();
  await runtime.tick();
  assert.deepEqual(
    emitted.filter((line) => line.startsWith("realm.session.state")),
    ["realm.session.state unbound active", "realm.session.state active stopped", "realm.session.state stopped active"],
  );
});

void test("a started runtime ticks on its timer until closed, and closing reports what it could not tell", async (t) => {
  const timers: (() => void)[] = [];
  let cleared = 0;
  t.mock.method(globalThis, "setInterval", ((handler: () => void) => {
    timers.push(handler);
    return { unref: () => {} };
  }) as unknown as typeof setInterval);
  t.mock.method(globalThis, "clearInterval", () => {
    cleared += 1;
  });
  const { runtime, emitted, errors, down } = bare(t);
  runtime.start();
  runtime.start();
  assert.equal(timers.length, 1);
  timers[0]?.();
  await runtime.tick();
  assert.ok(emitted.includes("realm.session.state unbound active"));
  down.emit = true;
  runtime.stateChanged("active", "stopped");
  await runtime.close();
  const failures = errors.length;
  assert.ok(failures > 0);
  await runtime.close();
  assert.equal(errors.length, failures);
  assert.equal(cleared, 1);
});
