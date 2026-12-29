import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import type { StoredRecord } from "../../src/knowledge/dataplane-client.js";
import { ServiceSupervisor, type ServiceDeclaration } from "../../src/knowledge/service-supervisor.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";
import { fakePorts, memoryState, type FakePorts } from "./fake-ports.js";

const moves: Record<string, string> = {
  start: "starting",
  probe: "ready",
  exitedEarly: "backing_off",
  died: "backing_off",
  retry: "starting",
  giveUp: "failed",
  stop: "stopped",
};

interface Rig extends FakePorts {
  readonly supervisor: ServiceSupervisor;
  readonly fake: FakeDataplane;
  readonly file: ReturnType<typeof memoryState>;
  readonly refused: Set<string>;
  // What the probe script prints: `alive exit open`.
  probe: string;
}

function rig(...records: StoredRecord[]): Rig {
  const refused = new Set<string>();
  const fake = fakeDataplane({
    create: (_feature, input) => ({
      key: `s1:${String(input["serviceName"])}:${typeof input["generation"] === "number" ? String(input["generation"]) : "0"}`,
      state: "declared",
      data: input,
    }),
    act: (record, action) => (refused.has(action) ? undefined : { ...record, state: moves[action] ?? record.state }),
  });
  for (const record of records) {
    fake.records.set(record.key, record);
  }
  const faked = fakePorts(fake.client);
  const file = memoryState();
  const supervisor = new ServiceSupervisor(faked.ports, file, () => Promise.resolve());
  const made: Rig = { ...faked, supervisor, fake, file, refused, probe: "1 - 1\n" };
  faked.session.sandbox = (script) => ({ exitCode: 0, stdout: script === "realm-probe" ? made.probe : "" });
  return made;
}

const unit = (state: string, data: Record<string, unknown> = {}, key = "s1:web:0"): StoredRecord => ({
  key,
  state,
  data: { serviceName: "web", argv: ["node", "server.js"], port: 3000, failures: 1, restartBudget: 3, retryAt: null, ...data },
});

const web: ServiceDeclaration = { name: "web", argv: ["node", "server.js"], port: 3000 };
const launch = "realm-service web node server.js";

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

const actions = (fake: FakeDataplane): string[] => fake.acts.map((entry) => entry.action);

void test("declaring a service starts it in the sandbox with its restart settings", async () => {
  const { supervisor, runs, fake } = rig();
  assert.deepEqual(await supervisor.declare({ ...web, restartBudget: 1, backoffSeconds: 2 }), { name: "web", state: "starting" });
  assert.deepEqual(runs, [launch]);
  const data = fake.records.get("s1:web:0")?.data ?? {};
  assert.deepEqual([data["restartBudget"], data["backoffSeconds"]], [1, 2]);
});

void test("declaring a service stopped before it started runs it", async () => {
  const { supervisor, refused, runs } = rig();
  refused.add("start");
  await supervisor.declare(web);
  await supervisor.stop("web");
  refused.delete("start");
  assert.deepEqual(await supervisor.declare(web), { name: "web", state: "starting" });
  assert.ok(runs.includes(launch));
});

void test("declaring a stopped or failed service again starts its next generation", async () => {
  const { supervisor, fake } = rig(unit("stopped"), unit("failed", {}, "s1:web:1"));
  assert.deepEqual(await supervisor.declare(web), { name: "web", state: "starting" });
  assert.equal(fake.records.get("s1:web:2")?.state, "starting");
});

void test("a command the confinement refuses is neither declared nor launched", async () => {
  const { ports, file, runs, fake } = rig();
  const supervisor = new ServiceSupervisor(ports, file, () => Promise.reject(new RealmError("POLICY_DENIED")));
  await assert.rejects(supervisor.declare(web), refusedWith("POLICY_DENIED"));
  assert.equal(fake.records.size, 0);
  assert.deepEqual(runs, []);
});

void test("nothing is supervised without a sandbox", async () => {
  const { supervisor, session, runs, fake } = rig(unit("declared"));
  session.state = "unbound";
  await supervisor.tick();
  await supervisor.declare({ ...web, port: null });
  assert.deepEqual(runs, []);
  assert.deepEqual(actions(fake), []);
});

void test("a start substrate refuses launches nothing", async () => {
  const { supervisor, refused, runs } = rig(unit("declared"));
  refused.add("start");
  await supervisor.tick();
  assert.deepEqual(runs, []);
});

void test("a starting service is ready once its port answers, or at once without a port", async () => {
  const waiting = rig(unit("starting"));
  waiting.probe = "1 - 0\n";
  await waiting.supervisor.tick();
  assert.deepEqual(actions(waiting.fake), []);
  waiting.probe = "1 - 1\n";
  await waiting.supervisor.tick();
  assert.deepEqual(actions(waiting.fake), ["probe"]);
  const portless = rig(unit("starting", { port: null }));
  portless.probe = "1 - 0\n";
  await portless.supervisor.tick();
  assert.deepEqual(actions(portless.fake), ["probe"]);
});

void test("a service that exited while starting is reported, one never spawned is launched", async () => {
  const exited = rig(unit("starting"));
  exited.probe = "0 2 0\n";
  await exited.supervisor.tick();
  assert.deepEqual(exited.fake.acts[0]?.input, { code: 2 });
  const lost = rig(unit("starting"));
  lost.probe = "0 - 0\n";
  await lost.supervisor.tick();
  assert.deepEqual(lost.runs.at(-1), launch);
  assert.deepEqual(actions(lost.fake), []);
});

void test("a service stopped while starting is never launched or marked ready", async () => {
  const gone = rig(unit("starting"));
  gone.file.state.stopped = ["s1:web:0"];
  gone.probe = "0 - 0\n";
  await gone.supervisor.tick();
  assert.deepEqual(gone.fake.acts[0]?.input, { code: 137 });
  const alive = rig(unit("starting"));
  alive.file.state.stopped = ["s1:web:0"];
  await alive.supervisor.tick();
  assert.deepEqual(actions(alive.fake), []);
});

void test("a ready service is reported dead only when its processes are gone", async () => {
  const made = rig(unit("ready"));
  await made.supervisor.tick();
  assert.deepEqual(actions(made.fake), []);
  made.probe = "0 - 0\n";
  await made.supervisor.tick();
  assert.deepEqual(made.fake.acts[0], { key: "s1:web:0", action: "died", input: { code: 137 } });
});

void test("a backing off service waits for its time, restarts within budget and gives up past it", async () => {
  const later = new Date(10_000).toISOString();
  const waiting = rig(unit("backing_off", { retryAt: later }));
  await waiting.supervisor.tick();
  assert.deepEqual(actions(waiting.fake), []);
  waiting.session.now = 10_000;
  await waiting.supervisor.tick();
  assert.deepEqual(waiting.fake.acts[0]?.input, { attempt: 1 });
  assert.deepEqual(waiting.runs, [launch]);
  const spent = rig(unit("backing_off", { failures: 4 }));
  await spent.supervisor.tick();
  assert.deepEqual(actions(spent.fake), ["giveUp"]);
  const refused = rig(unit("backing_off"));
  refused.refused.add("retry");
  await refused.supervisor.tick();
  assert.deepEqual(refused.runs, []);
});

void test("a sandbox that cannot launch or probe is an error, not a dead service", async () => {
  const launching = rig(unit("declared"));
  launching.session.sandbox = () => ({ exitCode: 1 });
  await assert.rejects(launching.supervisor.tick(), refusedWith("REALM_NOT_ACTIVE"));
  const probing = rig(unit("ready"));
  for (const outcome of [{ exitCode: 1, stdout: "0 - 0\n" }, { exitCode: 0, stdout: "garbage" }, { exitCode: 0 }]) {
    probing.session.sandbox = () => outcome;
    await assert.rejects(probing.supervisor.tick(), refusedWith("REALM_NOT_ACTIVE"));
  }
  assert.deepEqual(actions(probing.fake), []);
});

void test("the list shows one line per unit, preferring its live generation", async () => {
  const { supervisor } = rig(unit("stopped", {}, "s1:web:2"), unit("ready", {}, "s1:web:1"), unit("failed", {}, "s1:web:0"), unit("failed", { serviceName: "db" }, "s1:db:0"));
  assert.deepEqual(await supervisor.list(), [
    { name: "web", state: "ready" },
    { name: "db", state: "failed" },
  ]);
});

void test("stopping a service records it, settles its units and kills its processes", async () => {
  const { supervisor, runs, fake, file } = rig(unit("ready"), unit("backing_off", {}, "s1:web:1"), unit("stopped", {}, "s1:web:2"));
  await supervisor.stop("web");
  await supervisor.stop("web");
  assert.deepEqual(file.state.stopped, ["s1:web:0", "s1:web:1", "s1:web:2"]);
  assert.equal(file.saves, 3);
  assert.deepEqual(actions(fake), ["stop", "giveUp"]);
  assert.deepEqual(runs, ["realm-signal REALM_SERVICE=web KILL", "realm-signal REALM_SERVICE=web KILL"]);
});

void test("a stop substrate cannot take still kills the service, and a later round records it", async () => {
  const { supervisor, ports, runs, fake } = rig(unit("ready"));
  const act = ports.client.act.bind(ports.client);
  ports.client.act = () => Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  await assert.rejects(supervisor.stop("web"), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(runs, ["realm-signal REALM_SERVICE=web KILL"]);
  ports.client.act = act;
  await supervisor.tick();
  assert.equal(fake.records.get("s1:web:0")?.state, "stopped");
});

void test("a stopped service still starting is killed", async () => {
  const { supervisor, file, runs } = rig(unit("starting"));
  file.state.stopped = ["s1:web:0"];
  await supervisor.tick();
  assert.equal(runs.at(-1), "realm-signal REALM_SERVICE=web KILL");
});

void test("a unit that cannot be probed does not keep the next from being supervised", async () => {
  const { supervisor, session, fake } = rig(unit("ready"), unit("ready", { serviceName: "db" }, "s1:db:0"));
  session.sandbox = (_script, args) => ({ exitCode: args[0] === "web" ? 1 : 0, stdout: "0 - 0\n" });
  await assert.rejects(supervisor.tick(), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(fake.acts.map((entry) => [entry.key, entry.action]), [["s1:db:0", "died"]]);
});

void test("a stop whose first emit fails has already recorded every unit stopped", async () => {
  const { supervisor, ports, file, runs } = rig(unit("ready"), unit("ready", {}, "s1:web:1"));
  ports.client.emit = () => Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  await assert.rejects(supervisor.stop("web"), refusedWith("REALM_NOT_ACTIVE"));
  assert.deepEqual(file.state.stopped, ["s1:web:0", "s1:web:1"]);
  assert.deepEqual(runs, ["realm-signal REALM_SERVICE=web KILL"]);
});

void test("stopping an unknown service is refused, and a failed kill is reported", async () => {
  const { supervisor, session, runs } = rig(unit("ready"));
  await assert.rejects(supervisor.stop("db"), refusedWith("POLICY_DENIED"));
  session.sandbox = () => ({ exitCode: 1 });
  await assert.rejects(supervisor.stop("web"), refusedWith("REALM_NOT_ACTIVE"));
  session.state = "stopped";
  const before = runs.length;
  assert.deepEqual(await supervisor.stop("web"), [{ name: "web", state: "stopped" }]);
  assert.equal(runs.length, before);
});
