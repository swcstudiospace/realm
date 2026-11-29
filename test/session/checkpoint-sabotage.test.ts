// Sabotage variant of the reboot drill (Phase 63, decision B: drill-level
// isolation, decided with the orchestrator on 2026-11-29).
//
// A corrupt checkpoint copy refuses SCHEMA_INVALID and leaves the workspace
// intact — that fail-closed property is what these tests prove. The
// corruption happens on a copy inside the test's own isolated state root
// (a tmpdir fixture, never operator or live state), so product code is
// unchanged and no quarantine concept is invented.
//
// OPEN product decision (recorded, not implemented): quarantine-on-restore —
// moving a corrupt checkpoint aside for forensics instead of leaving it in
// place — stays open for a future design phase. Open questions: how long a
// quarantined checkpoint is kept, how it counts against snapshot quotas,
// and what surface lists it. No quarantine concept exists in src/ today.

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
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { restoreWorkspace, type SandboxRunning, snapshotWorkspace } from "../../src/session/checkpoint.js";
import { checkpointDirOf, checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";

interface Fixture {
  readonly base: string;
  readonly ws: string;
  readonly state: string;
  readonly entry: WorkspaceEntry;
}

// Real directories under a temporary base, removed when the test ends. The
// workspace is base/ws, registered through the real registry under
// base/state. Nothing is mocked, and no live state is touched: the
// corruption is isolated to this fixture's own copy.
function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-checkpoint-sabotage-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  const state = join(base, "state");
  const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { base, ws, state, entry };
}
function scope(f: Fixture, sandboxRunning: SandboxRunning = () => false) {
  return { entry: f.entry, stateRoot: f.state, sandboxRunning };
}


async function rejectsSchemaInvalid(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
}


// The workspace tree as sorted relative paths with file bytes, for the
// byte-exact intact comparison after a refused restore.
function treeSnapshot(ws: string): readonly (readonly [string, string])[] {
  const rows: [string, string][] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        rows.push([relative(ws, full), readFileSync(full, "utf8")]);
      }
    }
  };
  walk(ws);
  return rows;
}

function workDirsOf(f: Fixture): string[] {
  return readdirSync(checkpointSessionDirOf(f.state, f.entry.sessionId)).filter((name) => name.startsWith(".restore-"));
}

void test("a sabotaged manifest copy refuses SCHEMA_INVALID and leaves the workspace intact", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.ws, "a.txt"), "original-a");
  mkdirSync(join(f.ws, "sub"));
  writeFileSync(join(f.ws, "sub", "b.txt"), "original-b");
  await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  const before = treeSnapshot(f.ws);

  // Sabotage: corrupt the manifest copy in the isolated state root.
  writeFileSync(join(checkpointDirOf(f.state, f.entry.sessionId, "c1"), "manifest.json"), "{corrupt");

  await rejectsSchemaInvalid(restoreWorkspace({ ...scope(f), checkpointId: "c1" }));
  assert.deepEqual(treeSnapshot(f.ws), before, "a refused restore must leave the workspace byte-identical");
  assert.deepEqual(workDirsOf(f), [], "a refused restore must leave no work directory behind");
});

void test("a sabotaged tree-file copy refuses SCHEMA_INVALID and leaves the workspace intact", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.ws, "a.txt"), "original-a");
  await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  const before = treeSnapshot(f.ws);

  // Sabotage: flip bytes in the staged tree copy; the staged scan then
  // differs from the manifest and the restore refuses before any move.
  const treeFile = join(checkpointDirOf(f.state, f.entry.sessionId, "c1"), "tree", "a.txt");
  assert.ok(existsSync(treeFile), "the checkpoint tree copy must hold the file");
  writeFileSync(treeFile, "tampered-by-sabotage");

  await rejectsSchemaInvalid(restoreWorkspace({ ...scope(f), checkpointId: "c1" }));
  assert.deepEqual(treeSnapshot(f.ws), before, "a refused restore must leave the workspace byte-identical");
  assert.deepEqual(workDirsOf(f), [], "a refused restore must leave no work directory behind");
});
