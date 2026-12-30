import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { recordPair, readPairs, lookupPairs } from "../../src/session/pairs.js";
import { snapshotWorkspace } from "../../src/session/checkpoint.js";
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";

// A temp base with one workspace registered through the real registry.
function fixture(t: TestContext): { stateDir: string; entry: WorkspaceEntry } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-pairs-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "hello");
  const stateDir = join(base, "state");
  const entry = writeWorkspaceEntry(stateDir, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { stateDir, entry };
}

function sessionIdOf(entry: WorkspaceEntry): string {
  return entry.sessionId;
}

void test("R5: a pair recorded substrate-first round-trips through pairs.jsonl and the lookup", (t) => {
  const { stateDir, entry } = fixture(t);
  const sessionId = sessionIdOf(entry);
  const record = recordPair(stateDir, sessionId, {
    substrateCheckpointId: "sub-1",
    realmSnapshotId: "snap-1",
    order: "substrate-first",
    graphId: "graph-1",
    tenancy: { kind: "swarm-lane", work: { claimId: "claim-1" } },
  });
  assert.equal(record.sessionId, sessionId);
  assert.equal(record.order, "substrate-first");
  const read = readPairs(stateDir, sessionId);
  assert.equal(read.length, 1);
  const first = read[0];
  assert.ok(first !== undefined);
  assert.equal(first.substrateCheckpointId, "sub-1");
  assert.equal(first.realmSnapshotId, "snap-1");
  const byGraph = lookupPairs(stateDir, { graphId: "graph-1" });
  assert.equal(byGraph.length, 1);
  const [found] = byGraph;
  assert.ok(found !== undefined && found.ageMs >= 0, "the lookup carries ages");
  assert.equal(lookupPairs(stateDir, { substrateCheckpointId: "sub-1" }).length, 1);
  assert.equal(lookupPairs(stateDir, { realmSnapshotId: "snap-1" }).length, 1);
  assert.equal(lookupPairs(stateDir, { graphId: "graph-other" }).length, 0);
});

void test("R5: a pair recorded realm-first is recorded and found", (t) => {
  const { stateDir, entry } = fixture(t);
  const sessionId = sessionIdOf(entry);
  recordPair(stateDir, sessionId, {
    substrateCheckpointId: "sub-2",
    realmSnapshotId: "snap-2",
    order: "realm-first",
    graphId: "graph-2",
  });
  const found = lookupPairs(stateDir, { graphId: "graph-2" });
  assert.equal(found.length, 1);
  const [only] = found;
  assert.ok(only !== undefined && only.order === "realm-first");
  assert.equal(only.substrateCheckpointId, "sub-2");
  assert.equal(only.realmSnapshotId, "snap-2");
});

void test("R5: the lookup returns the complete pair set for a graph with three checkpoints", (t) => {
  const { stateDir, entry } = fixture(t);
  const sessionId = sessionIdOf(entry);
  for (const n of [1, 2, 3]) {
    recordPair(stateDir, sessionId, {
      substrateCheckpointId: `sub-${String(n)}`,
      realmSnapshotId: `snap-${String(n)}`,
      order: n === 2 ? "realm-first" : "substrate-first",
      graphId: "graph-3",
    });
  }
  const found = lookupPairs(stateDir, { graphId: "graph-3" });
  assert.equal(found.length, 3);
  assert.deepEqual(found.map((f) => f.realmSnapshotId).sort(), ["snap-1", "snap-2", "snap-3"]);
  assert.deepEqual(found.map((f) => f.substrateCheckpointId).sort(), ["sub-1", "sub-2", "sub-3"]);
});

void test("R5: malformed ids and empty queries are SCHEMA_INVALID", (t) => {
  const { stateDir, entry } = fixture(t);
  const sessionId = sessionIdOf(entry);
  assert.throws(
    () =>
      recordPair(stateDir, sessionId, {
        substrateCheckpointId: "bad id!",
        realmSnapshotId: "snap-1",
        order: "substrate-first",
      }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.throws(
    () => lookupPairs(stateDir, {}),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("R5: a snapshot through the seam records its pair; a gate-failed snapshot never pairs", async (t) => {
  const { stateDir, entry } = fixture(t);
  await snapshotWorkspace({
    entry,
    stateRoot: stateDir,
    sandboxRunning: () => false,
    checkpointId: "snap-1",
    pair: { substrateCheckpointId: "sub-1", graphId: "graph-1" },
  });
  assert.equal(lookupPairs(stateDir, { graphId: "graph-1" }).length, 1, "the committed snapshot paired");
  await assert.rejects(
    snapshotWorkspace({
      entry,
      stateRoot: stateDir,
      sandboxRunning: () => false,
      checkpointId: "snap-2",
      quota: { maxCheckpointsPerSession: 0, maxCheckpointBytesPerSession: 1, maxStateBytes: 1 },
      pair: { substrateCheckpointId: "sub-2", graphId: "graph-1" },
    }),
  );
  assert.equal(lookupPairs(stateDir, { graphId: "graph-1" }).length, 1, "the gate-failed snapshot never paired");
});

void test("a torn line is skipped and reported, and the next append is still readable", (t) => {
  const { stateDir, entry } = fixture(t);
  const sessionId = sessionIdOf(entry);
  const pair = { substrateCheckpointId: "sub-1", realmSnapshotId: "snap-1", order: "substrate-first" } as const;
  recordPair(stateDir, sessionId, pair);
  appendFileSync(join(checkpointSessionDirOf(stateDir, sessionId), "pairs.jsonl"), '{"substrateCheck');
  recordPair(stateDir, sessionId, { ...pair, realmSnapshotId: "snap-2" });
  const damaged: number[] = [];
  const read = readPairs(stateDir, sessionId, (_session, lines) => damaged.push(lines));
  assert.deepEqual(read.map((record) => record.realmSnapshotId), ["snap-1", "snap-2"]);
  assert.deepEqual(damaged, [1]);
});
