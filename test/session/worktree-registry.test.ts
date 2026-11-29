import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import {
  listWorktreeEntryIds,
  readWorktreeEntry,
  registerWorktreeEntry,
  removeWorktreeEntry,
  verifyWorktreeEntry,
  worktreeEntryOf,
  worktreeRegistryDirOf,
  type WorktreeEntry,
} from "../../src/session/worktree-registry.js";

// Real directories under a temporary base, removed when the test ends. Nothing is mocked.
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-worktree-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const ws = join(base, "ws");
  const other = join(base, "other");
  mkdirSync(stateDir);
  mkdirSync(ws);
  mkdirSync(other);
  const registry = worktreeRegistryDirOf(stateDir);
  return { base, stateDir, ws, other, registry };
}

function assertRejectsWith(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => error instanceof RealmError && error.code === code);
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

void test("register/read/list/remove round-trips, at mode 0600 in a 0700 directory (SPE-40639)", (t) => {
  const { stateDir, ws, registry } = fixture(t);
  const root = realpathSync(ws);
  const id = sessionIdOfWorkspace(root);
  const registered = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  assert.deepEqual(registered, {
    schema: 1,
    worktreeId: id,
    graphId: "graph-1",
    runtimeId: "runtime-1",
    sessionId: id,
    worktreeRoot: root,
    sandboxName: `realm-${id}`,
    dev: bindRoot(ws).dev,
    ino: bindRoot(ws).ino,
  } satisfies WorktreeEntry);
  assert.deepEqual(readWorktreeEntry(stateDir, id), registered);
  assert.deepEqual(listWorktreeEntryIds(stateDir), [id]);
  assert.equal(modeOf(registry), 0o700);
  assert.equal(modeOf(join(registry, `${id}.json`)), 0o600);
  assert.equal(verifyWorktreeEntry(registered).realPath, root);
  removeWorktreeEntry(stateDir, id);
  assert.equal(readWorktreeEntry(stateDir, id), null);
  assert.deepEqual(listWorktreeEntryIds(stateDir), []);
});

void test("worktreeEntryOf builds exactly the entry a register stores and writes nothing (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const pinned = bindRoot(ws);
  const built = worktreeEntryOf(pinned, "graph-1", "runtime-1");
  assert.equal(existsSync(worktreeRegistryDirOf(stateDir)), false);
  assert.deepEqual(registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1"), built);
});

void test("the file holds exactly the nine fields of the contract (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const id = sessionIdOfWorkspace(realpathSync(ws));
  registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  const stored = JSON.parse(readFileSync(join(worktreeRegistryDirOf(stateDir), `${id}.json`), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(stored).sort(), [
    "dev",
    "graphId",
    "ino",
    "runtimeId",
    "sandboxName",
    "schema",
    "sessionId",
    "worktreeId",
    "worktreeRoot",
  ]);
});

void test("a relative path is SCHEMA_INVALID and writes nothing (SPE-40639)", (t) => {
  const { stateDir } = fixture(t);
  assertRejectsWith(() => registerWorktreeEntry(stateDir, "ws/sub", "graph-1", "runtime-1"), "SCHEMA_INVALID");
  assert.deepEqual(listWorktreeEntryIds(stateDir), []);
});

void test("a non-absolute path is SCHEMA_INVALID and writes nothing (SPE-40639)", (t) => {
  const { stateDir } = fixture(t);
  assertRejectsWith(() => registerWorktreeEntry(stateDir, "ws", "graph-1", "runtime-1"), "SCHEMA_INVALID");
  assert.deepEqual(listWorktreeEntryIds(stateDir), []);
});

void test("a path with traversal segments is SCHEMA_INVALID and writes nothing (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  // String concatenation, not join: join would normalize the traversal away.
  const traversal = `${ws}/../other`;
  assert.notEqual(traversal, ws);
  assertRejectsWith(() => registerWorktreeEntry(stateDir, traversal, "graph-1", "runtime-1"), "SCHEMA_INVALID");
  assertRejectsWith(() => registerWorktreeEntry(stateDir, `${ws}/`, "graph-1", "runtime-1"), "SCHEMA_INVALID");
  assert.deepEqual(listWorktreeEntryIds(stateDir), []);
});

void test("an empty graphId or runtimeId is SCHEMA_INVALID and writes nothing (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  assertRejectsWith(() => registerWorktreeEntry(stateDir, ws, "", "runtime-1"), "SCHEMA_INVALID");
  assertRejectsWith(() => registerWorktreeEntry(stateDir, ws, "graph-1", ""), "SCHEMA_INVALID");
  assert.deepEqual(listWorktreeEntryIds(stateDir), []);
});

void test("re-registering an identical entry is idempotent (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const first = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  const second = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  assert.deepEqual(second, first);
  assert.deepEqual(listWorktreeEntryIds(stateDir), [first.worktreeId]);
});

void test("re-registering the same root with a different graphId or runtimeId is SCHEMA_INVALID (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const first = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  assertRejectsWith(() => registerWorktreeEntry(stateDir, ws, "graph-2", "runtime-1"), "SCHEMA_INVALID");
  assertRejectsWith(() => registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-2"), "SCHEMA_INVALID");
  assert.deepEqual(readWorktreeEntry(stateDir, first.worktreeId), first);
});

void test("aliases of one directory coalesce to one id with the canonical root (SPE-40639)", (t) => {
  const { base, stateDir, ws } = fixture(t);
  const alias = join(base, "alias");
  symlinkSync(ws, alias);
  const viaAlias = registerWorktreeEntry(stateDir, alias, "graph-1", "runtime-1");
  const root = realpathSync(ws);
  assert.equal(viaAlias.worktreeId, sessionIdOfWorkspace(root));
  assert.equal(viaAlias.worktreeRoot, root);
  const viaCanonical = registerWorktreeEntry(stateDir, root, "graph-1", "runtime-1");
  assert.deepEqual(viaCanonical, viaAlias);
  assert.deepEqual(listWorktreeEntryIds(stateDir), [viaAlias.worktreeId]);
});

void test("an entry renamed to another worktree's file name is SCHEMA_INVALID when read under that name (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const first = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  const dir = worktreeRegistryDirOf(stateDir);
  const last = first.worktreeId.slice(-1);
  const otherId = `${first.worktreeId.slice(0, -1)}${last === "0" ? "1" : "0"}`;
  renameSync(join(dir, `${first.worktreeId}.json`), join(dir, `${otherId}.json`));
  assertRejectsWith(() => readWorktreeEntry(stateDir, otherId), "SCHEMA_INVALID");
});

void test("reading an absent entry returns null, and an absent registry directory also returns null (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  assert.equal(readWorktreeEntry(stateDir, sessionIdOfWorkspace(realpathSync(ws))), null);
});

void test("removeWorktreeEntry on an absent id is a no-op, with or without a registry directory (SPE-40639)", (t) => {
  const { stateDir, ws } = fixture(t);
  const id = sessionIdOfWorkspace(realpathSync(ws));
  removeWorktreeEntry(stateDir, id);
  registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  removeWorktreeEntry(stateDir, id);
  removeWorktreeEntry(stateDir, id);
  assert.equal(readWorktreeEntry(stateDir, id), null);
});

void test("listWorktreeEntryIds ignores non-.json files, directories and stems that fail isSessionId, and sorts the rest (SPE-40639)", (t) => {
  const { stateDir, ws, other } = fixture(t);
  const first = registerWorktreeEntry(stateDir, ws, "graph-1", "runtime-1");
  const second = registerWorktreeEntry(stateDir, other, "graph-2", "runtime-2");
  const dir = worktreeRegistryDirOf(stateDir);
  writeFileSync(join(dir, "notes.txt"), "not an entry\n");
  writeFileSync(join(dir, "not a session.json"), "{}\n");
  mkdirSync(join(dir, "subdir.json"));
  const ids = listWorktreeEntryIds(stateDir);
  assert.deepEqual(ids, [first.worktreeId, second.worktreeId].sort());
});
