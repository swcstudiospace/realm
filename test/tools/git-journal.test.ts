import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../../src/contract/validate.js";
import { bindRoot } from "../../src/fs/root.js";
import { executeGitCall, type GitToolDeps } from "../../src/tools/git.js";

const before = "a".repeat(40);
const after = "b".repeat(40);
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });

void test("a push journals the remote, ref and commits, and a rejected one that moved nothing is voided", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-git-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const journalled: unknown[] = [];
  let pushExit = 1;
  let voided = 0;
  const deps: GitToolDeps = {
    boundRoot: bindRoot(root),
    policy: { gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["o/r"] } } as unknown as Policy,
    controller: { snapshot: () => ({ state: "active" }), mutationGate: () => ({ outcome: "proceed" }) } as unknown as GitToolDeps["controller"],
    runGit: (argv) => {
      const results: Record<string, ReturnType<typeof ok>> = {
        "symbolic-ref": ok("main\n"),
        remote: ok("https://github.com/o/r.git\n"),
        "rev-parse": ok(`${after}\n`),
        "ls-remote": ok(`${before}\trefs/heads/main\n`),
        push: { exitCode: pushExit, stdout: "", stderr: "" },
      };
      return Promise.resolve(results[argv[0] ?? ""] ?? ok(""));
    },
    journalPush: (push) => {
      journalled.push(push);
      return Promise.resolve({
        unchanged: () => {
          voided += 1;
          return Promise.resolve();
        },
      });
    },
    audited: (_path, execute) => execute(),
  };
  await executeGitCall(deps, { op: "push" });
  assert.deepEqual(journalled, [{ remote: "github.com/o/r", ref: "refs/heads/main", before, after }]);
  assert.equal(voided, 1);

  pushExit = 0;
  await executeGitCall(deps, { op: "push" });
  assert.equal(voided, 1);
});

function pushDeps(t: TestContext, runGit: GitToolDeps["runGit"], journalPush: GitToolDeps["journalPush"]): GitToolDeps {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-git-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return {
    boundRoot: bindRoot(root),
    policy: { gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["o/r"] } } as unknown as Policy,
    controller: { snapshot: () => ({ state: "active" }), mutationGate: () => ({ outcome: "proceed" }) } as unknown as GitToolDeps["controller"],
    ...(runGit === undefined ? {} : { runGit }),
    ...(journalPush === undefined ? {} : { journalPush }),
    audited: (_path, execute) => execute(),
  };
}

const answers: Record<string, string> = { "symbolic-ref": "main\n", remote: "https://github.com/o/r.git\n", "rev-parse": `${after}\n`, "ls-remote": `${before}\trefs/heads/main\n` };

void test("a remote whose ref cannot be read is neither journalled nor pushed to", async (t) => {
  const ran: string[] = [];
  let journalled = 0;
  const deps = pushDeps(
    t,
    (argv) => {
      const op = argv[0] ?? "";
      ran.push(op);
      return Promise.resolve(op === "ls-remote" ? { exitCode: 128, stdout: "", stderr: "unreachable" } : ok(answers[op] ?? ""));
    },
    () => {
      journalled += 1;
      return Promise.resolve({ unchanged: () => Promise.resolve() });
    },
  );
  const value = await executeGitCall(deps, { op: "push" });
  assert.equal(value.exitCode, 128);
  assert.equal(journalled, 0);
  assert.equal(ran.includes("push"), false);
});

void test("a failed push keeps its journal entry when the remote moved or cannot be read again", async (t) => {
  for (const second of ["moved", "unreadable"]) {
    let reads = 0;
    let voided = 0;
    const deps = pushDeps(
      t,
      (argv) => {
        const op = argv[0] ?? "";
        if (op === "push") {
          return Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
        }
        if (op === "ls-remote") {
          reads += 1;
          if (reads > 1) {
            return second === "moved" ? Promise.resolve(ok(`${after}\trefs/heads/main\n`)) : Promise.reject(new Error("spawn failed"));
          }
        }
        return Promise.resolve(ok(answers[op] ?? ""));
      },
      () =>
        Promise.resolve({
          unchanged: () => {
            voided += 1;
            return Promise.resolve();
          },
        }),
    );
    assert.equal((await executeGitCall(deps, { op: "push" })).exitCode, 1);
    // Only a remote read that still shows `before` voids the entry.
    assert.equal(voided, 0, second);
  }
});

void test("a void that substrate cannot record does not fail the push result, and an unjournalled push just runs", async (t) => {
  const runGit: GitToolDeps["runGit"] = (argv) => Promise.resolve(argv[0] === "push" ? { exitCode: 1, stdout: "", stderr: "rejected" } : ok(answers[argv[0] ?? ""] ?? ""));
  const refusing = pushDeps(t, runGit, () => Promise.resolve({ unchanged: () => Promise.reject(new Error("substrate down")) }));
  assert.equal((await executeGitCall(refusing, { op: "push" })).exitCode, 1);
  assert.equal((await executeGitCall(pushDeps(t, runGit, undefined), { op: "push" })).exitCode, 1);
});
