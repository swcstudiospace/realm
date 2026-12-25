// Clean-room staging tests (Realm 20, E14): the copy of a checkpoint or a git ref, verified, contained, removable, and never
// written into the bound workspace.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { checkpointDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { scanTree } from "../../src/session/checkpoint.js";
import { CLEAN_ROOM_STAGE_DIR } from "../../src/session/workspace-scan-rules.js";
import {
  isCleanRoomSource,
  removeStagedTree,
  sweepCleanRoomStages,
  stageCleanRoom,
  type GitArchiveRunner,
  type StageDeps,
} from "../../src/session/clean-room-stage.js";
import { runHostGitArchive, runHostGitResolve } from "../../src/daemon/git-broker-host.js";
import { dir, file, symlinkEntry, tar } from "../support/tar-fixture.js";
import { treeDigest } from "../support/tree-digest.js";

const SESSION = "p0123456789ab";
const COMMIT = "c".repeat(40);

interface Layout {
  readonly root: string;
  readonly stateDir: string;
  readonly workspace: string;
  readonly deps: (archive?: GitArchiveRunner, overrides?: Partial<StageDeps>) => StageDeps;
}

function makeTreeWritable(path: string): void {
  if (!lstatSync(path).isDirectory()) {
    return;
  }
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) {
    makeTreeWritable(join(path, name));
  }
}

function layout(t: TestContext): Layout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-stage-")));
  t.after(() => {
    // A fixture may leave a read-only directory in a checkpoint tree; a non-root user cannot remove its contents until it is writable.
    makeTreeWritable(root);
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "projects");
  const workspace = join(workspaceRoot, "app");
  mkdirSync(stateDir);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "live.txt"), "live workspace content\n");
  return {
    root,
    stateDir,
    workspace,
    deps: (archive, overrides) => ({
      stateDir,
      workspaceRoot,
      workspace: bindRoot(workspace),
      workspaceSessionId: SESSION,
      archive: archive ?? (() => Promise.reject(new Error("no archive expected"))),
      resolve: () => Promise.resolve(COMMIT),
      liveWorkspaces: () => [],
      ...overrides,
    }),
  };
}

// A committed checkpoint made of a tree and its manifest, as src/session/checkpoint.ts writes one.
async function checkpoint(stateDir: string, id: string, build: (tree: string) => void): Promise<string> {
  const cpDir = checkpointDirOf(stateDir, SESSION, id);
  const tree = join(cpDir, "tree");
  mkdirSync(tree, { recursive: true });
  build(tree);
  const scan = await scanTree(tree);
  writeFileSync(join(cpDir, "manifest.json"), `${JSON.stringify({ schema: 1, entries: scan.entries })}\n`);
  return tree;
}

function stageRoot(l: Layout): string {
  return join(l.root, "projects", CLEAN_ROOM_STAGE_DIR);
}

function refusedWith(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("E14: a checkpoint is copied, verified against its manifest, mounted from a private directory and removed afterwards; the workspace is byte-identical", async (t) => {
  const l = layout(t);
  await checkpoint(l.stateDir, "cp1", (tree) => {
    mkdirSync(join(tree, "src"));
    writeFileSync(join(tree, "src", "main.ts"), "export const x = 1;\n");
    writeFileSync(join(tree, "README.md"), "# readme\n");
    symlinkSync("README.md", join(tree, "link"));
    mkdirSync(join(tree, "locked"));
    writeFileSync(join(tree, "locked", "f"), "f");
    chmodSync(join(tree, "locked"), 0o555);
  });
  const before = treeDigest(l.workspace);
  const staged = await stageCleanRoom(l.deps(), "c00000000001", { kind: "checkpoint", id: "cp1" });
  assert.equal(staged.dir, join(stageRoot(l), "c00000000001"));
  assert.equal(statSync(staged.dir).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(staged.dir, "src", "main.ts"), "utf8"), "export const x = 1;\n");
  assert.match(staged.digest, /^[0-9a-f]{64}$/);
  assert.equal(treeDigest(l.workspace), before, "the live workspace was not touched");
  assert.equal(existsSync(join(l.workspace, CLEAN_ROOM_STAGE_DIR)), false);
  await removeStagedTree(staged.dir);
  assert.equal(existsSync(staged.dir), false, "a read-only directory in the copy does not stop its removal");
  assert.equal(treeDigest(l.workspace), before);
});

void test("E14: a checkpoint edited on disk after it was taken is refused and leaves no partial copy", async (t) => {
  const l = layout(t);
  const tree = await checkpoint(l.stateDir, "cp2", (dirPath) => {
    writeFileSync(join(dirPath, "a.txt"), "original");
  });
  writeFileSync(join(tree, "a.txt"), "tampered");
  await assert.rejects(stageCleanRoom(l.deps(), "c00000000002", { kind: "checkpoint", id: "cp2" }), refusedWith("SCHEMA_INVALID"));
  assert.equal(existsSync(join(stageRoot(l), "c00000000002")), false);
});

void test("E14: an absent checkpoint and a checkpoint id that is not a safe name are refused and leave nothing", async (t) => {
  const l = layout(t);
  await assert.rejects(stageCleanRoom(l.deps(), "c00000000003", { kind: "checkpoint", id: "nope" }), refusedWith("SCHEMA_INVALID"));
  assert.equal(existsSync(join(stageRoot(l), "c00000000003")), false);
  assert.equal(isCleanRoomSource({ kind: "checkpoint", id: "../escape" }), false);
});

void test("E14: a workspace that contains the staging directory is refused before anything is written", async (t) => {
  const l = layout(t);
  const rootedDeps: StageDeps = { ...l.deps(), workspaceRoot: l.workspace };
  await assert.rejects(stageCleanRoom(rootedDeps, "c00000000004", { kind: "ref", ref: "HEAD" }), refusedWith("POLICY_DENIED"));
  assert.equal(existsSync(join(l.workspace, CLEAN_ROOM_STAGE_DIR)), false, "nothing was created inside the workspace");
});

void test("FF-K-7: staging is refused while any live session's workspace contains the staging area, and allowed when none does", async (t) => {
  const l = layout(t);
  await checkpoint(l.stateDir, "cp7", (tree) => {
    writeFileSync(join(tree, "a"), "a");
  });
  // A different bound session whose workspace is the workspace root would mount `<root>/.realm-clean-rooms`.
  const rootSession = bindRoot(join(l.root, "projects"));
  const guarded = l.deps(undefined, { liveWorkspaces: () => [bindRoot(l.workspace), rootSession] });
  await assert.rejects(stageCleanRoom(guarded, "c0000000000f", { kind: "checkpoint", id: "cp7" }), refusedWith("POLICY_DENIED"));
  assert.equal(existsSync(stageRoot(l)), false, "nothing was created for a refused stage");
  const unrelated = l.deps(undefined, { liveWorkspaces: () => [bindRoot(l.workspace)] });
  const staged = await stageCleanRoom(unrelated, "c0000000000f", { kind: "checkpoint", id: "cp7" });
  assert.equal(readFileSync(join(staged.dir, "a"), "utf8"), "a");
});

void test("E14: a room id that already has a copy is refused rather than reused", async (t) => {
  const l = layout(t);
  await checkpoint(l.stateDir, "cp3", (tree) => {
    writeFileSync(join(tree, "a"), "a");
  });
  const first = await stageCleanRoom(l.deps(), "c00000000005", { kind: "checkpoint", id: "cp3" });
  await assert.rejects(stageCleanRoom(l.deps(), "c00000000005", { kind: "checkpoint", id: "cp3" }), refusedWith("SANDBOX_NAME_IN_USE"));
  assert.equal(readFileSync(join(first.dir, "a"), "utf8"), "a", "the first copy is untouched");
});

void test("E14: a git ref is staged from its archive: the archive runner gets the ref and the workspace, the copy matches, and a hostile archive leaves no copy", async (t) => {
  const l = layout(t);
  const calls: Array<{ readonly revision: string; readonly dir: string }> = [];
  const resolved: string[] = [];
  const archive = tar(dir("lib"), file("lib/a.js", "a\n"), symlinkEntry("lib/link", "a.js"));
  const staged = await stageCleanRoom(
    l.deps(
      (revision, workspaceDir) => {
        calls.push({ revision, dir: workspaceDir });
        return Promise.resolve(archive);
      },
      {
        resolve: (ref) => {
          resolved.push(ref);
          return Promise.resolve(COMMIT);
        },
      },
    ),
    "c00000000006",
    { kind: "ref", ref: "release/1.0" },
  );
  assert.deepEqual(resolved, ["release/1.0"]);
  assert.deepEqual(calls, [{ revision: COMMIT, dir: l.workspace }], "the archive is of the resolved commit, not of the mutable ref");
  assert.equal(staged.commit, COMMIT);
  assert.equal(readFileSync(join(staged.dir, "lib", "a.js"), "utf8"), "a\n");
  assert.equal(staged.digest, createHash("sha256").update(archive).digest("hex"));

  await assert.rejects(
    stageCleanRoom(l.deps(() => Promise.resolve(tar(file("ok", "1"), file("../escape", "2")))), "c00000000007", { kind: "ref", ref: "main" }),
    refusedWith("PATH_ESCAPE"),
  );
  assert.equal(existsSync(join(stageRoot(l), "c00000000007")), false, "the partial copy of a refused archive is removed");
  assert.equal(existsSync(join(stageRoot(l), "escape")), false);

  await assert.rejects(
    stageCleanRoom(l.deps(() => Promise.reject(new RealmError("SCHEMA_INVALID"))), "c00000000008", { kind: "ref", ref: "missing" }),
    refusedWith("SCHEMA_INVALID"),
  );
  assert.equal(existsSync(join(stageRoot(l), "c00000000008")), false);

  // A resolver that answers anything but a commit id stages nothing.
  await assert.rejects(
    stageCleanRoom(l.deps(() => Promise.resolve(archive), { resolve: () => Promise.resolve("main") }), "c0000000000e", { kind: "ref", ref: "main" }),
    refusedWith("SCHEMA_INVALID"),
  );
  assert.equal(existsSync(join(stageRoot(l), "c0000000000e")), false);
});

void test("E14: a source is a checkpoint id or a ref of a safe shape, and nothing else", () => {
  const good: readonly unknown[] = [
    { kind: "checkpoint", id: "cp-1" },
    { kind: "ref", ref: "main" },
    { kind: "ref", ref: "release/1.2.3" },
    { kind: "ref", ref: "HEAD~2" },
    { kind: "ref", ref: "a1b2c3d4" },
  ];
  const bad: readonly unknown[] = [
    { kind: "ref", ref: "--output=/etc/x" },
    { kind: "ref", ref: "-main" },
    { kind: "ref", ref: "a..b" },
    { kind: "ref", ref: "a:b" },
    { kind: "ref", ref: "a b" },
    { kind: "ref", ref: "" },
    { kind: "ref", ref: "x".repeat(201) },
    { kind: "ref", ref: "main", id: "x" },
    { kind: "checkpoint", id: "" },
    { kind: "other", id: "x" },
    null,
    "main",
  ];
  for (const value of good) {
    assert.equal(isCleanRoomSource(value), true, JSON.stringify(value));
  }
  for (const value of bad) {
    assert.equal(isCleanRoomSource(value), false, JSON.stringify(value));
  }
});

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

void test("E14: the host git archive of a real repository stages the committed tree, not the uncommitted edits, and leaves the repository byte-identical", { skip: gitAvailable() ? false : "git is not installed" }, async (t) => {
  const l = layout(t);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: l.workspace, stdio: "ignore" });
  };
  git("init", "-q");
  writeFileSync(join(l.workspace, "tracked.txt"), "committed\n");
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "first");
  writeFileSync(join(l.workspace, "tracked.txt"), "edited but not committed\n");
  writeFileSync(join(l.workspace, "untracked.txt"), "never committed\n");
  const before = treeDigest(l.workspace);
  const staged = await stageCleanRoom(
    l.deps((revision, workspaceDir) => runHostGitArchive(revision, workspaceDir, { PATH: process.env["PATH"] }, l.stateDir), {
      resolve: (ref, workspaceDir) => runHostGitResolve(ref, workspaceDir, { PATH: process.env["PATH"] }, l.stateDir),
    }),
    "c00000000009",
    { kind: "ref", ref: "HEAD" },
  );
  assert.equal(staged.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: l.workspace, encoding: "utf8" }).trim(), "the receipt names the commit HEAD resolved to");
  assert.equal(readFileSync(join(staged.dir, "tracked.txt"), "utf8"), "committed\n");
  assert.deepEqual(readdirSync(staged.dir), ["tracked.txt"]);
  assert.equal(treeDigest(l.workspace), before, "git archive wrote nothing into the repository or its worktree");
  await assert.rejects(runHostGitArchive("no-such-ref", l.workspace, { PATH: process.env["PATH"] }, l.stateDir), refusedWith("SCHEMA_INVALID"));
  await assert.rejects(runHostGitResolve("no-such-ref", l.workspace, { PATH: process.env["PATH"] }, l.stateDir), refusedWith("SCHEMA_INVALID"));
});

void test("FF-K-6: the sweep removes every staged copy except those a surviving session owns, and an absent staging area is nothing to sweep", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-stage-sweep-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await sweepCleanRoomStages(root, new Set()), { removed: 0, failed: 0 });
  const staging = join(root, CLEAN_ROOM_STAGE_DIR);
  mkdirSync(join(staging, "c0000000000a", "src"), { recursive: true });
  mkdirSync(join(staging, "c0000000000b"), { recursive: true });
  writeFileSync(join(staging, "c0000000000a", "src", "x.ts"), "x\n");
  const kept = new Set([sessionIdOfWorkspace(join(staging, "c0000000000b"))]);
  assert.deepEqual(await sweepCleanRoomStages(root, kept), { removed: 1, failed: 0 });
  assert.equal(existsSync(join(staging, "c0000000000a")), false);
  assert.equal(existsSync(join(staging, "c0000000000b")), true, "an adopted session's copy stays with it");
});
