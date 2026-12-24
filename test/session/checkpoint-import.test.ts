// Importing a checkpoint of one session into another (Realm 20, E13): a copy that matches the source manifest byte for byte,
// refused and cleaned up when the source is not what its manifest says.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { snapshotWorkspace } from "../../src/session/checkpoint.js";
import { acquireSessionLock, releaseSessionLock } from "../../src/session/checkpoint-lock.js";
import { importCheckpoint, removeImportedCheckpoint } from "../../src/session/checkpoint-import.js";
import { checkpointContentDigest } from "../../src/session/lineage.js";
import { checkpointDirOf, checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { workspaceEntryOf } from "../../src/session/workspace-registry.js";

const TO = "p00000000000b";

interface Fixture {
  readonly state: string;
  readonly from: string;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-import-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.txt"), "alpha");
  writeFileSync(join(ws, "b.bin"), Buffer.from([0, 1, 2, 255]));
  const state = join(base, "state");
  mkdirSync(state, { mode: 0o700 });
  const pinned = bindRoot(ws);
  const from = sessionIdOfWorkspace(pinned.realPath);
  await snapshotWorkspace({ entry: workspaceEntryOf(pinned, from), stateRoot: state, sandboxRunning: () => false, checkpointId: "snap" });
  return { state, from };
}

async function codeOf(work: Promise<unknown>): Promise<ErrorCode | undefined> {
  try {
    await work;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, `a typed catalogue error, got ${String(error)}`);
    return error.code;
  }
  return undefined;
}

const request = (f: Fixture, importId = "copy") => ({ stateRoot: f.state, fromSessionId: f.from, checkpointId: "snap", toSessionId: TO, importId });

void test("E13: an import is a verified copy with the source's content digest, and the source is untouched", async (t) => {
  const f = await fixture(t);
  const digest = await importCheckpoint(request(f));
  assert.equal(digest, checkpointContentDigest(f.state, f.from, "snap"), "the manifest is the same bytes, so the digest is the source's");
  assert.equal(digest, checkpointContentDigest(f.state, TO, "copy"));
  const source = checkpointDirOf(f.state, f.from, "snap");
  const copy = checkpointDirOf(f.state, TO, "copy");
  assert.equal(readFileSync(join(copy, "tree", "src", "a.txt"), "utf8"), "alpha");
  assert.deepEqual([...readFileSync(join(copy, "tree", "b.bin"))], [0, 1, 2, 255]);
  assert.equal(lstatSync(join(copy, "tree", "src", "a.txt")).nlink, 1, "a copy, never a link");
  assert.equal(lstatSync(join(copy, "manifest.json")).mode & 0o777, 0o600);
  assert.equal(lstatSync(copy).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(source, "manifest.json"), "utf8"), readFileSync(join(copy, "manifest.json"), "utf8"));
  assert.equal(existsSync(join(checkpointSessionDirOf(f.state, TO), ".lock")), false, "the session lock was released");
});

void test("E13: a source that is not a checkpoint is refused and leaves nothing in the destination", async (t) => {
  const f = await fixture(t);
  assert.equal(await codeOf(importCheckpoint({ ...request(f), checkpointId: "absent" })), "SCHEMA_INVALID");
  assert.deepEqual(existsSync(checkpointSessionDirOf(f.state, TO)) ? readdirSync(checkpointSessionDirOf(f.state, TO)) : [], []);
});

void test("E13: a source edited on disk after it was taken is refused, and the partial copy is removed", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(checkpointDirOf(f.state, f.from, "snap"), "tree", "src", "a.txt"), "tampered");
  assert.equal(await codeOf(importCheckpoint(request(f))), "SCHEMA_INVALID");
  assert.deepEqual(readdirSync(checkpointSessionDirOf(f.state, TO)), [], "no partial checkpoint and no lock remain");
});

void test("E13: an import id that is taken is refused and the checkpoint that holds it is kept", async (t) => {
  const f = await fixture(t);
  await importCheckpoint(request(f));
  const before = checkpointContentDigest(f.state, TO, "copy");
  assert.equal(await codeOf(importCheckpoint(request(f))), "SCHEMA_INVALID");
  assert.equal(checkpointContentDigest(f.state, TO, "copy"), before);
  assert.equal(readFileSync(join(checkpointDirOf(f.state, TO, "copy"), "tree", "src", "a.txt"), "utf8"), "alpha");
});

void test("E13: a destination session whose checkpoint lock is held is refused and nothing is written", async (t) => {
  const f = await fixture(t);
  mkdirSync(checkpointSessionDirOf(f.state, TO), { recursive: true, mode: 0o700 });
  const lock = acquireSessionLock(checkpointSessionDirOf(f.state, TO));
  assert.equal(await codeOf(importCheckpoint(request(f))), "LOCK_CONFLICT");
  assert.equal(existsSync(checkpointDirOf(f.state, TO, "copy")), false);
  assert.equal(releaseSessionLock(lock).ok, true);
  assert.equal(await codeOf(importCheckpoint(request(f))), undefined, "the import goes through once the lock is free");
});

void test("E13: removing an import removes its tree, and removing one that is absent is fine", async (t) => {
  const f = await fixture(t);
  await importCheckpoint(request(f));
  await removeImportedCheckpoint(f.state, TO, "copy");
  assert.equal(existsSync(checkpointDirOf(f.state, TO, "copy")), false);
  await removeImportedCheckpoint(f.state, TO, "copy");
  assert.equal(await codeOf(removeImportedCheckpoint(f.state, TO, "../escape")), "SCHEMA_INVALID", "an id outside the safe set never names a directory");
});
