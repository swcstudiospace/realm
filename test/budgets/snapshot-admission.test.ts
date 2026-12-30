// The disk budget over the workspace snapshot paths (E15, FF-H-1 and FF-H-2): diskMb bounds the workspace plus checkpoint footprint,
// and a snapshot is admitted before its copy with the bytes it would add. Real workspace, real state directory, real checkpoint library.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordScratchDir } from "../../src/runtime/scratch-record.js";
import { sessionFootprintBytes } from "../../src/budgets/footprint.js";
import { admitSnapshotBytes, snapshotAdmissionFor, snapshotAdmissionFromPolicyFile } from "../../src/budgets/snapshot-admission.js";
import { BudgetExceededError } from "../../src/core/budgets.js";
import { bindRoot } from "../../src/fs/root.js";
import { snapshotWorkspace } from "../../src/session/checkpoint.js";
import { snapshotRecorded, takeBoundarySnapshot } from "../../src/session/checkpoint-lineage.js";
import { LineageStore } from "../../src/session/lineage.js";
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";

const MIB = 1024 * 1024;

interface Fixture {
  readonly ws: string;
  readonly state: string;
  readonly entry: WorkspaceEntry;
  readonly sessionId: string;
}

// A workspace holding one 3 MiB file.
function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-snapshot-admission-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "blob.bin"), Buffer.alloc(3 * MIB, 1));
  const state = join(base, "state");
  const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { ws, state, entry, sessionId: entry.sessionId };
}

function scope(f: Fixture) {
  return { entry: f.entry, stateRoot: f.state, sandboxRunning: () => false };
}

function checkpointNames(f: Fixture): string[] {
  const dir = checkpointSessionDirOf(f.state, f.sessionId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl")) : [];
}

function auditTools(f: Fixture): string[] {
  const file = join(f.state, "audit", `${f.sessionId}.jsonl`);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { tool: string }).tool)
    : [];
}

function admissionOf(f: Fixture, diskMb: number | undefined) {
  return snapshotAdmissionFor({
    stateDir: f.state,
    sessionId: f.sessionId,
    workspaceRoot: f.ws,
    budgets: diskMb === undefined ? undefined : { diskMb, softRatio: 0.8 },
  });
}

void test("FF-H-1: the footprint diskMb bounds counts the workspace as well as the checkpoints", async (t) => {
  const f = fixture(t);
  const before = await sessionFootprintBytes({ stateDir: f.state, sessionId: f.sessionId, workspaceRoot: f.ws });
  assert.ok(before >= 3 * MIB, "the workspace bytes are counted with no checkpoint at all");
  await snapshotWorkspace({ ...scope(f), checkpointId: "one" });
  const after = await sessionFootprintBytes({ stateDir: f.state, sessionId: f.sessionId, workspaceRoot: f.ws });
  assert.ok(after >= 6 * MIB, "the checkpoint's copy adds to the workspace");
  writeFileSync(join(f.ws, "build.out"), Buffer.alloc(MIB, 2));
  assert.ok((await sessionFootprintBytes({ stateDir: f.state, sessionId: f.sessionId, workspaceRoot: f.ws })) >= after + MIB, "bytes written into the workspace (by an exec) are counted");
});

void test("FF-H-2: a create whose copy would overshoot diskMb is refused before anything is written, though the footprint was under the limit", async (t) => {
  const f = fixture(t);
  const admit = admissionOf(f, 4);
  assert.ok(admit !== undefined);
  // The footprint is 3 MiB, under the 4 MiB limit, so a check of the existing footprint alone would pass; the copy adds 3 MiB more.
  await assert.rejects(snapshotRecorded({ ...scope(f), checkpointId: "big", admit }), (error: unknown) => error instanceof BudgetExceededError && error.breach.limit === 4);
  assert.deepEqual(checkpointNames(f), [], "no checkpoint, partial or reserved, is left");
  assert.ok(auditTools(f).includes("budget.hard.diskMb"), "the refusal is audited");
});

void test("FF-H-2: the phase-boundary snapshot is held to diskMb too, and leaves no checkpoint or lineage node behind", async (t) => {
  const f = fixture(t);
  const admit = admissionOf(f, 4);
  assert.ok(admit !== undefined);
  await assert.rejects(takeBoundarySnapshot({ ...scope(f), phase: "build", admit }), (error: unknown) => error instanceof BudgetExceededError);
  assert.deepEqual(checkpointNames(f), []);
  assert.equal(new LineageStore(f.state, f.sessionId).list().length, 0);
});

void test("FF-H-2: a snapshot that fits the budget is taken, and the admission was asked with the bytes the copy adds", async (t) => {
  const f = fixture(t);
  const asked: number[] = [];
  const real = admissionOf(f, 100);
  assert.ok(real !== undefined);
  const result = await takeBoundarySnapshot({
    ...scope(f),
    phase: "build",
    admit: async (projected) => {
      asked.push(projected);
      await real(projected);
    },
  });
  assert.equal(result.reused, false);
  assert.deepEqual(asked, [3 * MIB]);
  assert.equal(checkpointNames(f).length, 1);
});

void test("a policy with no diskMb has no admission, and the admission of a policy file reads the file's budgets", (t) => {
  const f = fixture(t);
  assert.equal(admissionOf(f, undefined), undefined);
  const policyPath = join(f.state, "..", "policy.json");
  assert.equal(snapshotAdmissionFromPolicyFile({ stateDir: f.state, sessionId: f.sessionId, workspaceRoot: f.ws, policyPath }), undefined, "no policy file, no budget");
  writeFileSync(policyPath, JSON.stringify({ workspaceRoots: [f.ws], budgets: { diskMb: 4 } }));
  const admit = snapshotAdmissionFromPolicyFile({ stateDir: f.state, sessionId: f.sessionId, workspaceRoot: f.ws, policyPath });
  assert.ok(admit !== undefined);
});

void test("an admission with nothing to measure admits and a soft projection is admitted and reported", async () => {
  const reports: string[] = [];
  const reporter = {
    report: (breach: { level: string }) => {
      reports.push(breach.level);
    },
    forecast: () => undefined,
  };
  await admitSnapshotBytes({ budgets: { diskMb: 10, softRatio: 0.8 }, reporter, measureDiskBytes: undefined, projectedBytes: 1e12 });
  assert.deepEqual(reports, []);
  await admitSnapshotBytes({ budgets: { diskMb: 10, softRatio: 0.8 }, reporter, measureDiskBytes: () => Promise.resolve(4 * MIB), projectedBytes: 5 * MIB });
  assert.deepEqual(reports, ["soft"]);
});

void test("bytes on the session's recorded scratch volume are part of the footprint", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "realm-footprint-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  writeFileSync(join(scratch, "blob"), Buffer.alloc(4096));
  const scope = { stateDir: root, sessionId: "s1", workspaceRoot: join(root, "absent") };
  assert.equal(await sessionFootprintBytes(scope), 0);
  recordScratchDir(root, "s1", { Mounts: [{ Destination: "/scratch", Source: scratch }] });
  assert.equal(await sessionFootprintBytes(scope), 4096);
});

void test("a scratch record that is a symbolic link or not a regular file is refused, not followed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "realm-footprint-link-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const record = join(root, "scratch-dirs", "s1");
  mkdirSync(join(root, "scratch-dirs"));
  writeFileSync(join(root, "planted"), `${root}\n`);
  symlinkSync(join(root, "planted"), record);
  const scope = { stateDir: root, sessionId: "s1", workspaceRoot: join(root, "absent") };
  await assert.rejects(sessionFootprintBytes(scope), { code: "SCHEMA_INVALID" });
  rmSync(record);
  mkdirSync(record);
  await assert.rejects(sessionFootprintBytes(scope), { code: "SCHEMA_INVALID" });
});
