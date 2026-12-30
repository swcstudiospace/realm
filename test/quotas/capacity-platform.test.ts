import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureCapacity, checkAdmission } from "../../src/quotas/capacity.js";
import { reapOrphans, type OrphanReapOutcome } from "../../src/quotas/reaping.js";
import { writeWorkspaceEntry } from "../../src/session/workspace-registry.js";
import { bindRoot } from "../../src/fs/root.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { snapshotWorkspace } from "../../src/session/checkpoint.js";

// A temp state dir with one workspace registered and one small snapshot.
async function fixture(t: TestContext): Promise<{ stateDir: string }> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-cap-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "hello");
  const stateDir = join(base, "state");
  const entry = writeWorkspaceEntry(stateDir, bindRoot(ws), sessionIdOfWorkspace(ws));
  await snapshotWorkspace({ entry, stateRoot: stateDir, sandboxRunning: () => false, checkpointId: "snap-1" });
  return { stateDir };
}

const GIB = 1024 * 1024 * 1024;

// A fixed host: four idle cores, so cpu binds at four machines.
const IDLE_HOST: NonNullable<Parameters<typeof measureCapacity>[3]> = {
  cpus: () => Array.from({ length: 4 }, () => ({ model: "fixed", speed: 1, times: { user: 0, nice: 0, sys: 0, idle: 1, irq: 0 } })),
  totalmem: () => 64 * GIB,
  freemem: () => 64 * GIB,
  uptime: () => 1,
  freeDiskBytes: () => Promise.resolve(1024 * GIB),
};

void test("R7: the capacity drill produces a record whose binding resource is the min headroom", async (t) => {
  const { stateDir } = await fixture(t);
  const record = await measureCapacity(stateDir, ["x"]);
  assert.equal(record.version, "1");
  assert.equal(record.perMachine.provenance, "checkpoint-committed");
  assert.ok(record.headrooms.length >= 3, "cpu, ram and disk headrooms are all measured");
  // The sustainable count is the minimum over the three; the binding
  // resource names the one with the fewest.
  const minima = Math.min(...record.headrooms.map((h) => h.sustainable));
  assert.equal(record.sustainableMachines, minima);
  const binding = record.headrooms.find((h) => h.resource === record.bindingResource);
  assert.equal(binding?.sustainable, minima, "the binding resource explains the number");
  assert.ok(record.sustainableMachines >= 0, "the record carries a real count");
});

void test("R7: a young orphan survives and an old one reaps, with the audit showing both", async () => {
  const now = Date.now();
  const outcomes: OrphanReapOutcome[] = [];
  const evicted: string[] = [];
  const { reaped, protected: warmed } = await reapOrphans({
    nowMs: now,
    graceMs: 60_000,
    candidates: [
      { sessionId: "gone-old", checkpointId: "ck-old", mtimeMs: now - 300_000 },
      { sessionId: "gone-young", checkpointId: "ck-young", mtimeMs: now - 10_000 },
      { sessionId: "still-here", checkpointId: "ck-live", mtimeMs: now - 300_000 },
    ],
    sessionAlive: (id) => id === "still-here",
    evict: (sessionId, checkpointId) => {
      evicted.push(`${sessionId}/${checkpointId}`);
    },
    audit: (outcome) => outcomes.push(outcome),
  });
  assert.deepEqual(evicted, ["gone-old/ck-old"], "only the old orphan reaped");
  assert.equal(reaped.length, 1);
  assert.equal(warmed.length, 2);
  const audited = outcomes.map((o) => `${o.outcome}:${o.checkpointId}`);
  assert.ok(audited.includes("reaped:ck-old"), "the audit shows the reap");
  assert.ok(audited.includes("protected:ck-young"), "the audit shows the grace protection");
  assert.ok(audited.includes("protected:ck-live"), "the audit shows the live protection");
  assert.ok(reaped[0]?.reason.includes("past grace") === true, "the reap names its reason");
  assert.ok(warmed.some((w) => w.reason.includes("grace")), "the young orphan names the grace window");
});

void test("R7: exhaustion refuses with the capacity payload in the structured refusal", async (t) => {
  const { stateDir } = await fixture(t);
  const record = await measureCapacity(stateDir, ["x"], undefined, IDLE_HOST);
  assert.equal(record.sustainableMachines, 4);
  assert.equal(record.bindingResource, "cpu");
  const admitted = checkAdmission(record, Math.max(0, record.sustainableMachines - 1));
  assert.equal(admitted.admitted, true);
  const refused = checkAdmission(record, record.sustainableMachines + 1);
  assert.equal(refused.admitted, false);
  assert.ok(refused.refusal !== undefined, "the refusal carries the payload");
  const reason = refused.refusal.reason;
  assert.equal(refused.refusal.state, "refused");
  assert.equal(refused.refusal.code, "POLICY_DENIED");
  assert.equal(refused.refusal.retryable, false);
  assert.ok(typeof reason === "string" && reason.includes(record.bindingResource), "the payload names the binding resource");
  assert.ok(typeof reason === "string" && reason.includes(String(record.sustainableMachines)), "the payload carries the sustainable count");
});
