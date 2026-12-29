// Tool routing to granted directories (Realm for AI Surfaces): a call addressed
// grants/<id-head>/… runs against that grant's pinned root, live — the dispatcher reads
// the grant set on every call, so a revoke stops the prefix resolving on the next call.
// A write to a read-only grant is refused POLICY_DENIED before any admission line; an
// escape out of the grant root is PATH_ESCAPE; primary-root calls are untouched, and
// their audit lines carry no root fact while granted calls carry the grant id.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DirectoryGrant } from "../../src/contract/validate.js";
import type { ReadResult } from "../../src/fs/read.js";
import { readPreImage } from "../../src/rollback/store.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { PinnedRoot } from "../../src/fs/root.js";
import { dataplaneNameOf, runtimeUnder } from "../../src/tools/grant-route.js";
import { makeHarness, SESSION, type Harness } from "../support/fake-tools.js";

const RO_ID = "dg-111111111111";
const RW_ID = "dg-222222222222";
const RO_PREFIX = `grants/${RO_ID.slice(0, 8)}`;
const RW_PREFIX = `grants/${RW_ID.slice(0, 8)}`;

function grant(id: string, path: string, scope: DirectoryGrant["scope"]): DirectoryGrant {
  const pinned = statSync(path);
  return {
    id,
    sessionId: SESSION,
    path,
    dev: pinned.dev,
    ino: pinned.ino,
    scope,
    lifetime: { kind: "session", expiresAt: Date.now() + 3_600_000 },
    grantorUid: 1000,
    reason: "cross-repo work",
    createdAt: 1,
    state: "active",
  };
}

function refusedCode(outcome: ToolOutcome): string {
  assert.equal(outcome.outcome, "refused", JSON.stringify(outcome));
  return (outcome as unknown as { code: string }).code;
}

function setup(
  t: TestContext,
  gitRunner?: (argv: readonly string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  admitPath?: (relPath: string, root?: PinnedRoot) => void,
): {
  readonly h: Harness;
  readonly roDir: string;
  readonly rwDir: string;
  readonly live: DirectoryGrant[];
} {
  const live: DirectoryGrant[] = [];
  const h = makeHarness(t, {
    grantsForSession: () => live,
    ...(gitRunner === undefined ? {} : { gitRunner }),
    ...(admitPath === undefined ? {} : { admitPath }),
  });
  const roDir = join(dirname(h.ws), "other-ro");
  const rwDir = join(dirname(h.ws), "other-rw");
  mkdirSync(roDir);
  mkdirSync(rwDir);
  writeFileSync(join(roDir, "shared.txt"), "from the read-only grant");
  writeFileSync(join(rwDir, "shared.txt"), "from the read-write grant");
  // Each record carries the real pin of its directory, as the grant service records it;
  // the dispatcher re-pins at call time and excludes a record whose pin has drifted.
  live.push(grant(RO_ID, roDir, "read-only"), grant(RW_ID, rwDir, "read-write"));
  return { h, roDir, rwDir, live };
}

void test("a read addressed by the grant prefix runs against the grant root and its audit lines name the grant", async (t) => {
  const { h } = setup(t);
  const outcome = await h.dispatcher.call({ read: { path: `${RO_PREFIX}/shared.txt`, maxBytes: 4096 } });
  assert.equal(outcome.outcome, "done", JSON.stringify(outcome));
  const value = (outcome as unknown as { value: ReadResult }).value;
  if (value.status !== "found") {
    assert.fail("expected the granted file to be read");
  }
  assert.equal(Buffer.from(value.content).toString("utf8"), "from the read-only grant");
  const grantedLines = h.auditLines().filter((line) => line.tool === "read");
  assert.ok(grantedLines.length >= 2);
  assert.ok(grantedLines.every((line) => line.root === RO_ID), "every line of the granted call carries the grant id as its root fact");
  const primary = await h.dispatcher.call({ read: { path: "doc.txt", maxBytes: 4096 } });
  assert.equal(primary.outcome, "done");
  const primaryLines = h.auditLines().filter((line) => line.tool === "read").slice(grantedLines.length);
  assert.ok(primaryLines.length >= 2 && primaryLines.every((line) => line.root === undefined), "primary-root calls carry no root fact, exactly as before grants");
});

void test("a write to a read-write grant lands in the grant directory; the workspace is untouched", async (t) => {
  const { h, rwDir } = setup(t);
  const outcome = await h.dispatcher.call({ write: { path: `${RW_PREFIX}/new.txt`, content: "written through the grant" } });
  assert.equal(outcome.outcome, "done", JSON.stringify(outcome));
  assert.equal(readFileSync(join(rwDir, "new.txt"), "utf8"), "written through the grant");
  assert.equal(existsSync(join(h.ws, "new.txt")), false);
  assert.equal(existsSync(join(h.ws, "grants")), false, "no grants directory is ever created inside the workspace");
});

void test("a write to a read-only grant is refused POLICY_DENIED before any admission line, and writes nothing", async (t) => {
  const { h, roDir } = setup(t);
  const before = h.auditLines().length;
  const outcome = await h.dispatcher.call({ write: { path: `${RO_PREFIX}/new.txt`, content: "must not land" } });
  assert.equal(refusedCode(outcome), "POLICY_DENIED");
  assert.equal(existsSync(join(roDir, "new.txt")), false);
  const after = h.auditLines().slice(before);
  assert.equal(
    after.some((line) => line.tool === "write" && line.phase === "admission"),
    false,
    "the refusal precedes the admission line: no write admission exists for the refused call",
  );
  const edit = await h.dispatcher.call({ edit: { path: `${RO_PREFIX}/shared.txt`, find: "from", replace: "changed" } });
  assert.equal(refusedCode(edit), "POLICY_DENIED");
  assert.equal(readFileSync(join(roDir, "shared.txt"), "utf8"), "from the read-only grant");
});

void test("an escape out of the grant root never reaches the granted tree: a symlink escape is PATH_ESCAPE at canonicalize, a dot-dot path is refused at the schema stage", async (t) => {
  const { h, roDir } = setup(t);
  symlinkSync(join(h.ws, "doc.txt"), join(roDir, "escape.txt"));
  const escape = await h.dispatcher.call({ read: { path: `${RO_PREFIX}/escape.txt`, maxBytes: 4096 } });
  assert.equal(refusedCode(escape), "PATH_ESCAPE", "a symlink out of the grant root resolves outside it and canonicalize refuses");
  const dotdot = await h.dispatcher.call({ read: { path: `${RO_PREFIX}/../shared.txt`, maxBytes: 4096 } });
  assert.equal(dotdot.outcome, "refused", "a dot-dot path never reaches routing at all");
  const unknown = await h.dispatcher.call({ read: { path: "grants/dg-99999/nope.txt", maxBytes: 4096 } });
  assert.equal(unknown.outcome, "done");
  assert.equal(
    (unknown as unknown as { value: ReadResult }).value.status,
    "absent",
    "an unknown grant prefix resolves inside the workspace and finds nothing there",
  );
});

void test("a revoked grant's prefix stops resolving on the very next call", async (t) => {
  const { h, live, roDir, rwDir } = setup(t);
  const first = await h.dispatcher.call({ read: { path: `${RO_PREFIX}/shared.txt`, maxBytes: 4096 } });
  assert.equal(first.outcome, "done");
  live.splice(0, live.length, grant(RW_ID, rwDir, "read-write"));
  const after = await h.dispatcher.call({ read: { path: `${RO_PREFIX}/shared.txt`, maxBytes: 4096 } });
  assert.equal(after.outcome, "done");
  const value = (after as unknown as { value: ReadResult }).value;
  assert.equal(value.status, "absent", "the prefix is now an ordinary workspace path: the granted file is unreachable from the moment of the revoke");
  const write = await h.dispatcher.call({ write: { path: `${RO_PREFIX}/new.txt`, content: "must not land in the grant" } });
  assert.equal(write.outcome, "refused", "as a workspace path the prefix names directories that do not exist, and a write may not invent them");
  assert.equal(existsSync(join(roDir, "new.txt")), false, "nothing lands in the formerly granted directory");
});

void test("git routes by the prefix, and a mutating git call against a read-only grant is refused before the handler", async (t) => {
  const cwds: string[] = [];
  const { h, rwDir } = setup(t, (_argv, cwd) => {
    cwds.push(cwd);
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  });
  const status = await h.dispatcher.call({ git: { op: "diff", path: `${RW_PREFIX}/shared.txt` } });
  assert.equal(status.outcome, "done", JSON.stringify(status));
  assert.ok(cwds.length >= 1 && cwds.every((cwd) => cwd === rwDir), "every git process of the routed call ran in the granted repository");
  const runsBefore = cwds.length;
  const add = await h.dispatcher.call({ git: { op: "add", paths: [`${RO_PREFIX}/shared.txt`] } });
  assert.equal(refusedCode(add), "POLICY_DENIED");
  assert.equal(cwds.length, runsBefore, "no git process ran for the refused call");
});

void test("a phase path scope limits writes under a grant, and git pathspecs reach the granted repository without the prefix", async (t) => {
  const argvs: string[][] = [];
  const { h, rwDir } = setup(
    t,
    (argv) => {
      argvs.push([...argv]);
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
    (relPath) => {
      if (relPath === "locked.txt") {
        throw makeRealmError("POLICY_DENIED");
      }
    },
  );
  const write = await h.dispatcher.call({ write: { path: `${RW_PREFIX}/locked.txt`, content: "x" } });
  assert.equal(refusedCode(write), "POLICY_DENIED");
  assert.equal(existsSync(join(rwDir, "locked.txt")), false);
  writeFileSync(join(rwDir, "second.txt"), "second");
  const add = await h.dispatcher.call({ git: { op: "add", paths: [`${RW_PREFIX}/shared.txt`, `${RW_PREFIX}/second.txt`] } });
  assert.equal(add.outcome, "done", JSON.stringify(add));
  assert.ok(argvs.some((argv) => argv.includes("shared.txt") && argv.includes("second.txt")));
  assert.ok(argvs.every((argv) => argv.every((arg) => !arg.startsWith("grants/"))));
});

void test("an outer read-write prefix cannot write into a nested read-only grant, by path, symlink or git", async (t) => {
  const { h, live, rwDir } = setup(t, () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }));
  const inner = join(rwDir, "locked");
  mkdirSync(inner);
  writeFileSync(join(inner, "kept.txt"), "kept");
  symlinkSync(inner, join(rwDir, "alias"));
  live.push(grant("dg-333333333333", inner, "read-only"));
  for (const path of ["locked/kept.txt", "alias/kept.txt"]) {
    const write = await h.dispatcher.call({ write: { path: `${RW_PREFIX}/${path}`, content: "changed" } });
    assert.equal(refusedCode(write), "POLICY_DENIED", path);
  }
  assert.equal(readFileSync(join(inner, "kept.txt"), "utf8"), "kept");
  const add = await h.dispatcher.call({ git: { op: "add", paths: [`${RW_PREFIX}/shared.txt`] } });
  assert.equal(refusedCode(add), "POLICY_DENIED");
  const beside = await h.dispatcher.call({ write: { path: `${RW_PREFIX}/beside.txt`, content: "ok" } });
  assert.equal(beside.outcome, "done", JSON.stringify(beside));
});

void test("the phase path scope judges a grant-routed file or git path under the grant root", async (t) => {
  const seen: (readonly [string, string | undefined])[] = [];
  const { h, rwDir } = setup(
    t,
    () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
    (relPath, root) => {
      seen.push([relPath, root?.realPath]);
    },
  );
  await h.dispatcher.call({ read: { path: `${RW_PREFIX}/shared.txt`, maxBytes: 4096 } });
  await h.dispatcher.call({ git: { op: "add", paths: [`${RW_PREFIX}/shared.txt`] } });
  assert.ok(seen.length >= 2 && seen.every(([relPath, root]) => relPath === "shared.txt" && root === rwDir), JSON.stringify(seen));
});

void test("git takes no call on a read-only grant, nor on a grant whose repository lies outside it", async (t) => {
  const cwds: string[] = [];
  const { h, rwDir } = setup(t, (_argv, cwd) => {
    cwds.push(cwd);
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  });
  const readOnly = await h.dispatcher.call({ git: { op: "diff", path: `${RO_PREFIX}/shared.txt` } });
  assert.equal(refusedCode(readOnly), "POLICY_DENIED", "even a read refreshes the index");
  writeFileSync(join(rwDir, ".git"), "gitdir: /srv/main/.git/worktrees/other\n");
  const worktree = await h.dispatcher.call({ git: { op: "diff", path: `${RW_PREFIX}/shared.txt` } });
  assert.equal(refusedCode(worktree), "POLICY_DENIED");
  assert.deepEqual(cwds, []);
});

void test("extra slashes after the grant prefix stay inside the grant", async (t) => {
  const { h } = setup(t);
  const outcome = await h.dispatcher.call({ read: { path: `${RO_PREFIX}//shared.txt`, maxBytes: 4096 } });
  assert.equal(outcome.outcome, "done", JSON.stringify(outcome));
  const value = (outcome as unknown as { value: ReadResult }).value;
  assert.equal(value.status === "found" && Buffer.from(value.content).toString("utf8"), "from the read-only grant");
});

void test("a write through a grant captures no pre-image, so rollback cannot take a workspace path for the granted file", async (t) => {
  const { h, rwDir } = setup(t);
  const granted = await h.dispatcher.call({ write: { path: `${RW_PREFIX}/shared.txt`, content: "changed through the grant" } });
  assert.equal(granted.outcome, "done", JSON.stringify(granted));
  const own = await h.dispatcher.call({ write: { path: "own.txt", content: "in the workspace" } });
  assert.equal(own.outcome, "done", JSON.stringify(own));
  const captured = h
    .auditLines()
    .filter((line) => line.tool === "write" && line.phase === "admission")
    .map((line) => readPreImage(h.stateDir, SESSION, String(line.correlationId))?.path);
  assert.deepEqual(captured, [undefined, "own.txt"]);
  assert.equal(readFileSync(join(rwDir, "shared.txt"), "utf8"), "changed through the grant");
});

void test("the data plane knows a granted file by its grants/<id> name, never as the workspace file of the same path", async () => {
  assert.equal(dataplaneNameOf(undefined, "src/a.ts"), "src/a.ts");
  assert.equal(dataplaneNameOf(RW_ID, "src/a.ts"), `${RW_PREFIX}/src/a.ts`);
  const listed: string[] = [];
  const runtime = runtimeUnder(
    { mutate: (run) => run(async (changes) => { listed.push(...(await changes())); }) },
    RW_ID,
  );
  await runtime.mutate((rewrite) => rewrite(() => Promise.resolve(["src/a.ts", "b.txt"])));
  assert.deepEqual(listed, [`${RW_PREFIX}/src/a.ts`, `${RW_PREFIX}/b.txt`]);
});
