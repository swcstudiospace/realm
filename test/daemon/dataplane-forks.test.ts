import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createForkRaces, type ForkHost } from "../../src/daemon/dataplane-forks.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import { bindRoot } from "../../src/fs/root.js";
import { createLogger } from "../../src/observe/logger.js";
import { snapshotRecorded } from "../../src/session/checkpoint-lineage.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { workspaceEntryOf } from "../../src/session/workspace-registry.js";
import { fakeDataplane } from "../support/fake-dataplane.js";

void test("Given a crash after adoption, When resumed, Then losing forks are reaped once.", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-fork-")));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const stateDir = join(base, "state");
  const origin = join(base, "project");
  mkdirSync(origin);
  writeFileSync(join(origin, "a.txt"), "origin");
  const pinned = bindRoot(origin);
  const sessionId = sessionIdOfWorkspace(pinned.realPath);
  await snapshotRecorded({ entry: workspaceEntryOf(pinned, sessionId), stateRoot: stateDir, sandboxRunning: () => false, checkpointId: "c1" });

  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "race", state: "forking", data: input }),
    act: (record) => record,
  });
  const host: ForkHost = { entry: () => undefined, up: () => Promise.resolve(), down: () => Promise.resolve() };
  const logger = createLogger({ sink: { write: () => true }, level: "error", now: () => new Date() });
  const deps = { stateDir, client: fake.client, host, logger };
  // Only the identity and the pinned root of the origin are read.
  const entry = { sessionId, pinned } as unknown as SessionEntry;
  const started = await createForkRaces(deps).start(entry, { checkpointId: "c1", raceKey: "r", workers: ["w1", "w2"], judge: "j" });
  const [winner, loser] = started.forks;
  assert.ok(winner);
  assert.ok(loser);
  assert.equal(readFileSync(join(loser.workspaceRoot, "a.txt"), "utf8"), "origin");
  writeFileSync(join(winner.workspaceRoot, "a.txt"), "winner");

  const record = fake.records.get("race");
  assert.ok(record);
  fake.records.set("race", { ...record, state: "adopted", data: { ...record.data, winner: winner.sessionId } });
  await createForkRaces(deps).tick();
  await createForkRaces(deps).tick();

  assert.equal(readFileSync(join(origin, "a.txt"), "utf8"), "winner");
  assert.equal(existsSync(winner.workspaceRoot), false);
  assert.equal(existsSync(loser.workspaceRoot), false);
  const reaped = fake.emitted.filter((event) => event.payload["action"] === "realm.fork.reaped").map((event) => event.sessionId);
  assert.deepEqual(reaped.sort(), [winner.sessionId, loser.sessionId].sort());
});

async function racing(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-fork-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const origin = join(base, "project");
  mkdirSync(origin);
  writeFileSync(join(origin, "a.txt"), "origin");
  const pinned = bindRoot(origin);
  const sessionId = sessionIdOfWorkspace(pinned.realPath);
  await snapshotRecorded({ entry: workspaceEntryOf(pinned, sessionId), stateRoot: stateDir, sandboxRunning: () => false, checkpointId: "c1" });

  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "race", state: "forking", data: input }),
    act: (record) => record,
  });
  // The sandboxes the daemon holds, and what a verification command answers in one.
  const live = new Set<string>();
  const ups: string[] = [];
  const sandbox = { exit: 0, refuse: false, down: false };
  const host: ForkHost = {
    entry: (id) =>
      live.has(id)
        ? ({
            handle: {
              controller: { snapshot: () => ({ state: "active" }) },
              dispatcher: {
                call: () => Promise.resolve(sandbox.refuse ? { outcome: "refused", code: "BUDGET_EXCEEDED" } : { outcome: "done", tool: "exec", value: { exitCode: sandbox.exit } }),
              },
            },
          } as unknown as SessionEntry)
        : undefined,
    up: (root) => {
      if (sandbox.down) {
        return Promise.reject(new Error("no sandbox"));
      }
      ups.push(root);
      live.add(sessionIdOfWorkspace(root));
      return Promise.resolve();
    },
    down: (id) => {
      live.delete(id);
      return Promise.resolve();
    },
  };
  const warnings: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line: string) => {
        warnings.push(line);
        return true;
      },
    },
    level: "warn",
    now: () => new Date(0),
  });
  const races = createForkRaces({ stateDir, client: fake.client, host, logger });
  const entry = { sessionId, pinned } as unknown as SessionEntry;
  const request = { checkpointId: "c1", raceKey: "r", workers: ["w1", "w2"], judge: "j" };
  const forkDirs = (): string[] => readdirSync(base).filter((name) => name.startsWith(".project-fork-"));
  const move = (state: string, data: Record<string, unknown> = {}): void => {
    const record = fake.records.get("race");
    assert.ok(record);
    fake.records.set("race", { ...record, state, data: { ...record.data, ...data } });
  };
  const emitted = (action: string): string[] => fake.emitted.filter((event) => event.payload["action"] === action).map((event) => event.sessionId);
  return { base, origin, sessionId, fake, live, ups, sandbox, warnings, races, entry, request, forkDirs, move, emitted };
}

const refusedAs =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("a fork starts only from what the origin holds now, and never over an existing fork", async (t) => {
  const { base, origin, sessionId, races, entry, request, forkDirs } = await racing(t);
  const suffix = createHash("sha256").update(JSON.stringify([sessionId, "c1", "r"])).digest("hex").slice(0, 8);
  const second = join(base, `.project-fork-${suffix}-2`);
  mkdirSync(second);
  await assert.rejects(races.start(entry, request), refusedAs("LOCK_CONFLICT"));
  assert.deepEqual(forkDirs(), [`.project-fork-${suffix}-2`]);

  writeFileSync(join(origin, "a.txt"), "moved on");
  await assert.rejects(races.start(entry, request), refusedAs("ROLLBACK_REFUSED"));
});

void test("a race substrate refuses to record leaves no fork behind", async (t) => {
  const { fake, races, entry, request, forkDirs } = await racing(t);
  fake.client.create = () => Promise.resolve({ ok: false });
  await assert.rejects(races.start(entry, request), refusedAs("POLICY_DENIED"));
  assert.deepEqual(forkDirs(), []);
});

void test("after one sandbox fails to start the rest are not tried, and a restart reports the set as incomplete", async (t) => {
  const { sandbox, ups, races, entry, request, emitted } = await racing(t);
  sandbox.down = true;
  const started = await races.start(entry, request);
  assert.deepEqual(started.forks.map((fork) => fork.bound), [false, false]);
  assert.deepEqual(ups, []);
  assert.deepEqual(emitted("realm.fork.refused"), [started.forks[0]?.sessionId]);
  await races.tick();
  assert.equal(emitted("realm.fork.refused").length, 2);
});

void test("finish reports the verification verdict of a fork's own sandbox", async (t) => {
  const { sandbox, sessionId, races, entry, request, emitted } = await racing(t);
  const fork = (await races.start(entry, request)).forks[0];
  assert.ok(fork);
  assert.deepEqual(await races.finish(fork.sessionId, ["make"]), { race: "race", passed: true });
  sandbox.exit = 2;
  assert.deepEqual(await races.finish(fork.sessionId, ["make"]), { race: "race", passed: false });
  sandbox.refuse = true;
  await assert.rejects(races.finish(fork.sessionId, ["make"]), refusedAs("BUDGET_EXCEEDED"));
  await assert.rejects(races.finish(sessionId, ["make"]), refusedAs("REALM_NOT_ACTIVE"));
  assert.equal(emitted("realm.fork.finished").length, 2);
});

void test("judging reports the origin's digest, a discarded race reaps every fork, and a lost record changes nothing", async (t) => {
  const { fake, warnings, races, entry, request, forkDirs, move, emitted } = await racing(t);
  await races.start(entry, request);
  move("judging");
  await races.tick();
  const digest = fake.emitted.find((event) => event.payload["action"] === "realm.fork.origin")?.payload["digest"];
  assert.equal(digest, fake.records.get("race")?.data["originDigest"]);
  move("waiting");
  await races.tick();
  assert.equal(forkDirs().length, 2);

  const get = fake.client.get.bind(fake.client);
  fake.client.get = () => Promise.reject(new Error("substrate down"));
  await races.tick();
  assert.ok(warnings.some((line) => line.includes("dataplane.fork_tick_failed")));
  fake.client.get = () => Promise.resolve(undefined);
  await races.tick();
  assert.equal(forkDirs().length, 2);

  fake.client.get = get;
  move("discarded");
  await races.tick();
  assert.deepEqual(forkDirs(), []);
  assert.equal(emitted("realm.fork.reaped").length, 2);
});

void test("an adopted fork is not applied over an origin that moved, and the winner is kept", async (t) => {
  const { origin, warnings, races, entry, request, forkDirs, move, emitted } = await racing(t);
  const [winner] = (await races.start(entry, request)).forks;
  assert.ok(winner);
  writeFileSync(join(winner.workspaceRoot, "a.txt"), "winner");
  writeFileSync(join(origin, "a.txt"), "owner edit");
  move("adopted", { winner: winner.sessionId });
  await races.tick();
  assert.equal(readFileSync(join(origin, "a.txt"), "utf8"), "owner edit");
  assert.equal(readFileSync(join(winner.workspaceRoot, "a.txt"), "utf8"), "winner");
  assert.equal(forkDirs().length, 1);
  assert.equal(emitted("realm.fork.apply_refused").length, 1);
  assert.ok(warnings.some((line) => line.includes("dataplane.fork_origin_moved")));
});

void test("a running origin is stopped for the adoption and brought up again", async (t) => {
  const { origin, sessionId, live, ups, races, entry, request, move } = await racing(t);
  const [winner] = (await races.start(entry, request)).forks;
  assert.ok(winner);
  writeFileSync(join(winner.workspaceRoot, "a.txt"), "winner");
  live.add(sessionId);
  move("adopted", { winner: winner.sessionId });
  await races.tick();
  assert.equal(readFileSync(join(origin, "a.txt"), "utf8"), "winner");
  assert.equal(ups.at(-1), origin);
  assert.ok(live.has(sessionId));
});
