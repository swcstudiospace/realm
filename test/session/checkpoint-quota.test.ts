// Checkpoint quota gate (Phase 62): hold-protected eviction on create, refuse-plus-POLICY_DENIED
// past the caps, no corruption of retained checkpoints. Hermetic: real temporary directories,
// no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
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
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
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
