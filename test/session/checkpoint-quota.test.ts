// Checkpoint quota gate (Phase 62): hold-protected eviction on create, refuse-plus-POLICY_DENIED
// past the caps, no corruption of retained checkpoints. Hermetic: real temporary directories,
// no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import {
  restoreWorkspace,
  snapshotWorkspace,
  type SandboxRunning,
} from "../../src/session/checkpoint.js";
import { snapshotRecorded, takeBoundarySnapshot } from "../../src/session/checkpoint-lineage.js";
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { auditFileOf } from "../../src/session/reset-inventory.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";
import { resolveQuotaLimits, type QuotaLimits } from "../../src/quotas/quotas.js";

interface Fixture {
  readonly ws: string;
  readonly state: string;
  readonly entry: WorkspaceEntry;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-checkpoint-quota-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "data.txt"), "checkpointed content");
  const state = join(base, "state");
  const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { ws, state, entry };
}

const stopped: SandboxRunning = () => false;

function scope(f: Fixture, sandboxRunning: SandboxRunning = stopped) {
  return { entry: f.entry, stateRoot: f.state, sandboxRunning };
}

function checkpointIds(f: Fixture): string[] {
  return readdirSync(checkpointSessionDirOf(f.state, f.entry.sessionId)).sort();
}

async function create(f: Fixture, checkpointId: string, quota?: QuotaLimits): Promise<void> {
  await snapshotWorkspace({ ...scope(f), checkpointId, ...(quota === undefined ? {} : { quota }) });
}

async function restoreBytes(f: Fixture, checkpointId: string): Promise<string> {
  writeFileSync(join(f.ws, "data.txt"), "changed after the snapshot");
  const result = await restoreWorkspace({ ...scope(f), checkpointId });
  assert.equal(result.manifest.entries.length > 0, true);
  return readFileSync(join(f.ws, "data.txt"), "utf8");
}

void test("past the count cap the oldest checkpoint is evicted and the create succeeds", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 2 });
  await create(f, "c1", quota);
  await create(f, "c2", quota);
  await create(f, "c3", quota);
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c2", "c3"]);
  assert.equal(await restoreBytes(f, "c3"), "checkpointed content");
  assert.equal(await restoreBytes(f, "c2"), "checkpointed content");
});

void test("the only checkpoint past the byte cap refuses and stays restorable", async (t) => {
  const f = fixture(t);
  await create(f, "c1");
  const quota = resolveQuotaLimits({ maxCheckpointBytesPerSession: 1 });
  await assert.rejects(create(f, "c2", quota), (error: unknown) => {
    return error instanceof RealmError && error.code === "POLICY_DENIED";
  });
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c1"]);
  assert.equal(await restoreBytes(f, "c1"), "checkpointed content");
});

void test("an active sandbox holds every checkpoint: refuse without evicting", async (t) => {
  const f = fixture(t);
  await create(f, "c1");
  let calls = 0;
  const flapping: SandboxRunning = () => {
    calls += 1;
    return calls > 1;
  };
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 1 });
  await assert.rejects(
    snapshotWorkspace({ ...scope(f, flapping), checkpointId: "c2", quota }),
    (error: unknown) => {
      return error instanceof RealmError && error.code === "POLICY_DENIED";
    },
  );
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c1"]);
  assert.equal(await restoreBytes(f, "c1"), "checkpointed content");
});

void test("without a quota the create runs unbounded as before", async (t) => {
  const f = fixture(t);
  await create(f, "c1");
  await create(f, "c2");
  await create(f, "c3");
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c1", "c2", "c3"]);
});

void test("a refused create leaves no partial checkpoint behind", async (t) => {
  const f = fixture(t);
  await create(f, "c1");
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 1 });
  await assert.rejects(create(f, "c2", quota), (error: unknown) => {
    return error instanceof RealmError && error.code === "POLICY_DENIED";
  });
  assert.equal(existsSync(join(checkpointSessionDirOf(f.state, f.entry.sessionId), "c2")), false);
});

void test("a quota eviction is audited once", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 2 });
  await create(f, "c1", quota);
  await create(f, "c2", quota);
  await create(f, "c3", quota);
  const evictions = readFileSync(auditFileOf(f.state, f.entry.sessionId), "utf8")
    .split("\n")
    .filter((line) => line.includes("checkpoint.evict"));
  assert.equal(evictions.length, 1);
});

void test("a snapshot that fails after the quota gate has evicted nothing", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 2 });
  await create(f, "c1", quota);
  await create(f, "c2", quota);
  // The gate plans to evict c1; the pair record, the last step before the commit, then refuses its malformed id.
  await assert.rejects(
    snapshotWorkspace({ ...scope(f), checkpointId: "c3", quota, pair: { substrateCheckpointId: "not a safe id" } }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c1", "c2"]);
  assert.equal(await restoreBytes(f, "c1"), "checkpointed content");
  // The same create without the failing step does evict c1, so the refused one had planned the eviction.
  await create(f, "c3", quota);
  assert.deepEqual(checkpointIds(f).filter((name) => !name.startsWith(".")), ["c2", "c3"]);
});

void test("boundary snapshots leave room for evictable checkpoints: plain creates keep succeeding", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 4 });
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan", quota });
  const second = await takeBoundarySnapshot({ ...scope(f), phase: "build", quota });
  await assert.rejects(
    takeBoundarySnapshot({ ...scope(f), phase: "verify", quota }),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
  );
  for (const id of ["c3", "c4", "c5", "c6"]) {
    await snapshotRecorded({ ...scope(f), checkpointId: id, quota });
  }
  const names = checkpointIds(f).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl"));
  assert.deepEqual(names, [first.checkpointId, second.checkpointId, "c5", "c6"].sort());
  assert.equal(await restoreBytes(f, first.checkpointId), "checkpointed content");
});

void test("a quota-gated library create never evicts a boundary snapshot, with no lineage plumbing", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 3 });
  const boundary = await takeBoundarySnapshot({ ...scope(f), phase: "plan", quota });
  await create(f, "c2", quota);
  await create(f, "c3", quota);
  await create(f, "c4", quota);
  const names = checkpointIds(f).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl"));
  assert.deepEqual(names, [boundary.checkpointId, "c3", "c4"].sort());
});

void test("a plain create is evicted while an older boundary snapshot is kept", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 3 });
  const boundary = await takeBoundarySnapshot({ ...scope(f), phase: "plan", quota });
  await snapshotRecorded({ ...scope(f), checkpointId: "c2", quota });
  await snapshotRecorded({ ...scope(f), checkpointId: "c3", quota });
  await snapshotRecorded({ ...scope(f), checkpointId: "c4", quota });
  const names = checkpointIds(f).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl"));
  assert.deepEqual(names, [boundary.checkpointId, "c3", "c4"].sort());
});

void test("a plain create cannot take the reserved boundary id form", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 3 });
  const reserved = `bnd-${"1".repeat(24)}`;
  for (const run of [() => create(f, reserved, quota), () => snapshotRecorded({ ...scope(f), checkpointId: reserved, quota })]) {
    await assert.rejects(run(), (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
  }
  assert.equal(existsSync(join(checkpointSessionDirOf(f.state, f.entry.sessionId), reserved)), false);
});

void test("the held set stays under the reserve with evicted boundary nodes and boundary ids without a node", async (t) => {
  const f = fixture(t);
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 4 });
  const sessionDir = checkpointSessionDirOf(f.state, f.entry.sessionId);
  // Boundary nodes whose checkpoints are gone from the disk hold no slot.
  for (const phase of ["plan", "build"]) {
    const gone = await takeBoundarySnapshot({ ...scope(f), phase, quota });
    rmSync(join(sessionDir, gone.checkpointId), { recursive: true, force: true });
  }
  const kept = await takeBoundarySnapshot({ ...scope(f), phase: "verify", quota });
  // A boundary id on the disk without a node (a crash between the commit and the node) is held by its id and counts.
  const orphan = `bnd-${"0".repeat(24)}`;
  cpSync(join(sessionDir, kept.checkpointId), join(sessionDir, orphan), { recursive: true });
  await assert.rejects(
    takeBoundarySnapshot({ ...scope(f), phase: "ship", quota }),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
  );
  for (const id of ["c1", "c2", "c3", "c4"]) {
    await snapshotRecorded({ ...scope(f), checkpointId: id, quota });
  }
  const names = checkpointIds(f).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl"));
  assert.deepEqual(names, [kept.checkpointId, orphan, "c3", "c4"].sort());
});
