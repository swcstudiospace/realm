import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { createDataplaneRuntime } from "../../src/knowledge/dataplane-runtime.js";
import type { RuntimeState } from "../../src/knowledge/dataplane-ports.js";
import { executeGitCall, type GitToolDeps } from "../../src/tools/git.js";
import { fakePorts } from "../knowledge/fake-ports.js";
import { fakeDataplane } from "../support/fake-dataplane.js";

// The git tool under a session whose data plane state was left by an applied or blocked policy epoch.
function confined(t: TestContext, state: Partial<RuntimeState>, changed: string): { deps: GitToolDeps; ran: string[] } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-git-dp-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "runtime"));
  writeFileSync(join(root, "runtime", "s1.dataplane.json"), JSON.stringify(state));
  const fake = fakeDataplane({ create: () => ({ key: "k", state: "", data: {} }), act: () => undefined });
  const { ports } = fakePorts({ ...fake.client, query: () => Promise.resolve({ ok: true, result: { writes: true, reviewPaths: [] } }) });
  const ran: string[] = [];
  const deps: GitToolDeps = {
    boundRoot: bindRoot(root),
    policy: {} as unknown as Policy,
    controller: { snapshot: () => ({ state: "active" }), mutationGate: () => ({ outcome: "proceed" }) } as unknown as GitToolDeps["controller"],
    runtime: createDataplaneRuntime({ ...ports, stateDir: root }),
    runGit: (argv) => {
      ran.push(argv[0] ?? "");
      return Promise.resolve({ exitCode: 0, stdout: argv[0] === "diff" ? `${changed}\0` : "", stderr: "" });
    },
    audited: (_path, execute) => execute(),
  };
  return { deps, ran };
}

const denied = (error: unknown): boolean => error instanceof RealmError && error.code === "POLICY_DENIED";

void test("a session that could not apply a narrowing epoch changes nothing through git, and still reads", async (t) => {
  const { deps, ran } = confined(t, { blockedEpoch: 2 }, "src/a.ts");
  await assert.rejects(executeGitCall(deps, { op: "checkout", name: "other" }), denied);
  await assert.rejects(executeGitCall(deps, { op: "branch_create", name: "other" }), denied);
  assert.deepEqual(ran, []);
  await executeGitCall(deps, { op: "status" });
  assert.deepEqual(ran, ["status"]);
});

void test("a first checkout in an empty repository diffs against the empty tree", async (t) => {
  const epoch = { epoch: 2, egress: null, commands: [], writePaths: ["src"] };
  const { deps } = confined(t, { applied: epoch }, "src/a.ts");
  const diffs: string[][] = [];
  const custom: GitToolDeps = {
    ...deps,
    runGit: (argv) => {
      if (argv[0] === "rev-parse" && argv.includes("HEAD^{commit}")) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
      if (argv[0] === "diff") diffs.push([...argv]);
      return Promise.resolve({ exitCode: 0, stdout: argv[0] === "diff" ? "src/a.ts\0" : "", stderr: "" });
    },
  };
  await executeGitCall(custom, { op: "checkout", name: "main" });
  assert.ok(diffs.some((argv) => argv.includes("4b825dc642cb6eb9a060e54bf8d69288fbee4904")));
});

void test("a restricted session can pull into an empty repository, judged against the empty tree", async (t) => {
  const epoch = { epoch: 2, egress: null, commands: [], writePaths: ["src"] };
  const { deps } = confined(t, { applied: epoch }, "src/a.ts");
  const ran: string[][] = [];
  const custom: GitToolDeps = {
    ...deps,
    policy: { gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["o/r"] } } as unknown as Policy,
    runGit: (argv) => {
      ran.push([...argv]);
      // An unborn HEAD: no commit to resolve, and no three-dot diff from it.
      if ((argv[0] === "rev-parse" && argv.includes("HEAD^{commit}")) || argv.some((arg) => arg.startsWith("HEAD..."))) {
        return Promise.resolve({ exitCode: 128, stdout: "", stderr: "" });
      }
      const stdout = argv[0] === "symbolic-ref" ? "main\n" : argv[0] === "remote" ? "https://github.com/o/r.git\n" : argv[0] === "diff" ? "src/a.ts\0" : "";
      return Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    },
  };
  await executeGitCall(custom, { op: "pull" });
  assert.deepEqual(ran.at(-1), ["merge", "--ff-only", "refs/remotes/origin/main"]);
});

void test("a checkout may only rewrite files inside the epoch's write paths", async (t) => {
  const epoch = { epoch: 2, egress: null, commands: [], writePaths: ["src"] };
  const outside = confined(t, { applied: epoch }, "docs/a.md");
  await assert.rejects(executeGitCall(outside.deps, { op: "checkout", name: "other" }), denied);
  assert.equal(outside.ran.includes("checkout"), false);
  const inside = confined(t, { applied: epoch }, "src/a.ts");
  await executeGitCall(inside.deps, { op: "checkout", name: "other" });
  assert.equal(inside.ran.at(-1), "checkout");
});

void test("a checkout is judged by the branch it switches to, not by a tag of the same name", async (t) => {
  const epoch = { epoch: 2, egress: null, commands: [], writePaths: ["src"] };
  const { deps, ran } = confined(t, { applied: epoch }, "src/a.ts");
  const custom: GitToolDeps = {
    ...deps,
    runGit: (argv) => {
      ran.push(argv[0] ?? "");
      // The tag "other" changes only src; the branch "other" rewrites docs as well.
      const changed = argv.includes("refs/heads/other") ? "docs/a.md\0" : "src/a.ts\0";
      return Promise.resolve({ exitCode: 0, stdout: argv[0] === "diff" ? changed : "", stderr: "" });
    },
  };
  await assert.rejects(executeGitCall(custom, { op: "checkout", name: "other" }), denied);
  assert.equal(ran.includes("checkout"), false);
});
