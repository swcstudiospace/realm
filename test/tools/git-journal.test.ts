import { test } from "node:test";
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
