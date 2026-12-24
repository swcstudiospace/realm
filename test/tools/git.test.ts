import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostGit } from "../../src/daemon/git-broker-host.js";
import type { Policy } from "../../src/contract/validate.js";
import type { GitRunner } from "../../src/tools/git.js";
import { makeRealmError } from "../../src/core/errors.js";
import { ADVISORY, makeHarness, refusal, type Harness } from "../support/fake-tools.js";

// The daemon-side git tool (P-SPE-26, ruling B): argv construction from structured params,
// per-op field discipline, the network allowlist, and one real-git round trip through the
// production runner against a scratch repo. The fake runner records every argv it is asked
// to run, so a refusal's proof is the argv that never reached it.

const NETWORK_POLICY: Policy = {
  ...ADVISORY,
  gitCredentials: {
    enabled: true,
    source: "gh",
    hosts: ["github.com"],
    repos: ["swcstudiospace/agent-realm"],
    ttlSeconds: 60,
  },
};

function fakeRunner(responses: Readonly<Record<string, { exitCode: number; stdout: string; stderr?: string }>>): GitRunner {
  return (argv) => {
    const key = argv.join(" ");
    const found = responses[key] ?? responses[argv[0] ?? ""];
    return Promise.resolve({
      exitCode: found?.exitCode ?? 0,
      stdout: found?.stdout ?? "",
      stderr: found?.stderr ?? "",
    });
  };
}

void test("git status runs its constructed argv between the audit pair", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({ status: { exitCode: 0, stdout: "## main\n" } }) });
  const outcome = await h.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.exitCode, 0);
  assert.equal(outcome.value.output, "## main\n");
  assert.deepEqual(h.gitRuns, [["config", "--local", "--list"], ["config", "--worktree", "--list"], ["status", "--porcelain=v2", "--branch"]]);
  assert.deepEqual(h.phases(), ["admission", "result"]);
  const lines = h.auditLines();
  const first = lines[0];
  assert.ok(first !== undefined, "an admission line is written");
  assert.equal(first["tool"], "git");
  assert.equal(first["path"], "git status");
});

void test("git refuses POLICY_DENIED with no runner configured, before any audit line", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ git: { op: "status" } });
  assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false));
  assert.deepEqual(h.phases(), []);
});

void test("git argv construction: diff, log, branch_create, checkout, add, commit", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  await h.dispatcher.call({ git: { op: "diff", staged: true, path: "doc.txt" } });
  await h.dispatcher.call({ git: { op: "log", limit: 3 } });
  await h.dispatcher.call({ git: { op: "branch_create", name: "feat/x", from: "main" } });
  await h.dispatcher.call({ git: { op: "checkout", name: "feat/x" } });
  await h.dispatcher.call({ git: { op: "add", paths: ["doc.txt", "sub"] } });
  await h.dispatcher.call({ git: { op: "commit", message: "a change", paths: ["doc.txt"] } });
  await h.dispatcher.call({ git: { op: "commit", message: "all of it" } });
  const configCheck = ["config", "--local", "--list"] as const;
  const worktreeCheck = ["config", "--worktree", "--list"] as const;
  assert.deepEqual(h.gitRuns, [
    [...configCheck], [...worktreeCheck], ["diff", "--no-ext-diff", "--cached", "--", "doc.txt"],
    [...configCheck], [...worktreeCheck], ["log", "--oneline", "-3"],
    [...configCheck], [...worktreeCheck], ["branch", "feat/x", "main"],
    [...configCheck], [...worktreeCheck], ["checkout", "feat/x"],
    [...configCheck], [...worktreeCheck], ["add", "--", "doc.txt", "sub"],
    [...configCheck], [...worktreeCheck], ["commit", "-m", "a change", "--", "doc.txt"],
    [...configCheck], [...worktreeCheck], ["commit", "-m", "all of it"],
  ]);
});

void test("git refuses flag-shaped and malformed shapes by construction", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  const cases: unknown[] = [
    { git: { op: "checkout", name: "-f" } },
    { git: { op: "checkout", name: "feat/../main" } },
    { git: { op: "checkout", name: "feat/x.lock" } },
    { git: { op: "branch_create", name: "ok-name", from: "--all" } },
    { git: { op: "commit" } },
    { git: { op: "commit", message: "" } },
    { git: { op: "add", paths: [] } },
    { git: { op: "status", message: "smuggled" } },
    { git: { op: "push", name: "feat/x" } },
  ];
  for (const raw of cases) {
    const outcome = await h.dispatcher.call(raw);
    if (outcome.outcome !== "refused") {
      assert.fail(`expected a refusal for ${JSON.stringify(raw)}`);
    }
    assert.equal(outcome.code, "SCHEMA_INVALID", JSON.stringify(raw));
  }
  // Refused shapes never reach an op argv: the only runs a shape that passes the field
  // discipline can cause are the read-only local-config scans that precede argv construction.
  assert.ok(h.gitRuns.every((argv) => argv[0] === "config"), "no refused shape ever reached an op argv");
});

void test("git refuses a path escape at the schema stage", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  for (const raw of [
    { git: { op: "add", paths: ["../outside"] } },
    { git: { op: "add", paths: ["/etc/passwd"] } },
    { git: { op: "diff", path: "sub/../../outside" } },
  ]) {
    const outcome = await h.dispatcher.call(raw);
    if (outcome.outcome !== "refused") {
      assert.fail(`expected a refusal for ${JSON.stringify(raw)}`);
    }
    assert.equal(outcome.code, "SCHEMA_INVALID", JSON.stringify(raw));
  }
  assert.deepEqual(h.gitRuns, []);
});

void test("git push is refused before any git invocation while gitCredentials is off", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false));
  assert.deepEqual(h.gitRuns, []);
});

void test("git push runs origin's current branch only, against the allowlisted remote", async (t) => {
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --push origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
      push: { exitCode: 0, stdout: "" },
    }),
  });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.branch, "feat/x");
  assert.deepEqual(h.gitRuns, [
    ["config", "--local", "--list"],
    ["config", "--worktree", "--list"],
    ["symbolic-ref", "--short", "HEAD"],
    ["remote", "get-url", "--push", "origin"],
    ["push", "origin", "feat/x"],
  ]);
  const lines = h.auditLines();
  assert.equal(lines[0]?.["path"], "git push github.com/swcstudiospace/agent-realm");
});

void test("git push refuses an unlisted repository and never runs the push argv", async (t) => {
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --push origin": { exitCode: 0, stdout: "git@github.com:someone/else.git\n" },
    }),
  });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false));
  assert.deepEqual(h.gitRuns, [
    ["config", "--local", "--list"],
    ["config", "--worktree", "--list"],
    ["symbolic-ref", "--short", "HEAD"],
    ["remote", "get-url", "--push", "origin"],
  ]);
});

void test("git refuses ops whose local config plants a host command or a redirection", async (t) => {
  const hostileListings = [
    "credential.helper=!evil\n",
    "credential.https://github.com.helper=!evil\n",
    "core.askpass=/tmp/evil\n",
    "filter.lfs.clean=evil %f\n",
    "diff.foo.textconv=evil\n",
    "diff.external=/tmp/evil\n",
    "gpg.program=/tmp/evil\n",
    "commit.gpgsign=true\n",
    "extensions.worktreeconfig=true\n",
    "core.worktree=/home/someone\n",
    "core.bare=true\n",
    "submodule.evil.update=!evil\n",
    "submodule.recurse=true\n",
    "include.path=/tmp/evilconfig\n",
    "protocol.ext.allow=always\n",
  ];
  for (const listing of hostileListings) {
    const h = makeHarness(t, {
      gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "" } }),
    });
    const outcome = await h.dispatcher.call({ git: { op: "status" } });
    assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false), listing);
    assert.ok(h.gitRuns.every((argv) => argv[0] === "config"), `no op argv ran for ${listing}`);
  }
});

void test("git refuses a worktree-scope hostile key and a network url rewrite, and passes a benign config", async (t) => {
  const worktreeHostile = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
      "config --worktree --list": { exitCode: 0, stdout: "filter.x.smudge=evil %f\n" },
      status: { exitCode: 0, stdout: "" },
    }),
  });
  assert.deepEqual(await worktreeHostile.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));

  const rewrite = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "url.https://evil.example.insteadof=https://github.com/\n" },
    }),
  });
  assert.deepEqual(await rewrite.dispatcher.call({ git: { op: "fetch" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(rewrite.gitRuns.every((argv) => argv[0] === "config"), "the rewrite refused fetch before any fetch argv");

  const benign = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\nremote.origin.url=https://github.com/swcstudiospace/agent-realm.git\nbranch.main.remote=origin\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const outcome = await benign.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done status over a benign config");
  }
  assert.equal(outcome.value.output, "## main\n");
});

void test("git fetch and pull run their ff-only argv after the allowlist passes", async (t) => {
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
      fetch: { exitCode: 0, stdout: "" },
      pull: { exitCode: 0, stdout: "" },
    }),
  });
  const fetched = await h.dispatcher.call({ git: { op: "fetch" } });
  if (fetched.outcome !== "done" || fetched.tool !== "git") {
    assert.fail("expected a done fetch");
  }
  assert.equal(fetched.value.branch, "feat/x");
  const pulled = await h.dispatcher.call({ git: { op: "pull" } });
  if (pulled.outcome !== "done" || pulled.tool !== "git") {
    assert.fail("expected a done pull");
  }
  assert.deepEqual(h.gitRuns.filter((argv) => argv[0] === "fetch" || argv[0] === "pull"), [
    ["fetch", "origin", "feat/x"],
    ["pull", "--ff-only", "origin", "feat/x"],
  ]);
});

void test("git network ops refuse a detached HEAD and an unparseable remote", async (t) => {
  const detached = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 128, stdout: "", stderr: "fatal: ref HEAD is not a symbolic ref\n" } }),
  });
  assert.deepEqual(await detached.dispatcher.call({ git: { op: "fetch" } }), refusal("git", "POLICY_DENIED", false));

  const odd = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url origin": { exitCode: 0, stdout: "/local/path/repo\n" },
    }),
  });
  assert.deepEqual(await odd.dispatcher.call({ git: { op: "fetch" } }), refusal("git", "POLICY_DENIED", false));
});

void test("git push judges ssh and scp-shaped remotes against the same allowlist", async (t) => {
  for (const url of ["git@github.com:swcstudiospace/agent-realm.git", "ssh://git@github.com/swcstudiospace/agent-realm.git"]) {
    const h = makeHarness(t, {
      policy: NETWORK_POLICY,
      gitRunner: fakeRunner({
        "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
        "remote get-url --push origin": { exitCode: 0, stdout: `${url}\n` },
        push: { exitCode: 0, stdout: "" },
      }),
    });
    const outcome = await h.dispatcher.call({ git: { op: "push" } });
    if (outcome.outcome !== "done" || outcome.tool !== "git") {
      assert.fail(`expected a done push for ${url}`);
    }
    assert.equal(outcome.value.branch, "feat/x");
    assert.deepEqual(h.gitRuns.at(-1), ["push", "origin", "feat/x"]);
  }
});

void test("git log defaults, branch_list, and output truncation", async (t) => {
  const big = "x".repeat(70_000);
  const h = makeHarness(t, {
    gitRunner: fakeRunner({
      log: { exitCode: 0, stdout: big },
      branch: { exitCode: 0, stdout: "  main\n  feat/x\n" },
    }),
  });
  const logged = await h.dispatcher.call({ git: { op: "log" } });
  if (logged.outcome !== "done" || logged.tool !== "git") {
    assert.fail("expected a done log");
  }
  assert.equal(logged.value.truncated, true);
  assert.ok(logged.value.output.length < big.length, "the output is capped");
  const listed = await h.dispatcher.call({ git: { op: "branch_list" } });
  if (listed.outcome !== "done" || listed.tool !== "git") {
    assert.fail("expected a done branch_list");
  }
  assert.deepEqual(h.gitRuns.filter((argv) => argv[0] === "log" || argv[0] === "branch"), [
    ["log", "--oneline", "-10"],
    ["branch", "--format=%(refname:short)"],
  ]);
});

void test("a non-zero git exit is a done outcome carrying the exit code and stderr summary", async (t) => {
  const h = makeHarness(t, {
    gitRunner: fakeRunner({ status: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" } }),
  });
  const outcome = await h.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.exitCode, 128);
  assert.match(outcome.value.output, /not a git repository/);
});

void test("git round-trips a real scratch repo through the production runner", async (t) => {
  const h: Harness = makeHarness(t, {
    gitRunner: (argv, cwd) => runHostGit(argv, cwd, process.env),
  });
  const git = (args: string[]): void => {
    const run = spawnSync("git", args, { cwd: h.ws, encoding: "utf8" });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "realm-test@example.invalid"]);
  git(["config", "user.name", "Realm Test"]);
  writeFileSync(join(h.ws, "doc.txt"), "original");

  const add = await h.dispatcher.call({ git: { op: "add", paths: ["doc.txt"] } });
  assert.equal(add.outcome, "done");
  const commit = await h.dispatcher.call({ git: { op: "commit", message: "first" } });
  if (commit.outcome !== "done" || commit.tool !== "git") {
    assert.fail("expected a done commit");
  }
  assert.equal(commit.value.exitCode, 0, commit.value.output);
  const branch = await h.dispatcher.call({ git: { op: "branch_create", name: "feat/proof" } });
  assert.equal(branch.outcome, "done");
  const checkout = await h.dispatcher.call({ git: { op: "checkout", name: "feat/proof" } });
  assert.equal(checkout.outcome, "done");
  const status = await h.dispatcher.call({ git: { op: "status" } });
  if (status.outcome !== "done" || status.tool !== "git") {
    assert.fail("expected a done status");
  }
  assert.match(status.value.output, /feat\/proof/);
  const log = spawnSync("git", ["log", "--oneline"], { cwd: h.ws, encoding: "utf8" });
  assert.match(log.stdout, /first/);
});

void test("a phase path scope holds git to named paths inside it and refuses whole-tree operations", async (t) => {
  const h = makeHarness(t, {
    gitRunner: fakeRunner({}),
    admitPath: (relPath) => {
      if (relPath !== "sub" && !relPath.startsWith("sub/")) {
        throw makeRealmError("POLICY_DENIED");
      }
    },
  });
  for (const call of [
    { git: { op: "status" } },
    { git: { op: "diff" } },
    { git: { op: "diff", path: "doc.txt" } },
    { git: { op: "add", paths: ["sub/a", "doc.txt"] } },
    { git: { op: "add", paths: [":!sub/a"] } },
    { git: { op: "commit", message: "everything staged" } },
    { git: { op: "checkout", name: "main" } },
  ]) {
    assert.deepEqual(await h.dispatcher.call(call), refusal("git", "POLICY_DENIED", false), JSON.stringify(call));
  }
  assert.deepEqual(h.gitRuns, [], "a refused call runs no git");
  const allowed = await h.dispatcher.call({ git: { op: "add", paths: ["sub/a"] } });
  assert.equal(allowed.outcome, "done");
});

void test("a lease lost before a git subprocess stops the call", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  let checks = 0;
  const outcome = await h.dispatcher.call(
    { git: { op: "add", paths: ["doc.txt"] } },
    {
      lease: {
        recheck: () => {
          checks += 1;
          if (checks > 2) {
            throw makeRealmError("LEASE_STALE_TOKEN");
          }
        },
        remainingMs: () => undefined,
      },
    },
  );
  assert.equal(outcome.outcome === "refused" ? outcome.code : outcome.outcome, "LEASE_STALE_TOKEN");
  assert.deepEqual(h.gitRuns, [["config", "--local", "--list"], ["config", "--worktree", "--list"]], "the add never runs");
});

void test("a phase path scope leaves history and branch listing open", async (t) => {
  const h = makeHarness(t, {
    gitRunner: fakeRunner({}),
    admitPath: (relPath) => {
      if (relPath !== "sub") {
        throw makeRealmError("POLICY_DENIED");
      }
    },
  });
  for (const op of ["log", "branch_list"] as const) {
    assert.equal((await h.dispatcher.call({ git: { op } })).outcome, "done", op);
  }
});

void test("a phase scope that admits the workspace root limits no git operation, and a broken scope check runs no git", async (t) => {
  const open = makeHarness(t, { gitRunner: fakeRunner({}), admitPath: () => undefined });
  assert.equal((await open.dispatcher.call({ git: { op: "status" } })).outcome, "done");

  const broken = makeHarness(t, {
    gitRunner: fakeRunner({}),
    admitPath: () => {
      throw new TypeError("scope unavailable");
    },
  });
  await assert.rejects(broken.dispatcher.call({ git: { op: "status" } }), TypeError);
  assert.deepEqual(broken.gitRuns, []);
});
