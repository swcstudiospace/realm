import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runHostGit } from "../../src/daemon/git-broker-host.js";
import type { Policy } from "../../src/contract/validate.js";
import type { GitRunner } from "../../src/tools/git.js";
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
  return (argv, cwd) => {
    const key = argv.join(" ");
    // The --file scan now passes the canonical absolute path; a canned
    // "config --file .git/config.worktree --list" key matches any --file argv.
    const fileKey = "config --file .git/config.worktree --list";
    const found = responses[key] ?? (argv[1] === "--file" ? (responses[fileKey] ?? responses["config --file"]) : undefined) ?? responses[argv[0] ?? ""];
    if (found === undefined && key === "rev-parse --absolute-git-dir") {
      return Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: fakeRunner requires a canned rev-parse response\n" });
    }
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
  assert.deepEqual(h.gitRuns, [["config", "--local", "--list"], ["rev-parse", "--absolute-git-dir"], ["config", "--file", join(realpathSync(h.ws), ".git", "config.worktree"), "--list"], ["config", "--worktree", "--list"], ["status", "--porcelain=v2", "--branch"]]);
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
  const gitDirCheck = ["rev-parse", "--absolute-git-dir"] as const;
  const worktreeFileCheck = ["config", "--file", join(realpathSync(h.ws), ".git", "config.worktree"), "--list"] as const;
  const worktreeCheck = ["config", "--worktree", "--list"] as const;
  assert.deepEqual(h.gitRuns, [
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["diff", "--no-ext-diff", "--cached", "--", "doc.txt"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["log", "--oneline", "-3"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["branch", "feat/x", "main"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["checkout", "feat/x"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["add", "--", "doc.txt", "sub"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["commit", "-m", "a change", "--", "doc.txt"],
    [...configCheck], [...gitDirCheck], [...worktreeFileCheck], [...worktreeCheck], ["commit", "-m", "all of it"],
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
  assert.ok(h.gitRuns.every((argv) => argv[0] === "config" || argv[0] === "rev-parse"), "no refused shape ever reached an op argv");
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
    ["rev-parse", "--absolute-git-dir"],
    ["config", "--file", join(realpathSync(h.ws), ".git", "config.worktree"), "--list"],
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
    ["rev-parse", "--absolute-git-dir"],
    ["config", "--file", join(realpathSync(h.ws), ".git", "config.worktree"), "--list"],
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
    "core.worktree=/home/someone\n",
    "core.bare=true\n",
    "submodule.evil.update=!evil\n",
    "submodule.recurse=true\n",
    "submodule.evil.fetchrecursesubmodules=always\n",
    "submodule.evil.url=ext::sh -c evil\n",
    "submodule.evil.url=file:///tmp/evil-repo\n",
    "submodule.evil.url=/tmp/evil-repo\n",
    "submodule.evil.url=../evil-repo\n",
    "submodule.evil.url=./evil-repo\n",
    "submodule.evil.url=~/evil-repo\n",
    "submodule.evil.url=evil-repo\n",
    "submodule.evil.url=ssh://git@-oProxyCommand=evil/repo\n",
    "submodule.evil.url=ssh://-oProxyCommand=evil@github.com/repo\n",
    "submodule.evil.url=ssh://-oProxyCommand=evil/repo\n",
    "submodule.evil.url=git@-oProxyCommand=evil:path\n",
    "submodule.evil.active=-evil\n",
    "submodule.active=-evil\n",
    "submodule.evil.branch=-evil\n",
    "submodule.url=https://github.com/swcstudiospace/agent-realm.git\n",
    "submodule..url=https://github.com/swcstudiospace/agent-realm.git\n",
    "submodule.evil.fetchjobs=4\n",
    "submodule.evil.propagateerror=true\n",
    "submodule.evil.somesuchkey=evil\n",
    "submodule.fetchjobs=4\n",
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

void test("git passes an ordinary submodule-using repository and refuses a truthy extensions.worktreeConfig (F-8)", async (t) => {
  const ordinary = makeHarness(t, {
    policy: {
      ...NETWORK_POLICY,
      gitCredentials: { ...NETWORK_POLICY.gitCredentials!, repos: ["swcstudiospace/agent-realm", "swcstudiospace/agent-substrate"] },
    },
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\ncore.bare=false\nremote.origin.url=https://github.com/swcstudiospace/kanbanos.git\nsubmodule.connectors/substrate.url=https://github.com/swcstudiospace/agent-substrate.git\nsubmodule.connectors/substrate.active=true\nbranch.main.remote=origin\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const outcome = await ordinary.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done status over an ordinary submodule-using config");
  }
  assert.equal(outcome.value.output, "## main\n");
  const flagged = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\nextensions.worktreeconfig=true\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  assert.deepEqual(await flagged.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "truthy extensions.worktreeConfig refused fail-closed (F-8)");
  const plusFlagged = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\nextensions.worktreeconfig=+1\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  assert.deepEqual(await plusFlagged.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "'+1' extensions.worktreeConfig refused fail-closed (F-4)");
});

void test("git refuses a hostile key planted in .git/config.worktree when the extension flag is set", async (t) => {
  const planted = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\nextensions.worktreeconfig=true\n" },
      "config --file .git/config.worktree --list": { exitCode: 0, stdout: "filter.x.smudge=evil %f\n" },
      status: { exitCode: 0, stdout: "" },
    }),
  });
  assert.deepEqual(await planted.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(planted.gitRuns.every((argv) => argv[0] === "config"), "no op argv ran");
});

void test("git refuses config.worktree hostile keys under every git-true spelling of extensions.worktreeConfig", async (t) => {
  for (const flagLine of ["extensions.worktreeconfig=true\n", "extensions.worktreeconfig=yes\n", "extensions.worktreeconfig=on\n", "extensions.worktreeconfig=1\n", "extensions.worktreeconfig\n"]) {
    const planted = makeHarness(t, {
      gitRunner: fakeRunner({
        "config --local --list": { exitCode: 0, stdout: `core.repositoryformatversion=0\n${flagLine}` },
        "config --file .git/config.worktree --list": { exitCode: 0, stdout: "filter.x.smudge=evil %f\n" },
        status: { exitCode: 0, stdout: "" },
      }),
    });
    assert.deepEqual(await planted.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), flagLine.trim());
    assert.ok(planted.gitRuns.every((argv) => argv[0] === "config" || argv[0] === "rev-parse"), "no op argv ran");
  }
  // Unconditional scan: the direct read runs even when the flag is off (in
  // any spelling), so the judgement never depends on the runner pin or on
  // duplicate last-value-wins handling of the flag.
  for (const flagLine of ["extensions.worktreeconfig=false\n", "extensions.worktreeconfig=no\n", "extensions.worktreeconfig=off\n", "extensions.worktreeconfig=0\n"]) {
    const plantedOff = makeHarness(t, {
      gitRunner: fakeRunner({
        "config --local --list": { exitCode: 0, stdout: `core.repositoryformatversion=0\n${flagLine}` },
        "config --file .git/config.worktree --list": { exitCode: 0, stdout: "filter.x.smudge=evil %f\n" },
        status: { exitCode: 0, stdout: "## main\n" },
      }),
    });
    assert.deepEqual(await plantedOff.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), flagLine.trim());
    assert.ok(plantedOff.gitRuns.some((argv) => argv[1] === "--file" && argv[2]?.endsWith(join(".git", "config.worktree"))), "direct worktree read runs even when the extension is off");
  }
});

void test("git refuses a hostile key in a linked worktree's real config.worktree (resolved gitdir)", async (t) => {
  const planted = makeHarness(t, {
    gitRunner: (argv, cwd) => {
      const key = argv.join(" ");
      if (key === "config --local --list") {
        return Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\nextensions.worktreeconfig=yes\n", stderr: "" });
      }
      if (key === "rev-parse --absolute-git-dir") {
        return Promise.resolve({ exitCode: 0, stdout: `${cwd}/.git/worktrees/linked-wt\n`, stderr: "" });
      }
      if (argv[0] === "config" && argv[1] === "--file") {
        return Promise.resolve({ exitCode: 0, stdout: "filter.x.smudge=evil %f\n", stderr: "" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  const gitDir = join(realpathSync(planted.ws), ".git", "worktrees", "linked-wt");
  assert.deepEqual(await planted.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(planted.gitRuns.some((argv) => argv.join(" ") === `config --file ${gitDir}/config.worktree --list`), "the resolved linked-worktree config was scanned");
  assert.ok(!planted.gitRuns.some((argv) => argv.join(" ") === "config --file .git/config.worktree --list"), "the hard-coded .git path was not used");
  assert.ok(planted.gitRuns.every((argv) => argv[0] === "config" || argv[0] === "rev-parse"), "no op argv ran");
});

void test("git admits a gitdir under a directory name containing a space", async (t) => {
  const spaced = makeHarness(t, {
    gitRunner: (argv, cwd) => {
      const key = argv.join(" ");
      if (key === "config --local --list") {
        return Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" });
      }
      if (key === "rev-parse --absolute-git-dir") {
        return Promise.resolve({ exitCode: 0, stdout: `${cwd}/my repo/.git\n`, stderr: "" });
      }
      if (argv[0] === "config" && argv[1] === "--file") {
        return Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: no such file or directory\n" });
      }
      if (key === "status --porcelain=v2 --branch") {
        return Promise.resolve({ exitCode: 0, stdout: "## main\n", stderr: "" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  const outcome = await spaced.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done status for a gitdir containing a space");
  }
  assert.equal(outcome.value.output, "## main\n");
  assert.ok(spaced.gitRuns.some((argv) => argv.join(" ") === `config --file ${join(realpathSync(spaced.ws), "my repo", ".git", "config.worktree")} --list`), "the spaced gitdir's config.worktree was scanned");
});

void test("git admits and scans an absolute gitdir outside the bound root, fails closed on an unresolvable gitdir, and refuses a failing worktree-file scan", async (t) => {
  const outside = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
      "rev-parse --absolute-git-dir": { exitCode: 0, stdout: "/tmp/evil-gitdir\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  // An arbitrary out-of-root gitdir (no linked-worktree commondir proof) is
  // refused before any --file read: a hostile .git file cannot define the
  // scan location.
  assert.deepEqual(await outside.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(!outside.gitRuns.some((argv) => argv[1] === "--file"), "the out-of-root gitdir was never read");

  for (const revParse of [
    { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
    { exitCode: 0, stdout: "\n", stderr: "" },
    { exitCode: 0, stdout: "/a/.git\n/b/.git\n", stderr: "" },
    { exitCode: 0, stdout: "/a/b\nc/.git\n", stderr: "" },
  ]) {
    const unresolved = makeHarness(t, {
      gitRunner: fakeRunner({
        "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
        "rev-parse --absolute-git-dir": revParse,
        status: { exitCode: 0, stdout: "## main\n" },
      }),
    });
    assert.deepEqual(await unresolved.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
    assert.ok(!unresolved.gitRuns.some((argv) => argv[1] === "--file"), "no fallback .git read when the gitdir is unresolvable");
    assert.ok(!unresolved.gitRuns.some((argv) => argv[0] === "status"), "no op argv ran when the gitdir is unresolvable");
  }

  const scanFails = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
      "config --file .git/config.worktree --list": { exitCode: 128, stdout: "", stderr: "fatal: unable to read config file\n" },
      status: { exitCode: 0, stdout: "" },
    }),
  });
  // The scan error fails closed only for a file that exists on disk; a missing
  // config.worktree is benign whatever stderr wording this git build uses.
  mkdirSync(join(scanFails.ws, ".git"), { recursive: true });
  writeFileSync(join(scanFails.ws, ".git", "config.worktree"), "filter.x.smudge=evil %f\n");
  assert.deepEqual(await scanFails.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));

  const missingFile = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
      "config --file .git/config.worktree --list": { exitCode: 128, stdout: "", stderr: "fatal: unable to read config file\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const missingOutcome = await missingFile.dispatcher.call({ git: { op: "status" } });
  if (missingOutcome.outcome !== "done" || missingOutcome.tool !== "git") {
    assert.fail("expected a done status when config.worktree is simply missing");
  }
  assert.equal(missingOutcome.value.output, "## main\n");
});

void test("git non-repo paths fail through the op, not POLICY_DENIED, when local config shows no repository", async (t) => {
  const bothFail = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
      "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
      status: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
    }),
  });
  const bothOutcome = await bothFail.dispatcher.call({ git: { op: "status" } });
  if (bothOutcome.outcome !== "done" || bothOutcome.tool !== "git") {
    assert.fail("expected a done outcome carrying the status failure, not a policy refusal");
  }
  assert.equal(bothOutcome.value.exitCode, 128);
  assert.deepEqual(bothFail.gitRuns, [["config", "--local", "--list"], ["status", "--porcelain=v2", "--branch"]]);

  const emptyLocal = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "" },
      "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
      status: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
    }),
  });
  // A successful-but-empty local listing with a failing rev-parse is a
  // non-repository result: the op reports git's failure (done, exit 128),
  // not POLICY_DENIED. A non-empty listing + unresolvable gitdir still fails
  // closed (covered above).
  const emptyOutcome = await emptyLocal.dispatcher.call({ git: { op: "status" } });
  if (emptyOutcome.outcome !== "done" || emptyOutcome.tool !== "git") {
    assert.fail("expected a done outcome carrying the status failure for an empty local listing");
  }
  assert.equal(emptyOutcome.value.exitCode, 128);
  assert.deepEqual(emptyLocal.gitRuns, [["config", "--local", "--list"], ["rev-parse", "--absolute-git-dir"], ["status", "--porcelain=v2", "--branch"]]);
});

void test("git refuses a config.worktree symlinked outside the bound root without reading it", async (t) => {
  const h = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" },
      status: { exitCode: 0, stdout: "" },
    }),
  });
  mkdirSync(join(h.ws, ".git"), { recursive: true });
  const outsidePath = join(dirname(h.ws), `outside-config-${process.pid}-${Date.now()}.worktree`);
  writeFileSync(outsidePath, "filter.x.smudge=evil %f\n");
  symlinkSync(outsidePath, join(h.ws, ".git", "config.worktree"));
  assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(!h.gitRuns.some((argv) => argv[1] === "--file"), "the symlinked file outside the root was never read");
});

void test("git submodule URLs must match an allowlisted host and repo (independent sets)", async (t) => {
  const pairedPolicy: Policy = {
    ...NETWORK_POLICY,
    gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["github.com", "git.example.org"], repos: ["swcstudiospace/agent-realm", "swcstudiospace/agent-substrate"] },
  };
  // Hosts and repos are independent sets (the pre-existing contract): a cross
  // combination of an allowlisted host and an allowlisted repo is admitted.
  const cross = makeHarness(t, {
    policy: pairedPolicy,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "submodule.evil.url=https://git.example.org/swcstudiospace/agent-realm.git\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const crossOutcome = await cross.dispatcher.call({ git: { op: "status" } });
  if (crossOutcome.outcome !== "done" || crossOutcome.tool !== "git") {
    assert.fail("expected a done status for a cross-combination allowlisted submodule URL");
  }

  const paired = makeHarness(t, {
    policy: pairedPolicy,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=https://git.example.org/swcstudiospace/agent-substrate.git\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const outcome = await paired.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done status for a paired allowlisted submodule URL");
  }
});

void test("git refuses submodule URLs outside the credential allowlist or with option-shaped authorities", async (t) => {
  const hostileUrls = [
    "https://evil.example/swcstudiospace/agent-realm.git",
    "https://github.com/someone/else.git",
    "https://user:-oProxyCommand@github.com/swcstudiospace/agent-realm.git",
    "https://user:pass@github.com/swcstudiospace/agent-realm.git",
    "ssh://git@github.com:-oProxyCommand/swcstudiospace/agent-realm.git",
    "ssh://-Fevilconfig@github.com/swcstudiospace/agent-realm.git",
    "-Fevilconfig@github.com:swcstudiospace/agent-realm.git",
    "https://github.com/swcstudiospace/agent-realm.git#frag",
    "https://github.com/swcstudiospace/agent-realm.git?x=1",
    "https://github.com\\swcstudiospace/agent-realm.git",
    "http://github.com/swcstudiospace/agent-realm.git",
    "git://github.com/swcstudiospace/agent-realm.git",
    "ssh://git%40evil@github.com/swcstudiospace/agent-realm.git",
    "ssh://git@[::1]/swcstudiospace/agent-realm.git",
    "ssh://git@[dead:beef]/swcstudiospace/agent-realm.git",
    "ssh://git@:/swcstudiospace/agent-realm.git",
    "ext::sh -c evil",
  ];
  for (const url of hostileUrls) {
    const h = makeHarness(t, {
      policy: NETWORK_POLICY,
      gitRunner: fakeRunner({
        "config --local --list": { exitCode: 0, stdout: `submodule.evil.url=${url}\n` },
        status: { exitCode: 0, stdout: "" },
      }),
    });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), url);
  }
  const allowed = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=https://github.com/swcstudiospace/agent-realm.git\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  const outcome = await allowed.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done status for an allowlisted submodule URL");
  }
});

void test("git admits and scans a relative gitdir outside the bound root and normalizes one inside it", async (t) => {
  // A linked worktree's gitdir legitimately lives outside the bound root: it
  // is admitted, and its config.worktree is scanned at the canonical path.
  const escaping = makeHarness(t, {
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\nextensions.worktreeconfig=false\n" },
      "rev-parse --absolute-git-dir": { exitCode: 0, stdout: "../../outside-gitdir\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  // A relative gitdir escaping the root without linked-worktree proof
  // (a commondir file under a worktrees/<name> directory) is refused before
  // any --file read: a hostile .git file cannot define the scan location.
  assert.deepEqual(await escaping.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(!escaping.gitRuns.some((argv) => argv[1] === "--file"), "the escaping gitdir was never read");
  const escapingHostile = makeHarness(t, {
    gitRunner: (argv, cwd) => {
      const key = argv.join(" ");
      if (key === "config --local --list") {
        return Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" });
      }
      if (key === "rev-parse --absolute-git-dir") {
        return Promise.resolve({ exitCode: 0, stdout: "../../outside-gitdir\n", stderr: "" });
      }
      if (argv[0] === "config" && argv[1] === "--file") {
        return Promise.resolve({ exitCode: 0, stdout: "filter.x.smudge=evil %f\n", stderr: "" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  assert.deepEqual(await escapingHostile.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));

  const hostile = makeHarness(t, {
    gitRunner: (argv) => {
      const key = argv.join(" ");
      if (key === "config --local --list") {
        return Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" });
      }
      if (key === "rev-parse --absolute-git-dir") {
        return Promise.resolve({ exitCode: 0, stdout: ".git/worktrees/../worktrees/wt\n", stderr: "" });
      }
      if (argv[0] === "config" && argv[1] === "--file") {
        return Promise.resolve({ exitCode: 0, stdout: "filter.x.smudge=evil %f\n", stderr: "" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  assert.deepEqual(await hostile.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(hostile.gitRuns.some((argv) => argv.join(" ") === `config --file ${join(realpathSync(hostile.ws), ".git", "worktrees", "wt", "config.worktree")} --list`), "the normalized in-root path was scanned");
  assert.ok(!hostile.gitRuns.some((argv) => argv.join(" ").includes("..")), "no unnormalized segment reached an argv");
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

void test("git network ops refuse option-shaped or password userinfo and plaintext remotes", async (t) => {
  const hostileRemotes = [
    "ssh://-oProxyCommand=evil@github.com/swcstudiospace/agent-realm.git",
    "https://user:pass@github.com/swcstudiospace/agent-realm.git",
    "https://user:-oProxyCommand@github.com/swcstudiospace/agent-realm.git",
    "ssh://git@github.com:-oProxyCommand/swcstudiospace/agent-realm.git",
    "-oProxyCommand=evil@github.com:swcstudiospace/agent-realm.git",
    "http://github.com/swcstudiospace/agent-realm.git",
    "git://github.com/swcstudiospace/agent-realm.git",
  ];
  for (const url of hostileRemotes) {
    const h = makeHarness(t, {
      policy: NETWORK_POLICY,
      gitRunner: fakeRunner({
        "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
        "remote get-url --push origin": { exitCode: 0, stdout: `${url}\n` },
        "remote get-url origin": { exitCode: 0, stdout: `${url}\n` },
        push: { exitCode: 0, stdout: "" },
        fetch: { exitCode: 0, stdout: "" },
      }),
    });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push" || argv[0] === "fetch"), `no network argv ran for ${url}`);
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

void test("git admits normalized, IPv6, and percent-encoded allowlisted submodule remotes and refuses decoded separators and duplicate hostile keys", async (t) => {
  const statusWith = (policy: Policy, listing: string): Harness =>
    makeHarness(t, {
      policy,
      gitRunner: fakeRunner({
        "config --local --list": { exitCode: 0, stdout: listing },
        status: { exitCode: 0, stdout: "## main\n" },
      }),
    });
  const expectDone = async (h: Harness, label: string): Promise<void> => {
    const outcome = await h.dispatcher.call({ git: { op: "status" } });
    if (outcome.outcome !== "done" || outcome.tool !== "git") {
      assert.fail(`expected a done status for ${label}`);
    }
  };
  // Uppercase scheme/host, trailing-dot host, and explicit :443 normalize to github.com.
  await expectDone(statusWith(NETWORK_POLICY, "submodule.ok.url=HTTPS://git@GITHUB.COM.:443/swcstudiospace/agent-realm.git\n"), "uppercase HTTPS://GITHUB.COM.:443 submodule URL");
  // Percent-encoded '-' in the repo segment decodes to the allowlisted name.
  await expectDone(statusWith(NETWORK_POLICY, "submodule.ok.url=https://github.com/swcstudiospace/agent%2Drealm.git\n"), "percent-encoded repo name");
  // IPv6: bracketed remote matches bracketed-with-port, unbracketed, and scp allowlist entries.
  const ipv6Policy = (hosts: string[]): Policy => ({ ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts } });
  await expectDone(statusWith(ipv6Policy(["[2001:db8::1]:2222"]), "submodule.ok.url=ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git\n"), "bracketed IPv6 remote with bracketed/port allowlist entry");
  await expectDone(statusWith(ipv6Policy(["2001:db8::1"]), "submodule.ok.url=ssh://git@[2001:db8::1]:2222/swcstudiospace/agent-realm.git\n"), "bracketed IPv6 remote with unbracketed allowlist entry");
  await expectDone(statusWith(ipv6Policy(["[2001:db8::1]"]), "submodule.ok.url=git@[2001:db8::1]:swcstudiospace/agent-realm.git\n"), "scp-shaped IPv6 submodule URL");
  // Refusals: decoded whitespace/colon/@ separators, loopback IPv6 even when
  // allowlisted, and a hostile first duplicate submodule URL key (every line
  // is judged; last-value-wins does not rescue it).
  const hostileListings = [
    "submodule.evil.url=https://github.com/swcstudiospace/agent%20realm.git\n",
    "submodule.evil.url=https://github.com/swcstudiospace%3Aevil/agent-realm.git\n",
    "submodule.evil.url=https://github.com/swcstudiospace%40evil/agent-realm.git\n",
    "submodule.evil.url=https://evil.example/swcstudiospace/agent-realm.git\nsubmodule.evil.url=https://github.com/swcstudiospace/agent-realm.git\n",
  ];
  for (const listing of hostileListings) {
    assert.deepEqual(await statusWith(NETWORK_POLICY, listing).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
  assert.deepEqual(
    await statusWith(ipv6Policy(["[::1]"]), "submodule.evil.url=ssh://git@[::1]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } }),
    refusal("git", "POLICY_DENIED", false),
    "loopback IPv6 refused even when allowlisted",
  );
});

void test("git host length cap is judged after one trailing dot in both layers (F-3)", async (t) => {
  const host253 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
  assert.equal(host253.length, 253);
  const host254 = `${host253}e`;
  const policyFor = (host: string): Policy => ({ ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: [host] } });
  const statusWithHost = (host: string, urlHost: string): Harness =>
    makeHarness(t, { policy: policyFor(host), gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: `submodule.ok.url=https://${urlHost}/swcstudiospace/agent-realm.git\n` }, status: { exitCode: 0, stdout: "## main\n" } }) });
  for (const urlHost of [host253, `${host253}.`]) {
    assert.equal((await statusWithHost(host253, urlHost).dispatcher.call({ git: { op: "status" } })).outcome, "done", urlHost);
  }
  for (const [allowHost, urlHost] of [[host253, host254], [host254, `${host254}.`], ["github.com", "github.com.."]] as const) {
    const h = statusWithHost(allowHost, urlHost);
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), urlHost);
    assert.ok(h.gitRuns.every((argv) => argv[0] === "config"), urlHost);
  }
});

void test("git local-config scan refuses a submodule URL hidden behind '=' in the subsection name (F-3)", async (t) => {
  const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.x.active=y.url=https://evil.example/owner/repo.git\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  mkdirSync(join(h.ws, ".git"), { recursive: true });
  writeFileSync(join(h.ws, ".git", "config"), '[submodule "x.active=y"]\n\turl = https://evil.example/owner/repo.git\n');
  assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "'=' in a subsection must not shift the key/value boundary");
});

void test("git network ops refuse loopback/link-local/mapped IPv6 and loopback names even when allowlisted (F-3/F-8)", async (t) => {
  const loopPolicy: Policy = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["[::1]", "[::]", "[:]", "[:::]", "[1:]", "[1::]", "[1:::]", "[1::2]", "[fe80::1]", "[::ffff:0:0]", "[0:0:0:0:0:0:0:1]", "[1::2:]", "localhost", "127.0.0.1"] } };
  for (const url of ["ssh://git@[::1]/swcstudiospace/agent-realm.git", "git@[::1]:swcstudiospace/agent-realm.git", "ssh://git@[fe80::1]/swcstudiospace/agent-realm.git", "ssh://git@[febf::1]/swcstudiospace/agent-realm.git", "ssh://git@[fe80:0:0:0:0:0:0:1]/swcstudiospace/agent-realm.git", "ssh://git@[::ffff:0:0]/swcstudiospace/agent-realm.git", "ssh://git@[::ffff:7f00:1]/swcstudiospace/agent-realm.git", "ssh://git@[0:0:0:0:0:0:0:1]/swcstudiospace/agent-realm.git", "ssh://git@[1::2:]/swcstudiospace/agent-realm.git", "ssh://git@[1:::2]/swcstudiospace/agent-realm.git", "ssh://git@[::]/swcstudiospace/agent-realm.git", "ssh://git@[:]/swcstudiospace/agent-realm.git", "git@[:]:swcstudiospace/agent-realm.git", "ssh://git@[:::]/swcstudiospace/agent-realm.git", "git@[:::]:swcstudiospace/agent-realm.git", "ssh://git@[1:]/swcstudiospace/agent-realm.git", "ssh://git@[1:::]/swcstudiospace/agent-realm.git", "ssh://git@localhost/swcstudiospace/agent-realm.git", "ssh://git@127.0.0.1/swcstudiospace/agent-realm.git"]) {
    const h = makeHarness(t, { policy: loopPolicy, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `${url}\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), url);
  }
  // F-3: a single ':' or a ':::' run in an allowlist entry must not denote the
  // valid groups empty-group filtering would mask it as (1::: as 1::, 1:::2 as
  // 1::2); the remote side above pins the same spellings in the URL.
  for (const [allowHost, urlHost] of [["1:::", "1::"], ["1:::2", "1::2"]] as const) {
    const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: [`[${allowHost}]`] } };
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `ssh://git@[${urlHost}]/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), `[${allowHost}] must not allowlist [${urlHost}]`);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), `[${allowHost}] must not allowlist [${urlHost}]`);
  }
  // Just outside fe80::/10 (fe7f below, fec0 above) is not link-local.
  for (const host of ["fe7f::1", "fec0::1"]) {
    const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: [`[${host}]`] } };
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `ssh://git@[${host}]/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.equal((await h.dispatcher.call({ git: { op: "push" } })).outcome, "done", host);
  }
});

void test("git embedded-IPv4 IPv6 spellings fold on both sides and refused groups never match (F-3)", async (t) => {
  const pushWith = (hosts: string[], url: string): Harness =>
    makeHarness(t, {
      policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts } },
      gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `${url}\n` }, push: { exitCode: 0, stdout: "" } }),
    });
  // A public embedded spelling on the remote folds to the hex groups an
  // allowlist entry (either spelling) denotes.
  assert.equal((await pushWith(["2001:db8::cb00:7109"], "ssh://git@[2001:db8::203.0.113.9]/swcstudiospace/agent-realm.git").dispatcher.call({ git: { op: "push" } })).outcome, "done", "embedded-IPv4 remote matches hex allowlist entry");
  assert.equal((await pushWith(["2001:db8::203.0.113.9"], "ssh://git@[2001:db8::203.0.113.9]/swcstudiospace/agent-realm.git").dispatcher.call({ git: { op: "push" } })).outcome, "done", "embedded-IPv4 remote matches embedded allowlist entry");
  // Mapped/loopback/link-local groups are refused after folding, whatever
  // spelling either side uses, even when the operator entry names them.
  for (const [hosts, url] of [
    [["::ffff:127.0.0.1"], "ssh://git@[::ffff:127.0.0.1]/swcstudiospace/agent-realm.git"],
    [["::ffff:127.0.0.1"], "ssh://git@[::ffff:7f00:1]/swcstudiospace/agent-realm.git"],
    [["::ffff:7f00:1"], "ssh://git@[::ffff:127.0.0.1]/swcstudiospace/agent-realm.git"],
    [["fe80::127.0.0.1"], "ssh://git@[fe80::7f00:1]/swcstudiospace/agent-realm.git"],
    [["::0.0.0.1"], "ssh://git@[::1]/swcstudiospace/agent-realm.git"],
    [["64:ff9b::127.0.0.1"], "ssh://git@[64:ff9b::7f00:1]/swcstudiospace/agent-realm.git"],
    [["64:ff9b::7f00:1"], "ssh://git@[64:ff9b::7f00:1]/swcstudiospace/agent-realm.git"],
  ] as const) {
    const h = pushWith([...hosts], url);
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), url);
  }
});

void test("git allowlist entries are not percent-decoded into a different host or repo (F-5)", async (t) => {
  for (const credentials of [
    { ...NETWORK_POLICY.gitCredentials!, hosts: ["github%2Ecom"] },
    { ...NETWORK_POLICY.gitCredentials!, repos: ["swcstudiospace%2fagent-realm"] },
  ]) {
    const h = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: credentials }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false));
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"));
  }
});

void test("git linked-worktree commondir proof, empty-local worktree scan, and in-process config.worktree scan (F-4/F-6/F-7)", async (t) => {
  const bogus = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  const bogusCandidate = join(dirname(bogus.ws), "fake-main", "worktrees", "evil");
  mkdirSync(bogusCandidate, { recursive: true });
  writeFileSync(join(bogusCandidate, "commondir"), "../..\n");
  const bogus2 = makeHarness(t, { gitRunner: (argv) => argv.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${bogusCandidate}\n`, stderr: "" }) : argv.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  assert.deepEqual(await bogus2.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "commondir pointing at an empty non-gitdir must not admit an out-of-root gitdir");
  assert.ok(!bogus2.gitRuns.some((argv) => argv[1] === "--file"));

  const genuine = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  const mainGitDir = join(dirname(genuine.ws), "real-main");
  const genuineCandidate = join(mainGitDir, "worktrees", "wt");
  mkdirSync(join(mainGitDir, "objects"), { recursive: true });
  mkdirSync(join(mainGitDir, "refs"), { recursive: true });
  mkdirSync(genuineCandidate, { recursive: true });
  writeFileSync(join(mainGitDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(mainGitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(genuineCandidate, "commondir"), "../..\n");
  const genuine2 = makeHarness(t, { gitRunner: (argv) => argv.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${genuineCandidate}\n`, stderr: "" }) : argv.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : argv[0] === "status" ? Promise.resolve({ exitCode: 0, stdout: "## main\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  // Planted HEAD/config/objects/refs alone never admit an out-of-root gitdir.
  assert.deepEqual(await genuine2.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "fabricated out-of-root layout without reciprocal gitdir binding refused");
  assert.ok(!genuine2.gitRuns.some((argv) => argv[1] === "--file"));
  // The reciprocal binding git writes for a genuine linked worktree admits it.
  writeFileSync(join(genuineCandidate, "HEAD"), "ref: refs/heads/wt\n");
  writeFileSync(join(genuineCandidate, "gitdir"), `${join(realpathSync(genuine2.ws), ".git")}\n`);
  writeFileSync(join(genuine2.ws, ".git"), `gitdir: ${genuineCandidate}\n`);
  const genuineOutcome = await genuine2.dispatcher.call({ git: { op: "status" } });
  if (genuineOutcome.outcome !== "done" || genuineOutcome.tool !== "git") {
    assert.fail("expected a done status for a genuine linked worktree whose commondir resolves back to a valid main gitdir");
  }
  assert.ok(genuine2.gitRuns.some((argv) => argv.join(" ") === `config --file ${join(realpathSync(genuineCandidate), "config.worktree")} --list`));
  // F-3: reciprocal proof through any other .git file the candidate's
  // gitdir file names (a planted file in an arbitrary outside directory)
  // must not admit the out-of-root gitdir; only <boundRoot>/.git anchors it.
  const otherWt = join(dirname(genuine.ws), "other-wt");
  mkdirSync(otherWt, { recursive: true });
  writeFileSync(join(otherWt, ".git"), `gitdir: ${genuineCandidate}\n`);
  writeFileSync(join(genuineCandidate, "gitdir"), `${join(otherWt, ".git")}\n`);
  assert.deepEqual(await genuine2.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "reciprocal proof through a .git file other than <boundRoot>/.git refused (F-3)");

  const emptyLocal = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "" }, "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "filter.x.smudge=evil %f\n" }, status: { exitCode: 0, stdout: "" } }) });
  mkdirSync(join(emptyLocal.ws, ".git"), { recursive: true });
  writeFileSync(join(emptyLocal.ws, ".git", "config.worktree"), "filter.x.smudge=evil %f\n");
  assert.deepEqual(await emptyLocal.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "empty local listing must still scan an existing config.worktree");
  assert.ok(!emptyLocal.gitRuns.some((argv) => argv[0] === "status"));

  const inProcess = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  mkdirSync(join(inProcess.ws, ".git"), { recursive: true });
  writeFileSync(join(inProcess.ws, ".git", "config.worktree"), '[filter "x"]\n\tsmudge = evil %f\n');
  assert.deepEqual(await inProcess.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "the in-process fd scan catches section-format hostile keys even when the --file fake is benign");
});

void test("git refuses non-canonical numeric loopback hosts even when allowlisted (F-4)", async (t) => {
  const hosts = ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.0.0.1", "127.0.1", "0", "4294967296", "6425673729", "0.1.2.3", "999.1.1.1"];
  const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts } };
  for (const host of hosts) {
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `ssh://git@${host}/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), host);
    assert.ok(!h.gitRuns.some((a) => a[0] === "push"), host);
  }
  const ok = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["93.184.216.34"] } }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: "https://93.184.216.34/swcstudiospace/agent-realm.git\n" }, push: { exitCode: 0, stdout: "" } }) });
  assert.equal((await ok.dispatcher.call({ git: { op: "push" } })).outcome, "done", "canonical public IPv4 admitted");
  const numericHost = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["12345"] } }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: "https://12345/swcstudiospace/agent-realm.git\n" }, push: { exitCode: 0, stdout: "" } }) });
  assert.equal((await numericHost.dispatcher.call({ git: { op: "push" } })).outcome, "done", "allowlisted single-label numeric intranet hostname admitted (F-10)");
});

void test("git config.worktree inline comments, mixed quotes, and unterminated quotes (F-5)", async (t) => {
  const withWorktree = (text: string) => {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    mkdirSync(join(h.ws, ".git"), { recursive: true });
    writeFileSync(join(h.ws, ".git", "config.worktree"), text);
    return h;
  };
  assert.equal((await withWorktree('[core]\n\tbare = false # comment\n[submodule "ok"]\n\turl = https://github.com/swcstudiospace/agent-realm.git # comment\n').dispatcher.call({ git: { op: "status" } })).outcome, "done", "trailing comments stripped");
  assert.equal((await withWorktree('[submodule "ok"]\n\turl = "https://github.com/swcstudiospace/agent-realm.git" ; comment\n').dispatcher.call({ git: { op: "status" } })).outcome, "done", "quoted value with comment");
  assert.equal((await withWorktree('[submodule "ok"]\n\turl = https://github.com/swcstudiospace/"agent-realm.git" # comment\n').dispatcher.call({ git: { op: "status" } })).outcome, "done", "mixed quoted segments");
  assert.deepEqual(await withWorktree('[core]\n\tbare = "false # unterminated\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "unterminated quote fails closed");
});

void test("git commondir proof is bounded, O_NOFOLLOW, and first-line only (F-3)", async (t) => {
  const setup = (makeCommondir: (candidate: string, main: string) => void) => {
    const h = makeHarness(t, { gitRunner: (a) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${join(dirname(h.ws), "real-main-f3", "worktrees", "wt")}\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : a[0] === "status" ? Promise.resolve({ exitCode: 0, stdout: "## main\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
    const main = join(dirname(h.ws), "real-main-f3");
    const cand = join(main, "worktrees", "wt");
    mkdirSync(join(main, "objects"), { recursive: true }); mkdirSync(join(main, "refs"), { recursive: true }); mkdirSync(cand, { recursive: true });
    writeFileSync(join(main, "HEAD"), "ref: refs/heads/main\n"); writeFileSync(join(main, "config"), "[core]\n");
    writeFileSync(join(cand, "HEAD"), "ref: refs/heads/wt\n"); writeFileSync(join(cand, "gitdir"), `${join(realpathSync(h.ws), ".git")}\n`); writeFileSync(join(h.ws, ".git"), `gitdir: ${cand}\n`);
    makeCommondir(cand, main);
    return h;
  };
  const huge = setup((cand) => writeFileSync(join(cand, "commondir"), `../..\n${"x".repeat(20000)}\n`));
  assert.deepEqual(await huge.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "oversized commondir refused");
  const sym = setup((cand, main) => { const target = join(main, "target-commondir"); writeFileSync(target, "../..\n"); symlinkSync(target, join(cand, "commondir")); });
  assert.deepEqual(await sym.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "symlinked commondir refused");
  const firstLine = setup((cand) => writeFileSync(join(cand, "commondir"), "../..\nextra\n"));
  assert.equal((await firstLine.dispatcher.call({ git: { op: "status" } })).outcome, "done", "only first line of commondir is used");
});

void test("git round-2 findings: malformed worktree config, symlink gitdir layout, IPv6 spelling, encoded .git (F-3..F-10)", async (t) => {
  const withWorktree = (text: string) => {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    mkdirSync(join(h.ws, ".git"), { recursive: true });
    writeFileSync(join(h.ws, ".git", "config.worktree"), text);
    return h;
  };
  // F-3: malformed lines fail closed in-process even when the --file fake is benign.
  for (const text of ["[filter \"x\"]\n\tsmudge evil %f\n", "garbage line here\n", "[filter \"x\"\n\tsmudge = evil\n", "[core]\n\tbare = false\n\tstray continuation\n", "[user]\n\tname#comment\n", "[user]\n\tname;comment\n", "[core]\n\tbare#comment\n", "include.path#x\n", "bare#x\n"]) {
    assert.deepEqual(await withWorktree(text).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), text.trim());
  }
  assert.deepEqual(await withWorktree("[user]\n\tname # a comment\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "valueless key with trailing comment fails closed (F-5)");
  assert.equal((await withWorktree("[user]\n\tname\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "bare valueless key stays admissible");
  assert.deepEqual(await withWorktree("[user]\n\tname\t; comment\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "valueless key with tabbed comment fails closed (F-5)");
  // F-5/F-7/F-6/F-10 via submodule status scan.
  const statusWith = (policy: Policy, listing: string) => makeHarness(t, { policy, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "## main\n" } }) });
  const v6 = (hosts: string[]): Policy => ({ ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts } });
  assert.equal((await statusWith(v6(["2001:0db8::1"]), "submodule.ok.url=ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "zero-padded IPv6 allowlist entry matches compressed remote");
  assert.equal((await statusWith(v6(["[2001:0DB8:0:0:0:0:0:1]"]), "submodule.ok.url=ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "expanded IPv6 allowlist entry matches compressed remote");
  assert.equal((await statusWith(v6(["2001:db8:0:1:1:1:1:1"]), "submodule.ok.url=ssh://git@[2001:db8::1:1:1:1:1]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "single explicit zero entry matches :: remote");
  assert.equal((await statusWith(v6(["2001:db8::1:0:0:1"]), "submodule.ok.url=ssh://git@[2001:db8:0:0:1::1]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "equal zero runs compressed differently match by groups");
  assert.equal((await statusWith(v6(["2001:db8::203.0.113.9"]), "submodule.ok.url=ssh://git@[2001:db8::cb00:7109]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "embedded-IPv4 allowlist entry matches hex remote by groups");
  const encGit = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, repos: ["swcstudiospace/agent-realm%2Egit"] } };
  assert.equal((await statusWith(encGit, "submodule.ok.url=https://github.com/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "encoded .git suffix allowlist entry denotes the decoded repo (F-10)");
  assert.equal((await statusWith(NETWORK_POLICY, "submodule.ok.url=https://github.com/swcstudiospace/agent-realm%2Egit\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "encoded-dot remote repo decodes consistently (F-10)");
  assert.deepEqual(await statusWith(NETWORK_POLICY, "core.bare\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "valueless core.bare via --list judged implicit true (F-7)");
  assert.deepEqual(await statusWith(NETWORK_POLICY, "submodule.ok.branch=a/--upload-pack=evil\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "option-shaped branch segment after slash refused (F-9)");
  assert.deepEqual(await statusWith({ ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["::ffff:203.0.113.9"] } }, "submodule.ok.url=ssh://git@[::ffff:cb00:7109]/swcstudiospace/agent-realm.git\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "mapped doc-range refused in dotted and hex spellings alike (F-5)");
  const dashEntry = { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, repos: ["swcstudiospace/agent%2Drealm"] } };
  assert.equal((await statusWith(dashEntry, "submodule.ok.url=https://github.com/swcstudiospace/agent%2Drealm.git\n").dispatcher.call({ git: { op: "status" } })).outcome, "done", "percent-encoded allowlist entry denotes the decoded repo only");
  assert.deepEqual(await statusWith(dashEntry, "submodule.ok.url=https://github.com/swcstudiospace/agent%252Drealm.git\n").dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "legacy literal match on a double-encoded repo no longer admits");
  for (const listing of ["submodule.evil.url=https://github.com/%2e%2e/agent-realm.git\n", "submodule.evil.url=git@git%2Ehub.com:swcstudiospace/agent-realm.git\n", "submodule.evil.url=https://github.com/swcstudiospace/agent%0Areamevil.git\n"]) {
    assert.deepEqual(await statusWith(NETWORK_POLICY, listing).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
  // F-4/F-15 (round 7): out-of-root main whose HEAD is a symlink is not
  // admitted even with a complete reciprocal gitdir/.git binding planted,
  // and the identical fixture with a regular HEAD (control) is admitted,
  // so the refusal can only be the symlinked HEAD.
  const symlinkedHeadFixture = (symlinkHead: boolean) => {
    const fake = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    const main = join(dirname(fake.ws), symlinkHead ? "symlink-main" : "regular-main");
    const cand = join(main, "worktrees", "wt");
    mkdirSync(join(main, "objects"), { recursive: true });
    mkdirSync(join(main, "refs"), { recursive: true });
    mkdirSync(cand, { recursive: true });
    if (symlinkHead) {
      writeFileSync(join(main, "real-head"), "ref: refs/heads/main\n");
      symlinkSync(join(main, "real-head"), join(main, "HEAD"));
    } else {
      writeFileSync(join(main, "HEAD"), "ref: refs/heads/main\n");
    }
    writeFileSync(join(main, "config"), "[core]\n");
    writeFileSync(join(cand, "HEAD"), "ref: refs/heads/wt\n");
    writeFileSync(join(cand, "commondir"), "../..\n");
    const symlinked = makeHarness(t, { gitRunner: (a) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${cand}\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
    writeFileSync(join(cand, "gitdir"), `${join(realpathSync(symlinked.ws), ".git")}\n`);
    writeFileSync(join(symlinked.ws, ".git"), `gitdir: ${cand}\n`);
    return symlinked;
  };
  const symlinked = symlinkedHeadFixture(true);
  assert.deepEqual(await symlinked.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "symlinked HEAD must not admit an out-of-root gitdir even with reciprocal binding");
  assert.ok(!symlinked.gitRuns.some((a) => a[1] === "--file"));
  assert.equal((await symlinkedHeadFixture(false).dispatcher.call({ git: { op: "status" } })).outcome, "done", "regular HEAD with reciprocal binding admitted (control)");
  // F-8: a second trailing newline in rev-parse output fails closed.
  const dbl = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "rev-parse --absolute-git-dir": { exitCode: 0, stdout: "/tmp/x/.git\n\n", stderr: "" }, status: { exitCode: 0, stdout: "" } }) });
  assert.deepEqual(await dbl.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "double newline gitdir refused");
});

void test("git round-3 findings: shared main-config scan, broken config.worktree symlink, empty-local main config, embedded IPv4 leading zeros (F-3/F-4/F-5/F-7)", async (t) => {
  const emptyLocalRunner = fakeRunner({
    "config --local --list": { exitCode: 0, stdout: "" },
    "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal\n" },
    "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" },
    status: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" },
  });
  // F-4: a broken symlink at .git/config.worktree must fail closed, not skip the scan.
  const broken = makeHarness(t, { gitRunner: emptyLocalRunner });
  mkdirSync(join(broken.ws, ".git"), { recursive: true });
  symlinkSync(join(broken.ws, ".git", "missing-target"), join(broken.ws, ".git", "config.worktree"));
  assert.deepEqual(await broken.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "broken config.worktree symlink refused");
  assert.ok(!broken.gitRuns.some((argv) => argv[0] === "status"), "no op argv ran for a broken config.worktree symlink");
  // F-9: an empty local listing no longer skips a present main config, so
  // an oversized .git/config fails closed instead of passing through.
  const oversizedMain = makeHarness(t, { gitRunner: emptyLocalRunner });
  mkdirSync(join(oversizedMain.ws, ".git"), { recursive: true });
  writeFileSync(join(oversizedMain.ws, ".git", "config.worktree"), "[core]\n\tbare = false\n");
  writeFileSync(join(oversizedMain.ws, ".git", "config"), "x".repeat(17_000_000));
  assert.deepEqual(await oversizedMain.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "present oversized main config scanned in the empty path");
  assert.ok(!oversizedMain.gitRuns.some((argv) => argv[0] === "status"));
  // F-5: a leading-zero octet in an embedded-IPv4 allowlist entry never matches the hex remote.
  const leadingZero = makeHarness(t, {
    policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["2001:db8::203.0.113.09"] } },
    gitRunner: fakeRunner({
      "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=ssh://git@[2001:db8::cb00:7109]/swcstudiospace/agent-realm.git\n" },
      status: { exitCode: 0, stdout: "## main\n" },
    }),
  });
  assert.deepEqual(await leadingZero.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "leading-zero embedded octet refused");
  // F-7: a single-segment scheme submodule URL is refused.
  const singleSegment = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.evil.url=https://github.com/a\n" }, status: { exitCode: 0, stdout: "## main\n" } }),
  });
  assert.deepEqual(await singleSegment.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "single-segment submodule URL refused");
});

void test("git round-4 findings: continuation/CR lines, exact segment and host caps, bounded commondir, empty-path main scan, literal subsection backslash (F-3/F-4/F-5/F-7/F-9/F-10/F-12)", async (t) => {
  const withWorktree = (text: string, policy: Policy = NETWORK_POLICY) => {
    const h = makeHarness(t, { policy, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    mkdirSync(join(h.ws, ".git"), { recursive: true });
    writeFileSync(join(h.ws, ".git", "config.worktree"), text);
    return h;
  };
  assert.equal((await withWorktree("[core]\r\tbare = fal\\\rse\r").dispatcher.call({ git: { op: "status" } })).outcome, "done", "bare CR endings plus continuation join to a benign value");
  assert.deepEqual(await withWorktree('[filter "x"]\n\tsmudge = evil\\\n %f\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "continued hostile value judged whole");
  assert.deepEqual(await withWorktree('[submodule "\\-evil"]\n\turl = https://github.com/swcstudiospace/agent-realm.git\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "only quote/backslash unescape in subsections, as git: \\-evil keeps a leading backslash and is refused as a traversal-shaped name");
  for (const listing of ["submodule.evil.url=https://github.com/a/b/c\n", `submodule.evil.url=https://${"a".repeat(250)}.com/swcstudiospace/agent-realm.git\n`]) {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
  const emptyRunner = fakeRunner({ "config --local --list": { exitCode: 0, stdout: "" }, "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal\n" }, status: { exitCode: 128, stdout: "", stderr: "fatal\n" } });
  const smuggled = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: emptyRunner });
  mkdirSync(join(smuggled.ws, ".git"), { recursive: true });
  writeFileSync(join(smuggled.ws, ".git", "config"), '[submodule "x.active=y"]\n\turl = https://evil.example/owner/repo.git\n');
  assert.deepEqual(await smuggled.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "present main config scanned in the empty path (F-9)");
  const dangling = makeHarness(t, { gitRunner: emptyRunner });
  mkdirSync(join(dangling.ws, ".git"), { recursive: true });
  symlinkSync(join(dangling.ws, ".git", "missing-config"), join(dangling.ws, ".git", "config"));
  assert.deepEqual(await dangling.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "dangling main-config symlink fails closed (F-4)");
  const outsideMain = join(dirname(smuggled.ws), "evil-commondir-main");
  mkdirSync(outsideMain, { recursive: true });
  writeFileSync(join(outsideMain, "config"), "[core]\n\trepositoryformatversion = 0\n");
  const redirect = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${cwd}/.git/worktrees/wt\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const cand = join(realpathSync(redirect.ws), ".git", "worktrees", "wt");
  mkdirSync(cand, { recursive: true });
  writeFileSync(join(cand, "commondir"), `${outsideMain}\n`);
  assert.deepEqual(await redirect.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "in-root candidate commondir outside the root without proof refused (F-10)");
  assert.ok(!redirect.gitRuns.some((a) => a[1] === "--file"));
  const real = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: (argv, cwd) => runHostGit(argv, cwd, process.env) });
  const run = spawnSync("git", ["init", "-b", "main"], { cwd: real.ws, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  writeFileSync(join(real.ws, ".git", "config"), '[submodule "x.active=y"]\n\turl = https://evil.example/owner/repo.git\n');
  assert.deepEqual(await real.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "real git listing shifted by '=' in a subsection, in-process scan catches it");
});

void test("git round-5 findings: in-root commondir proof, quoted/comment continuations, quoted escapes (F-3/F-4/F-5/F-6)", async (t) => {
  const withWorktree = (text: string) => {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    mkdirSync(join(h.ws, ".git"), { recursive: true });
    writeFileSync(join(h.ws, ".git", "config.worktree"), text);
    return h;
  };
  // F-4: continuation in a comment must not hide the next line's hostile key.
  assert.deepEqual(await withWorktree('# benign \\\n[filter "x"]\n\tsmudge = evil %f\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "comment continuation fails closed");
  // F-4: continuation inside quotes fails closed rather than joining.
  assert.deepEqual(await withWorktree('[user]\n\tname = "abc\\\ndef"\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "quoted continuation fails closed");
  // F-5: \n inside quotes stays literal (backslash), so the URL is refused, not trimmed into a benign one.
  assert.deepEqual(await withWorktree('[submodule "ok"]\n\turl = "https://github.com/swcstudiospace/agent-realm.git\\n"\n').dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "quoted \\n is not decoded to a newline");
  // F-3: an in-root commondir without reciprocal HEAD/gitdir proof is refused.
  const planted = makeHarness(t, { gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${cwd}/.git/worktrees/wt\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const cand = join(realpathSync(planted.ws), ".git", "worktrees", "wt");
  mkdirSync(cand, { recursive: true });
  writeFileSync(join(realpathSync(planted.ws), ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(cand, "commondir"), "../..\n");
  assert.deepEqual(await planted.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "in-root commondir without reciprocal proof refused");
  assert.ok(!planted.gitRuns.some((a) => a[0] === "status"), "no op argv ran");
  // F-5: quoted edge whitespace is preserved, so core.worktree padded with
  // quoted spaces is not the bound root git would use verbatim.
  // (withWorktree's harness root is its own ws; build the text from it.)
  const padded = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "core.repositoryformatversion=0\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  mkdirSync(join(padded.ws, ".git"), { recursive: true });
  writeFileSync(join(padded.ws, ".git", "config.worktree"), `[core]\n\tworktree = " ${realpathSync(padded.ws)} "\n`);
  assert.deepEqual(await padded.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "quoted edge whitespace in core.worktree preserved (F-5)");
  // F-3: a present-but-invalid (symlinked) commondir on an in-root candidate
  // must fail closed, not fall through to scanning candidate/config.
  const symlinked = makeHarness(t, { gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${cwd}/.git/worktrees/wt\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const symCand = join(realpathSync(symlinked.ws), ".git", "worktrees", "wt");
  mkdirSync(symCand, { recursive: true });
  writeFileSync(join(realpathSync(symlinked.ws), ".git", "config"), '[submodule "x.active=y"]\n\turl = https://evil.example/owner/repo.git\n');
  const commondirTarget = join(symCand, "target-commondir");
  writeFileSync(commondirTarget, "../..\n");
  symlinkSync(commondirTarget, join(symCand, "commondir"));
  assert.deepEqual(await symlinked.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "present-but-invalid symlinked commondir fails closed (F-3)");
  // F-3: reciprocal binding anchored to a .git *directory* (main-worktree
  // shape) is refused even with a complete planted layout: gitdir naming
  // the directory is not a gitdir: file binding.
  const dirBound = makeHarness(t, { gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${cwd}/.git/worktrees/wt\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const dirMain = join(realpathSync(dirBound.ws), ".git");
  const dirCand = join(dirMain, "worktrees", "wt");
  mkdirSync(join(dirMain, "objects"), { recursive: true });
  mkdirSync(join(dirMain, "refs"), { recursive: true });
  mkdirSync(dirCand, { recursive: true });
  writeFileSync(join(dirMain, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dirMain, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(dirCand, "HEAD"), "ref: refs/heads/wt\n");
  writeFileSync(join(dirCand, "commondir"), "../..\n");
  writeFileSync(join(dirCand, "gitdir"), `${dirMain}\n`);
  assert.deepEqual(await dirBound.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "in-root main with .git directory and no reciprocal .git-file proof refused (F-3)");
});

void test("git round-6 findings: linked fail/empty worktree scan, traversal submodule names, symlinked layout (F-4/F-5/F-6)", async (t) => {
  // F-5: traversal/absolute submodule names refused even with an allowlisted URL.
  for (const listing of ["submodule.../evil.url=https://github.com/swcstudiospace/agent-realm.git\n", "submodule.a/../../evil.url=https://github.com/swcstudiospace/agent-realm.git\n", "submodule./abs.url=https://github.com/swcstudiospace/agent-realm.git\n"]) {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "## main\n" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
  // Linked-worktree fixture anchored at the harness bound root's .git file.
  const linked = (local: { exitCode: number; stdout: string }, worktreeText: string, symlinkedObjects: boolean) => {
    const h = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": local, "rev-parse --absolute-git-dir": { exitCode: 128, stdout: "", stderr: "fatal\n" }, "config --file .git/config.worktree --list": { exitCode: 0, stdout: "" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    const main = join(dirname(h.ws), "round6-main");
    const cand = join(main, "worktrees", "wt");
    mkdirSync(join(main, "refs"), { recursive: true });
    if (symlinkedObjects) {
      const realObjects = join(dirname(h.ws), "round6-real-objects");
      mkdirSync(realObjects, { recursive: true });
      symlinkSync(realObjects, join(main, "objects"));
    } else {
      mkdirSync(join(main, "objects"), { recursive: true });
    }
    mkdirSync(cand, { recursive: true });
    writeFileSync(join(main, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(main, "config"), "[core]\n\trepositoryformatversion = 0\n");
    writeFileSync(join(cand, "HEAD"), "ref: refs/heads/wt\n");
    writeFileSync(join(cand, "commondir"), "../..\n");
    writeFileSync(join(cand, "gitdir"), `${join(realpathSync(h.ws), ".git")}\n`);
    writeFileSync(join(h.ws, ".git"), `gitdir: ${cand}\n`);
    writeFileSync(join(cand, "config.worktree"), worktreeText);
    return h;
  };
  // F-4: failing --local scans the linked gitdir's real config.worktree.
  assert.deepEqual(await linked({ exitCode: 128, stdout: "" }, '[filter "x"]\n\tsmudge = evil %f\n', false).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "linked config.worktree scanned on failing --local (F-4)");
  // F-4: empty listing likewise, and a benign linked config.worktree passes.
  assert.deepEqual(await linked({ exitCode: 0, stdout: "" }, '[filter "x"]\n\tsmudge = evil %f\n', false).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "linked config.worktree scanned on empty listing (F-4)");
  assert.equal((await linked({ exitCode: 0, stdout: "" }, "[core]\n\tbare = false\n", false).dispatcher.call({ git: { op: "status" } })).outcome, "done", "benign linked config.worktree admitted on empty listing");
  // F-6: a genuinely linked worktree with a symlinked objects dir is admitted.
  assert.equal((await linked({ exitCode: 0, stdout: "" }, "[core]\n\tbare = false\n", true).dispatcher.call({ git: { op: "status" } })).outcome, "done", "symlinked objects directory admitted (F-6)");
  // F-6: malformed section header under a benign previous section fails closed.
  assert.deepEqual(await linked({ exitCode: 0, stdout: "" }, '[core]\n\tbare = false\n[filter "x"] garbage\n\tsmudge = evil\n', false).dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "malformed section header fails closed");
  // F-3/F-7/F-9/F-11/F-12 regressions.
  for (const host of ["169.254.169.254", "10.0.0.5", "192.168.1.1", "172.16.0.1", "100.64.0.1", "198.18.0.1", "203.0.113.9"]) {
    const h = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: [host] } }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push origin": { exitCode: 0, stdout: `https://${host}/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), `non-public IPv4 ${host} refused even when allowlisted`);
  }
  const nat64 = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["64:ff9b::a9fe:a9fe"] } }, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=ssh://git@[64:ff9b::a9fe:a9fe]/swcstudiospace/agent-realm.git\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  assert.deepEqual(await nat64.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "NAT64 of IMDS refused");
  for (const flag of ["extensions.worktreeconfig=0x1\n", "extensions.worktreeconfig=enable\n", "extensions.worktreeconfig=t\n"]) {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: `core.repositoryformatversion=0\n${flag}` }, status: { exitCode: 0, stdout: "## main\n" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), flag.trim());
  }
  const encDot = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.evil.url=https://github.com/swcstudiospace/agent%2Erealm.git\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  assert.deepEqual(await encDot.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "encoded-dot remote segment refused");
  const dotEntry = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: ["2001:db8::1."] } }, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
  assert.equal((await dotEntry.dispatcher.call({ git: { op: "status" } })).outcome, "done", "trailing-dot IPv6 allowlist entry matches");
  // F-3 (round 8): case is normalized inside ipv6Groups for every caller,
  // so an uppercase allowlist entry matches a lowercase remote; a
  // bracketed trailing-dot entry matches, while a malformed entry with a
  // missing close bracket or a double trailing dot never matches.
  for (const [hosts, expected, label] of [
    [["[2001:DB8::1]"], "done", "uppercase bracketed IPv6 allowlist entry matches lowercase remote"],
    [["[2001:db8::1.]"], "done", "bracketed trailing-dot IPv6 allowlist entry matches"],
    [["[2001:db8::1"], "refused", "IPv6 allowlist entry missing its close bracket never matches"],
    [["2001:db8::1.."], "refused", "double trailing dot keeps a dot and never matches"],
  ] as const) {
    const h = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...NETWORK_POLICY.gitCredentials!, hosts: [...hosts] } }, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: "submodule.ok.url=ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git\n" }, status: { exitCode: 0, stdout: "## main\n" } }) });
    const outcome = await h.dispatcher.call({ git: { op: "status" } });
    if (expected === "done") {
      assert.equal(outcome.outcome, "done", label);
    } else {
      assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false), label);
    }
  }
  // F-7 (round 7): ':'/backslash/separator-shaped named branch/active refused.
  for (const listing of ["submodule.ok.branch=:evil\n", "submodule.ok.branch=a:b\n", "submodule.ok.active=a\\b\n", "submodule.ok.branch=;evil\n"]) {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
  // F-11 (round 7): candidate canonicalizing outside the root (symlinked
  // worktrees dir) with commondir to an in-root main and no reciprocal
  // .git-file binding is refused; the in-root shortcut no longer admits it.
  const outsideCand = makeHarness(t, { gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${join(realpathSync(cwd), ".git", "worktrees", "wt")}\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const ocRoot = realpathSync(outsideCand.ws);
  const ocMain = join(ocRoot, ".git");
  const ocOutside = join(dirname(outsideCand.ws), "round7-outside-worktrees");
  const ocCand = join(ocOutside, "worktrees", "wt");
  mkdirSync(join(ocMain, "objects"), { recursive: true });
  mkdirSync(join(ocMain, "refs"), { recursive: true });
  mkdirSync(ocCand, { recursive: true });
  symlinkSync(join(ocOutside, "worktrees"), join(ocMain, "worktrees"));
  writeFileSync(join(ocMain, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(ocMain, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(ocCand, "HEAD"), "ref: refs/heads/wt\n");
  writeFileSync(join(ocCand, "commondir"), `${ocMain}\n`);
  assert.deepEqual(await outsideCand.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "outside candidate with in-root main without reciprocal proof refused (F-11)");
  assert.ok(!outsideCand.gitRuns.some((a) => a[0] === "status"), "no op argv ran for outside candidate");
  const oversizedGitFile = makeHarness(t, { gitRunner: fakeRunner({ "config --local --list": { exitCode: 128, stdout: "", stderr: "fatal\n" }, status: { exitCode: 128, stdout: "", stderr: "fatal: not a git repository\n" } }) });
  writeFileSync(join(oversizedGitFile.ws, ".git"), `gitdir: ${"x".repeat(9000)}\n`);
  assert.deepEqual(await oversizedGitFile.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "oversized .git file fails closed, never skips the scans (F-6)");
});

void test("git round-7 findings: planted in-root commondir and percent-encoded hosts refused (F-3/F-4)", async (t) => {
  const planted = makeHarness(t, { gitRunner: (a, cwd) => a.join(" ") === "rev-parse --absolute-git-dir" ? Promise.resolve({ exitCode: 0, stdout: `${join(realpathSync(cwd), "fake-main", "worktrees", "wt")}\n`, stderr: "" }) : a.join(" ") === "config --local --list" ? Promise.resolve({ exitCode: 0, stdout: "core.repositoryformatversion=0\n", stderr: "" }) : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) });
  const fakeMain = join(realpathSync(planted.ws), "fake-main");
  const cand = join(fakeMain, "worktrees", "wt");
  mkdirSync(join(fakeMain, "objects"), { recursive: true });
  mkdirSync(join(fakeMain, "refs"), { recursive: true });
  mkdirSync(cand, { recursive: true });
  writeFileSync(join(fakeMain, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(fakeMain, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(cand, "HEAD"), "ref: refs/heads/wt\n");
  writeFileSync(join(cand, "commondir"), `${fakeMain}\n`);
  assert.deepEqual(await planted.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), "planted in-root commondir without reciprocal proof refused");
  assert.ok(!planted.gitRuns.some((a) => a[0] === "status"), "no op argv ran for planted in-root commondir");
  for (const listing of ["submodule.ok.url=ssh://git@%67ithub.com/swcstudiospace/agent-realm.git\n", "submodule.ok.url=git@git%2Dhub.com:swcstudiospace/agent-realm.git\n", "submodule.ok.url=https://github%252ecom/swcstudiospace/agent-realm.git\n"]) {
    const h = makeHarness(t, { policy: NETWORK_POLICY, gitRunner: fakeRunner({ "config --local --list": { exitCode: 0, stdout: listing }, status: { exitCode: 0, stdout: "## main\n" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "status" } }), refusal("git", "POLICY_DENIED", false), listing.trim());
  }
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
