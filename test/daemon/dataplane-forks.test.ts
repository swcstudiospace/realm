import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
