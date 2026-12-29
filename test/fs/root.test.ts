import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot, bindWorkspaceUnderPolicy, spellThroughAnchor, verifyPinnedAt } from "../../src/fs/root.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";

// Real directories under a temporary base. Nothing is mocked: the directories and the
// symbolic link are created on disk, and the base is removed when the test ends.
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-root-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  const sibling = join(base, "ws2");
  const outside = join(base, "outside");
  mkdirSync(ws);
  mkdirSync(join(ws, "inner"));
  mkdirSync(sibling);
  mkdirSync(outside);
  return { base, ws, sibling, outside, inner: join(ws, "inner") };
}

function assertDenied(action: () => unknown): void {
   assert.throws(
     action,
     (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
   );
 }

 // The outside-policy-roots refusal carries its catalogue cause: the canonical
 // request escapes the allowed roots, so PATH_ESCAPE (D-22). Bare bindRoot
 // failures (relative/missing/non-directory) keep assertDenied above.
function assertDeniedWithCause(action: () => unknown, causeCode: string): void {
   assert.throws(
     action,
     (error: unknown) =>
       error instanceof RealmError && error.code === "POLICY_DENIED" && error.causeCode === causeCode,
   );
 }

void test("bindWorkspaceUnderPolicy accepts a directory inside a policy root and returns its real path (D-22)", (t) => {
  const { ws, inner } = fixture(t);
  const bound = bindWorkspaceUnderPolicy([ws], inner);
  assert.equal(bound.realPath, inner);
});

void test("bindWorkspaceUnderPolicy refuses a relative path with POLICY_DENIED (D-22)", (t) => {
  const { ws } = fixture(t);
  assertDenied(() => bindWorkspaceUnderPolicy([ws], "ws/inner"));
});

void test("bindWorkspaceUnderPolicy refuses a path outside every policy root with POLICY_DENIED (D-22)", (t) => {
   const { ws, outside } = fixture(t);
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([ws], outside), "PATH_ESCAPE");
 });

void test("bindWorkspaceUnderPolicy refuses a sibling whose name starts with a policy root name (D-22)", (t) => {
   const { ws, sibling } = fixture(t);
   assert.ok(sibling.startsWith(ws), "the sibling name must share the root name as a prefix");
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([ws], sibling), "PATH_ESCAPE");
 });

void test("bindWorkspaceUnderPolicy refuses a symbolic link that escapes the policy root (D-22)", (t) => {
   const { ws, outside } = fixture(t);
   const escape = join(ws, "escape");
   symlinkSync(outside, escape, "dir");
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([ws], escape), "PATH_ESCAPE");
 });

void test("bindWorkspaceUnderPolicy refuses when any policy root cannot be canonicalized (D-22)", (t) => {
  const { base, ws, inner } = fixture(t);
  assertDenied(() => bindWorkspaceUnderPolicy([ws, join(base, "missing")], inner));
});
void test("bindWorkspaceUnderPolicy refuses every path when the policy has no workspace roots (D-21, D-22)", (t) => {
   const { ws, inner } = fixture(t);
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([], inner), "PATH_ESCAPE");
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([], ws), "PATH_ESCAPE");
 });

void test("verifyPinnedAt returns the pinned root when the path still names the directory pinned earlier (D-22, FS-02)", (t) => {
  const { ws } = fixture(t);
  const pinned = bindRoot(ws);
  assert.equal(verifyPinnedAt(pinned, ws), pinned);
});

void test("verifyPinnedAt accepts the pinned directory reached through a symbolic link to its real path (FS-02)", (t) => {
  const { base, ws } = fixture(t);
  const pinned = bindRoot(ws);
  const alias = join(base, "alias");
  symlinkSync(ws, alias, "dir");
  assert.equal(verifyPinnedAt(pinned, alias), pinned);
});

void test("verifyPinnedAt throws POLICY_DENIED after the directory at the path is replaced (D-22, FS-02)", (t) => {
  const { base, ws } = fixture(t);
  const pinned = bindRoot(ws);
  renameSync(ws, join(base, "ws-old"));
  mkdirSync(ws);
  assertDenied(() => verifyPinnedAt(pinned, ws));
});

void test("verifyPinnedAt throws POLICY_DENIED when the pinned directory moved and a link now sits at its path (FS-02)", (t) => {
  const { base, ws } = fixture(t);
  const pinned = bindRoot(ws);
  const moved = join(base, "ws-moved");
  renameSync(ws, moved);
  symlinkSync(moved, ws, "dir");
  assertDenied(() => verifyPinnedAt(pinned, ws));
});

void test("verifyPinnedAt throws POLICY_DENIED for a relative path and for a path that is not a directory (FS-02)", (t) => {
  const { ws } = fixture(t);
  const pinned = bindRoot(ws);
  const file = join(ws, "plain.txt");
  writeFileSync(file, "not a directory");
  assertDenied(() => verifyPinnedAt(pinned, "ws"));
  assertDenied(() => verifyPinnedAt(pinned, file));
});

void test("bindWorkspaceUnderPolicy binds a symbolic link to a project to the same realPath and device and inode as the project (MULTI-02)", (t) => {
  const { base, ws } = fixture(t);
  const project = join(ws, "project-a");
  mkdirSync(project);
  const link = join(base, "alias-a");
  symlinkSync(project, link, "dir");
  const direct = bindWorkspaceUnderPolicy([ws], project);
  const viaLink = bindWorkspaceUnderPolicy([ws], link);
  assert.equal(viaLink.realPath, direct.realPath);
  assert.equal(viaLink.dev, direct.dev);
  assert.equal(viaLink.ino, direct.ino);
  assert.equal(sessionIdOfWorkspace(viaLink.realPath), sessionIdOfWorkspace(direct.realPath));
});

void test("bindWorkspaceUnderPolicy binds a project nested in another project to its own path and session id, and the outer pin does not admit it (MULTI-02)", (t) => {
  const { ws } = fixture(t);
  const outerProject = join(ws, "project-outer");
  const nestedProject = join(outerProject, "project-nested");
  mkdirSync(outerProject);
  mkdirSync(nestedProject);
  const outerPin = bindWorkspaceUnderPolicy([ws], outerProject);
  const nestedPin = bindWorkspaceUnderPolicy([ws], nestedProject);
  assert.notEqual(nestedPin.realPath, outerPin.realPath);
  assert.notEqual(sessionIdOfWorkspace(nestedPin.realPath), sessionIdOfWorkspace(outerPin.realPath));
  assertDenied(() => verifyPinnedAt(outerPin, nestedProject));
});

void test("bindWorkspaceUnderPolicy refuses a sibling named after the root with a trailing 2 with POLICY_DENIED (MULTI-02)", (t) => {
   const { base } = fixture(t);
   const root = join(base, "proj-root");
   const sibling = join(base, "proj-root2");
   mkdirSync(root);
   mkdirSync(sibling);
   assertDeniedWithCause(() => bindWorkspaceUnderPolicy([root], sibling), "PATH_ESCAPE");
 });

void test("bindWorkspaceUnderPolicy accepts the configured root itself by equality (MULTI-02)", (t) => {
  const { ws } = fixture(t);
  assert.equal(bindWorkspaceUnderPolicy([ws], ws).realPath, ws);
});

void test("verifyPinnedAt throws POLICY_DENIED after a bound project is renamed away from its path (MULTI-02)", (t) => {
  const { base, ws } = fixture(t);
  const project = join(ws, "project-a");
  mkdirSync(project);
  const pinned = bindWorkspaceUnderPolicy([ws], project);
  renameSync(project, join(base, "project-a-renamed"));
  assertDenied(() => verifyPinnedAt(pinned, project));
});

void test("verifyPinnedAt throws POLICY_DENIED after a bound project is renamed aside and another directory takes its path (MULTI-02)", (t) => {
  const { base, ws } = fixture(t);
  const project = join(ws, "project-a");
  mkdirSync(project);
  const pinned = bindWorkspaceUnderPolicy([ws], project);
  renameSync(project, join(base, "project-a-aside"));
  mkdirSync(project);
  assertDenied(() => verifyPinnedAt(pinned, project));
});

void test("bindWorkspaceUnderPolicy refuses a relative request that names a directory inside the root with POLICY_DENIED (MULTI-02)", (t) => {
  const { ws, inner } = fixture(t);
  assertDenied(() => bindWorkspaceUnderPolicy([ws], relative(process.cwd(), inner)));
});

// A bind mount needs privileges a test does not have, so the two reads are described: `alias` is a second mount of `ws`'s
// parent, with the same device and inode behind every path under it.
function boundProbe(t: TestContext) {
  const { base, ws, outside, inner } = fixture(t);
  const alias = join(base, "alias");
  const through = (path: string): string => (path === alias || path.startsWith(`${alias}/`) ? `${base}${path.slice(alias.length)}` : path);
  const probe = {
    // Return the resolved path, as production realpathSync does: the walk then runs on the
    // canonical spelling a symlinked/bind alias resolves to, not the caller's alias.
    realpath: (path: string): string => realpathSync(through(path)),
    stat: (path: string) => statSync(through(path)),
  };
  return { base, ws, outside, inner, alias, probe };
}

void test("spellThroughAnchor spells an alias of the anchor through the anchor, so both spellings are one session", (t) => {
  const { ws, inner, alias, probe } = boundProbe(t);
  const aliasOfInner = join(alias, "ws", "inner");
  assert.equal(spellThroughAnchor(ws, aliasOfInner, probe), inner);
  assert.equal(spellThroughAnchor(ws, join(alias, "ws"), probe), ws);
  assert.equal(sessionIdOfWorkspace(spellThroughAnchor(ws, aliasOfInner, probe)), sessionIdOfWorkspace(inner));
});

void test("spellThroughAnchor leaves every other path as it was given", (t) => {
  const { base, ws, outside, inner, alias, probe } = boundProbe(t);
  assert.equal(spellThroughAnchor(ws, inner, probe), inner);
  assert.equal(spellThroughAnchor(ws, outside, probe), outside);
  assert.equal(spellThroughAnchor(ws, join(alias, "outside"), probe), join(alias, "outside"));
  assert.equal(spellThroughAnchor(ws, "ws/inner", probe), "ws/inner");
  assert.equal(spellThroughAnchor(join(base, "absent"), inner), inner);
  assert.equal(spellThroughAnchor(ws, join(base, "absent")), join(base, "absent"));
  // Without a mount, a real directory is judged by its own path.
  assert.equal(spellThroughAnchor(ws, outside), outside);
});

void test("spellThroughAnchor fails closed on a permission error after realpath succeeds, and spells an alias of '/'", (t) => {
  const { ws, alias, probe } = boundProbe(t);
  const denied = {
    realpath: probe.realpath,
    stat: (path: string) => {
      if (path === alias) {
        const error = new Error("denied") as Error & { code?: string };
        error.code = "EACCES";
        throw error;
      }
      return probe.stat(path);
    },
  };
  assertDenied(() => spellThroughAnchor(ws, alias, denied));
  // An alias of '/' itself: alias carries the root inode, so alias/ws/inner spells to /ws/inner.
  const inos = new Map<string, number>([["/", 2], [alias, 2], [join(alias, "ws"), 3], [join(alias, "ws", "inner"), 4], ["/ws", 3], ["/ws/inner", 4]]);
  const rootProbe = {
    realpath: (path: string): string => path,
    stat: (path: string) => {
      const ino = inos.get(path);
      if (ino === undefined) {
        const error = new Error("missing") as Error & { code?: string };
        error.code = "ENOENT";
        throw error;
      }
      return { dev: 1, ino };
    },
  };
  assert.equal(spellThroughAnchor("/", join(alias, "ws", "inner"), rootProbe), "/ws/inner");
});

void test("spellThroughAnchor falls back when the anchor cannot be probed, and walks past a device change to '/'", (t) => {
  const { ws, alias, probe } = boundProbe(t);
  const unreadableAnchor = {
    realpath: (path: string): string => {
      if (path === ws) {
        const error = new Error("denied") as Error & { code?: string };
        error.code = "EACCES";
        throw error;
      }
      return probe.realpath(path);
    },
    stat: probe.stat,
  };
  // Unrelated callers keep their spelling for the daemon to judge instead of POLICY_DENIED here.
  assert.equal(spellThroughAnchor(ws, join(alias, "ws", "inner"), unreadableAnchor), join(alias, "ws", "inner"));
  // '/' anchor above a submount: every level below '/' is on a different device.
  const devs = new Map<string, number>([["/", 9], ["/mnt", 2], ["/mnt/data", 3], ["/mnt/data/ws", 3], ["/mnt/data/ws/inner", 3], [alias, 9], [join(alias, "mnt"), 9], [join(alias, "mnt", "data"), 9], [join(alias, "mnt", "data", "ws"), 9], [join(alias, "mnt", "data", "ws", "inner"), 9]]);
  const inos = new Map<string, number>([["/", 2], ["/mnt", 5], ["/mnt/data", 6], ["/mnt/data/ws", 7], ["/mnt/data/ws/inner", 8], [alias, 2], [join(alias, "mnt"), 5], [join(alias, "mnt", "data"), 6], [join(alias, "mnt", "data", "ws"), 7], [join(alias, "mnt", "data", "ws", "inner"), 8]]);
  const submountProbe = {
    realpath: (path: string): string => path,
    stat: (path: string) => {
      const ino = inos.get(path);
      const dev = devs.get(path);
      if (ino === undefined || dev === undefined) {
        const error = new Error("missing") as Error & { code?: string };
        error.code = "ENOENT";
        throw error;
      }
      return { dev, ino };
    },
  };
  assert.equal(spellThroughAnchor("/", join(alias, "mnt", "data", "ws", "inner"), submountProbe), "/mnt/data/ws/inner");
});

void test("spellThroughAnchor keeps the caller's spelling when a mount under the alias makes the two differ", (t) => {
  const { ws, outside, alias, probe } = boundProbe(t);
  const aliasOfInner = join(alias, "ws", "inner");
  const mounted = {
    realpath: probe.realpath,
    stat: (path: string) => (path === aliasOfInner ? statSync(outside) : probe.stat(path)),
  };
  assert.equal(spellThroughAnchor(ws, aliasOfInner, mounted), aliasOfInner);
});
