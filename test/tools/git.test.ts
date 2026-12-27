import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runHostGit } from "../../src/daemon/git-broker-host.js";
import type { GitCredentialsPolicy, Policy } from "../../src/contract/validate.js";
import { createEventBus } from "../../src/core/events.js";
import { makeRealmError } from "../../src/core/errors.js";
import { RealmStateMachine } from "../../src/core/state-machine.js";
import { executeGitCall, gitClassOf, type GitRunner } from "../../src/tools/git.js";
import { ADVISORY, makeHarness, refusal, type Harness } from "../support/fake-tools.js";

type ToolDeps = Parameters<typeof executeGitCall>[0];

// The daemon-side git tool (P-SPE-26, ruling B): argv construction from structured params,
// per-op field discipline, the network allowlist, and one real-git round trip through the
// production runner against a scratch repo. The fake runner records every argv it is asked
// to run, so a refusal's proof is the argv that never reached it.

const CREDENTIALS: GitCredentialsPolicy = {
  enabled: true,
  source: "gh",
  hosts: ["github.com"],
  repos: ["swcstudiospace/agent-realm"],
  ttlSeconds: 60,
};

const NETWORK_POLICY: Policy = { ...ADVISORY, gitCredentials: CREDENTIALS };

const HEAD_COMMIT = "a".repeat(40);
const HEAD_QUERY = "rev-parse --verify refs/heads/feat/x^{commit}";

type Canned = { readonly exitCode: number; readonly stdout: string; readonly stderr?: string };

// Canned outcomes keyed by the whole argv, else by its first word; anything else succeeds with no output.
function fakeRunner(responses: Readonly<Record<string, Canned>>): GitRunner {
  const all: Readonly<Record<string, Canned>> = { [HEAD_QUERY]: { exitCode: 0, stdout: `${HEAD_COMMIT}\n` }, ...responses };
  return (argv) => {
    const found = all[argv.join(" ")] ?? all[argv[0] ?? ""];
    return Promise.resolve({ exitCode: found?.exitCode ?? 0, stdout: found?.stdout ?? "", stderr: found?.stderr ?? "" });
  };
}

// The status of one push whose origin is url, under the given allowlisted hosts.
function pushWith(t: Parameters<typeof makeHarness>[0], hosts: string[], url: string): Harness {
  return makeHarness(t, {
    policy: { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts } },
    gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `${url}\n` } }),
  });
}

void test("git status runs its constructed argv between the audit pair", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({ status: { exitCode: 0, stdout: "## main\n" } }) });
  const outcome = await h.dispatcher.call({ git: { op: "status" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.exitCode, 0);
  assert.equal(outcome.value.output, "## main\n");
  assert.deepEqual(h.gitRuns, [["status", "--porcelain=v2", "--branch", "--ignore-submodules=dirty"]]);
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
  const h = makeHarness(t, { gitRunner: fakeRunner({ "--literal-pathspecs": { exitCode: 0, stdout: "doc.txt\0" } }) });
  await h.dispatcher.call({ git: { op: "diff", staged: true, path: "doc.txt" } });
  await h.dispatcher.call({ git: { op: "log", limit: 3 } });
  await h.dispatcher.call({ git: { op: "branch_create", name: "feat/x", from: "main" } });
  await h.dispatcher.call({ git: { op: "checkout", name: "feat/x" } });
  await h.dispatcher.call({ git: { op: "add", paths: ["./doc.txt", "sub"] } });
  await h.dispatcher.call({ git: { op: "commit", message: "a change", paths: ["./doc.txt"] } });
  await h.dispatcher.call({ git: { op: "commit", message: "all of it" } });
  const flags = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=dirty", "--cached"];
  const staged = ["--literal-pathspecs", "diff", "--cached", "--name-only", "--no-renames", "-z", "--"];
  assert.deepEqual(h.gitRuns, [
    ["--literal-pathspecs", "diff", ...flags, "--name-only", "-z", "--", "doc.txt"],
    ["--literal-pathspecs", "diff", ...flags, "--", "doc.txt"],
    ["log", "--oneline", "-3"],
    ["branch", "feat/x", "main"],
    ["checkout", "feat/x"],
    ["--literal-pathspecs", "ls-files", "-z", "--modified", "--deleted", "--others", "--exclude-standard", "--", "doc.txt", "sub"],
    ["--literal-pathspecs", "add", "--", "doc.txt", "sub"],
    [...staged, "doc.txt"],
    ["--literal-pathspecs", "ls-files", "-z", "--modified", "--deleted", "--", "doc.txt"],
    ["--literal-pathspecs", "commit", "-m", "a change", "--", "doc.txt"],
    staged,
    ["--literal-pathspecs", "commit", "-m", "all of it"],
  ]);
});

void test("git diff names only the changed paths a read would admit", async (t) => {
  // F-18: the listing and the diff are distinguished by argv (--name-only),
  // and the final value must be the diff output, not the listing verbatim.
  const runner: GitRunner = (argv) =>
    Promise.resolve(
      argv.includes("--name-only")
        ? { exitCode: 0, stdout: ".env\0doc.txt\0keys/server.pem\0", stderr: "" }
        : { exitCode: 0, stdout: "diff --git a/doc.txt b/doc.txt\n+changed\n", stderr: "" },
    );
  const h = makeHarness(t, { gitRunner: runner });
  const outcome = await h.dispatcher.call({ git: { op: "diff" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.output, "diff --git a/doc.txt b/doc.txt\n+changed\n");
  const listed = h.gitRuns[0] ?? [];
  assert.ok(listed.includes("--literal-pathspecs"), "the listing itself uses literal pathspecs (F-6)");
  const diffed = h.gitRuns.at(-1) ?? [];
  assert.deepEqual(diffed.slice(diffed.indexOf("--") + 1), ["doc.txt"]);
});

void test("git refuses a named credential path and pathspec magic", async (t) => {
  const h = makeHarness(t, { gitRunner: fakeRunner({}) });
  for (const raw of [{ git: { op: "diff", path: ".env" } }, { git: { op: "add", paths: ["doc.txt", "./.env"] } }]) {
    assert.deepEqual(await h.dispatcher.call(raw), refusal("git", "CREDENTIAL_PATH_DENIED", false));
  }
  assert.deepEqual(await h.dispatcher.call({ git: { op: "add", paths: [":(top).env"] } }), refusal("git", "SCHEMA_INVALID", false));
  assert.deepEqual(h.gitRuns, []);
});

void test("git add and commit refuse a credential file the named paths expand to", async (t) => {
  const h: Harness = makeHarness(t, {
    gitRunner: (argv, cwd) => runHostGit(argv, cwd, process.env, h.stateDir),
  });
  const git = (args: string[]): string => {
    const run = spawnSync("git", args, { cwd: h.ws, encoding: "utf8" });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout;
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "realm-test@example.invalid"]);
  git(["config", "user.name", "Realm Test"]);
  writeFileSync(join(h.ws, "doc.txt"), "original");
  writeFileSync(join(h.ws, ".env"), "SECRET=1");
  const denied = refusal("git", "CREDENTIAL_PATH_DENIED", false);

  assert.deepEqual(await h.dispatcher.call({ git: { op: "add", paths: ["."] } }), denied);
  assert.equal(git(["diff", "--cached", "--name-only"]), "", "nothing was staged");

  git(["add", "."]);
  assert.deepEqual(await h.dispatcher.call({ git: { op: "commit", message: "all of it" } }), denied);
  assert.deepEqual(await h.dispatcher.call({ git: { op: "commit", message: "by directory", paths: ["."] } }), denied);
  assert.equal(git(["rev-list", "--all"]), "", "nothing was committed");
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
  assert.deepEqual(h.gitRuns, [], "no refused shape ever reached git");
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

void test("git push sends the current branch's commit to the judged URL only", async (t) => {
  const url = "https://github.com/swcstudiospace/agent-realm.git";
  const h = pushWith(t, ["github.com"], url);
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.branch, "feat/x");
  assert.deepEqual(h.gitRuns, [
    ["symbolic-ref", "--short", "HEAD"],
    ["remote", "get-url", "--push", "--all", "origin"],
    HEAD_QUERY.split(" "),
    ["push", "--no-recurse-submodules", url, `${HEAD_COMMIT}:refs/heads/feat/x`],
    ["update-ref", "refs/remotes/origin/feat/x", HEAD_COMMIT],
  ]);
  assert.equal(h.auditLines()[0]?.["path"], "git push github.com/swcstudiospace/agent-realm");
});

void test("git push reports success when only the tracking-ref update fails (F-12)", async (t) => {
  const url = "https://github.com/swcstudiospace/agent-realm.git";
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --push --all origin": { exitCode: 0, stdout: `${url}\n` },
      "update-ref refs/remotes/origin/feat/x aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": { exitCode: 1, stdout: "", stderr: "cannot lock ref\n" },
    }),
  });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.exitCode, 0, "the push itself succeeded remotely");
});

void test("git push reports success when the tracking-ref update is refused", async (t) => {
  const inner = fakeRunner({
    "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
    "remote get-url --push --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
  });
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: (argv, cwd) => (argv[0] === "update-ref" ? Promise.reject(new Error("runner failed")) : inner(argv, cwd)),
  });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  if (outcome.outcome !== "done" || outcome.tool !== "git") {
    assert.fail("expected a done git outcome");
  }
  assert.equal(outcome.value.exitCode, 0, "the push itself succeeded remotely");
});

void test("git push refuses an origin with more than one push URL", async (t) => {
  const h = pushWith(t, ["github.com"], "https://github.com/swcstudiospace/agent-realm.git\nhttps://github.com/someone/else.git");
  assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false));
  assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"));
});

void test("git push refuses an unlisted repository and never runs the push argv", async (t) => {
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --push --all origin": { exitCode: 0, stdout: "git@github.com:someone/else.git\n" },
    }),
  });
  const outcome = await h.dispatcher.call({ git: { op: "push" } });
  assert.deepEqual(outcome, refusal("git", "POLICY_DENIED", false));
  assert.deepEqual(h.gitRuns, [
    ["symbolic-ref", "--short", "HEAD"],
    ["remote", "get-url", "--push", "--all", "origin"],
  ]);
});

void test("git fetch never recurses, and pull is that fetch and a local fast-forward", async (t) => {
  const h = makeHarness(t, {
    policy: NETWORK_POLICY,
    gitRunner: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
      fetch: { exitCode: 0, stdout: "" },
      merge: { exitCode: 0, stdout: "" },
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
  const fetch = ["fetch", "--no-recurse-submodules", "https://github.com/swcstudiospace/agent-realm.git", "+refs/heads/feat/x:refs/remotes/origin/feat/x"];
  assert.deepEqual(h.gitRuns.filter((argv) => argv[0] === "fetch" || argv[0] === "merge"), [fetch, fetch, ["merge", "--ff-only", "refs/remotes/origin/feat/x"]]);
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
      "remote get-url --all origin": { exitCode: 0, stdout: "/local/path/repo\n" },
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
        "remote get-url --push --all origin": { exitCode: 0, stdout: `${url}\n` },
        push: { exitCode: 0, stdout: "" },
      }),
    });
    const outcome = await h.dispatcher.call({ git: { op: "push" } });
    if (outcome.outcome !== "done" || outcome.tool !== "git") {
      assert.fail(`expected a done push for ${url}`);
    }
    assert.equal(outcome.value.branch, "feat/x");
    assert.deepEqual(h.gitRuns.find((argv) => argv[0] === "push"), ["push", "--no-recurse-submodules", url, `${HEAD_COMMIT}:refs/heads/feat/x`]);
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
        "remote get-url --push --all origin": { exitCode: 0, stdout: `${url}\n` },
        "remote get-url --all origin": { exitCode: 0, stdout: `${url}\n` },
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

void test("git network ops refuse loopback/link-local/mapped IPv6 and loopback names even when allowlisted (F-3/F-8)", async (t) => {
  const loopPolicy: Policy = { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts: ["[::1]", "[::]", "[:]", "[:::]", "[1:]", "[1::]", "[1:::]", "[1::2]", "[fe80::1]", "[::ffff:0:0]", "[0:0:0:0:0:0:0:1]", "[1::2:]", "localhost", "127.0.0.1"] } };
  for (const url of ["ssh://git@[::1]/swcstudiospace/agent-realm.git", "git@[::1]:swcstudiospace/agent-realm.git", "ssh://git@[fe80::1]/swcstudiospace/agent-realm.git", "ssh://git@[febf::1]/swcstudiospace/agent-realm.git", "ssh://git@[fe80:0:0:0:0:0:0:1]/swcstudiospace/agent-realm.git", "ssh://git@[::ffff:0:0]/swcstudiospace/agent-realm.git", "ssh://git@[::ffff:7f00:1]/swcstudiospace/agent-realm.git", "ssh://git@[0:0:0:0:0:0:0:1]/swcstudiospace/agent-realm.git", "ssh://git@[1::2:]/swcstudiospace/agent-realm.git", "ssh://git@[1:::2]/swcstudiospace/agent-realm.git", "ssh://git@[::]/swcstudiospace/agent-realm.git", "ssh://git@[:]/swcstudiospace/agent-realm.git", "git@[:]:swcstudiospace/agent-realm.git", "ssh://git@[:::]/swcstudiospace/agent-realm.git", "git@[:::]:swcstudiospace/agent-realm.git", "ssh://git@[1:]/swcstudiospace/agent-realm.git", "ssh://git@[1:::]/swcstudiospace/agent-realm.git", "ssh://git@localhost/swcstudiospace/agent-realm.git", "ssh://git@127.0.0.1/swcstudiospace/agent-realm.git"]) {
    const h = makeHarness(t, { policy: loopPolicy, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `${url}\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), url);
  }
  // F-3: a single ':' or a ':::' run in an allowlist entry must not denote the
  // valid groups empty-group filtering would mask it as (1::: as 1::, 1:::2 as
  // 1::2); the remote side above pins the same spellings in the URL.
  for (const [allowHost, urlHost] of [["1:::", "1::"], ["1:::2", "1::2"]] as const) {
    const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts: [`[${allowHost}]`] } };
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `ssh://git@[${urlHost}]/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), `[${allowHost}] must not allowlist [${urlHost}]`);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), `[${allowHost}] must not allowlist [${urlHost}]`);
  }
  // Just outside fe80::/10 (fe7f below, fec0 above) is not link-local.
  for (const host of ["fe7f::1", "fec0::1"]) {
    const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts: [`[${host}]`] } };
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `ssh://git@[${host}]/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.equal((await h.dispatcher.call({ git: { op: "push" } })).outcome, "done", host);
  }
});

void test("git embedded-IPv4 IPv6 spellings fold on both sides and refused groups never match (F-3)", async (t) => {
  // A public embedded spelling on the remote folds to the hex groups an
  // allowlist entry (either spelling) denotes.
  assert.equal((await pushWith(t, ["2001:db8::cb00:7109"], "ssh://git@[2001:db8::203.0.113.9]/swcstudiospace/agent-realm.git").dispatcher.call({ git: { op: "push" } })).outcome, "done", "embedded-IPv4 remote matches hex allowlist entry");
  assert.equal((await pushWith(t, ["2001:db8::203.0.113.9"], "ssh://git@[2001:db8::203.0.113.9]/swcstudiospace/agent-realm.git").dispatcher.call({ git: { op: "push" } })).outcome, "done", "embedded-IPv4 remote matches embedded allowlist entry");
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
    const h = pushWith(t, [...hosts], url);
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"), url);
  }
});

void test("git allowlist entries are not percent-decoded into a different host or repo (F-5)", async (t) => {
  for (const credentials of [
    { ...CREDENTIALS, hosts: ["github%2Ecom"] },
    { ...CREDENTIALS, repos: ["swcstudiospace%2fagent-realm"] },
  ]) {
    const h = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: credentials }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false));
    assert.ok(!h.gitRuns.some((argv) => argv[0] === "push"));
  }
});

void test("git refuses non-canonical numeric loopback hosts even when allowlisted (F-4)", async (t) => {
  const hosts = ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0x7f.0.0.1", "127.0.1", "0", "4294967296", "6425673729", "0.1.2.3", "999.1.1.1"];
  const p: Policy = { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts } };
  for (const host of hosts) {
    const h = makeHarness(t, { policy: p, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `ssh://git@${host}/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await h.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), host);
    assert.ok(!h.gitRuns.some((a) => a[0] === "push"), host);
  }
  const ok = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts: ["93.184.216.34"] } }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: "https://93.184.216.34/swcstudiospace/agent-realm.git\n" }, push: { exitCode: 0, stdout: "" } }) });
  assert.equal((await ok.dispatcher.call({ git: { op: "push" } })).outcome, "done", "canonical public IPv4 admitted");
  // F-15: a bare number below 2^24 reads under inet_aton as 0.b.c.d (the
  // non-public 0/8 range), so it is refused even when allowlisted.
  for (const host of ["12345", "65537"]) {
    const numericHost = makeHarness(t, { policy: { ...NETWORK_POLICY, gitCredentials: { ...CREDENTIALS, hosts: [host] } }, gitRunner: fakeRunner({ "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" }, "remote get-url --push --all origin": { exitCode: 0, stdout: `https://${host}/swcstudiospace/agent-realm.git\n` }, push: { exitCode: 0, stdout: "" } }) });
    assert.deepEqual(await numericHost.dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), host);
    assert.ok(!numericHost.gitRuns.some((a) => a[0] === "push"), host);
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
    gitRunner: (argv, cwd) => runHostGit(argv, cwd, process.env, h.stateDir),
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

void test("git normalizes allowlisted remote spellings and refuses decoded separators", async (t) => {
  const host253 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
  const admitted: ReadonlyArray<readonly [string, string]> = [
    ["github.com", "HTTPS://git@GITHUB.COM.:443/swcstudiospace/agent-realm.git"],
    ["github.com", "https://github.com/swcstudiospace/agent%2Drealm.git"],
    ["[2001:db8::1]:2222", "ssh://git@[2001:db8::1]/swcstudiospace/agent-realm.git"],
    ["2001:db8::1", "git@[2001:db8::1]:swcstudiospace/agent-realm.git"],
    [host253, `https://${host253}./swcstudiospace/agent-realm.git`],
  ];
  for (const [host, url] of admitted) {
    assert.equal((await pushWith(t, [host], url).dispatcher.call({ git: { op: "push" } })).outcome, "done", url);
  }
  for (const [host, url] of [
    ["github.com", "https://github.com/swcstudiospace/agent%20realm.git"],
    ["github.com", "https://github.com/swcstudiospace%3Aevil/agent-realm.git"],
    ["github.com", "ssh://git@%67ithub.com/swcstudiospace/agent-realm.git"],
    ["github.com", "https://github.com../swcstudiospace/agent-realm.git"],
    [host253, `https://${host253}e/swcstudiospace/agent-realm.git`],
    ["github.com", "https://github.com:8443/swcstudiospace/agent-realm.git"],
    ["github.com", "ssh://git@github.com:443/swcstudiospace/agent-realm.git"],
    ["[2001:db8::1]:2222", "ssh://git@[2001:db8::1]:2222/swcstudiospace/agent-realm.git"],
  ] as const) {
    assert.deepEqual(await pushWith(t, [host], url).dispatcher.call({ git: { op: "push" } }), refusal("git", "POLICY_DENIED", false), url);
  }
});

// executeGitCall on its own, for the stages the dispatcher's schema and gate keep a tool call away from.
function direct(t: Parameters<typeof makeHarness>[0], overrides: Partial<ToolDeps> = {}): { readonly deps: ToolDeps; readonly runs: string[][] } {
  const h = makeHarness(t);
  const runs: string[][] = [];
  const inner = overrides.runGit ?? fakeRunner({});
  const deps: ToolDeps = {
    boundRoot: h.root,
    policy: NETWORK_POLICY,
    controller: { events: createEventBus(), snapshot: () => h.machine.snapshot(), mutationGate: () => ({ outcome: "proceed" }) },
    audited: (_path, execute) => execute(),
    ...overrides,
    runGit: (argv, cwd) => {
      runs.push([...argv]);
      return inner(argv, cwd);
    },
  };
  return { deps, runs };
}

void test("an op outside the set classifies as the highest mutation tier", () => {
  assert.equal(gitClassOf("rebase"), "network");
  assert.equal(gitClassOf("status"), "read");
  assert.equal(gitClassOf("commit"), "write");
});

void test("git refuses hidden or lock ref components and incomplete add and commit shapes", async (t) => {
  const { deps, runs } = direct(t);
  for (const params of [
    { op: "checkout", name: "feat/.hidden" },
    { op: "checkout", name: "feat.lock/x" },
    { op: "branch_create", name: "ok", from: "main/" },
    { op: "add" },
    { op: "add", paths: [] },
    { op: "commit", message: "m", paths: [] },
    { op: "commit", message: "m".repeat(4_097) },
  ] as const) {
    await assert.rejects(executeGitCall(deps, params), { code: "SCHEMA_INVALID" }, JSON.stringify(params));
  }
  assert.deepEqual(runs, []);
});

void test("git runs only while the realm is active, waiting out connecting", async (t) => {
  const build = (): { readonly machine: RealmStateMachine; readonly deps: ToolDeps; readonly runs: string[][] } => {
    const events = createEventBus();
    const machine = new RealmStateMachine("sess-git", events, () => new Date(0));
    const { deps, runs } = direct(t, { controller: { events, snapshot: () => machine.snapshot(), mutationGate: () => ({ outcome: "proceed" }) } });
    return { machine, deps, runs };
  };

  const unbound = build();
  await assert.rejects(executeGitCall(unbound.deps, { op: "status" }), { code: "REALM_UNBOUND" });
  assert.deepEqual(unbound.runs, []);

  const connecting = build();
  connecting.machine.transition("connecting", "test");
  const waiting = executeGitCall(connecting.deps, { op: "status" });
  assert.deepEqual(connecting.runs, [], "nothing runs while connecting");
  connecting.machine.transition("active", "test");
  assert.equal((await waiting).exitCode, 0);
  assert.equal(connecting.runs.length, 1);

  const stuck = build();
  stuck.machine.transition("connecting", "test");
  await assert.rejects(executeGitCall({ ...stuck.deps, policy: { ...NETWORK_POLICY, toolQueueMs: 1 } }, { op: "status" }), { code: "REALM_NOT_ACTIVE" });
  assert.deepEqual(stuck.runs, []);
});

void test("a refusing mutation gate stops write and network ops but not reads", async (t) => {
  const h = makeHarness(t);
  const { deps, runs } = direct(t, {
    controller: { events: createEventBus(), snapshot: () => h.machine.snapshot(), mutationGate: () => ({ outcome: "refused", code: "REALM_NOT_ACTIVE" }) },
  });
  for (const op of ["add", "fetch"] as const) {
    await assert.rejects(executeGitCall(deps, { op }), { code: "REALM_NOT_ACTIVE" }, op);
  }
  assert.deepEqual(runs, []);
  assert.equal((await executeGitCall(deps, { op: "status" })).exitCode, 0);
});

void test("a runner failure is a typed refusal, and a typed one passes through", async (t) => {
  const raw = direct(t, { runGit: () => Promise.reject(new Error("spawn git ENOENT")) });
  await assert.rejects(executeGitCall(raw.deps, { op: "status" }), { code: "POLICY_DENIED" });
  const typed = direct(t, { runGit: () => Promise.reject(makeRealmError("REALM_STOPPING")) });
  await assert.rejects(executeGitCall(typed.deps, { op: "status" }), { code: "REALM_STOPPING" });
});

void test("a failure of the path scope itself is not taken for an unreadable path", async (t) => {
  const broken = new Error("scope failed");
  const { deps, runs } = direct(t, {
    runGit: fakeRunner({ "--literal-pathspecs": { exitCode: 0, stdout: "doc.txt\0" } }),
    admitPath: () => {
      throw broken;
    },
  });
  await assert.rejects(executeGitCall(deps, { op: "diff" }), broken);
  assert.equal(runs.length, 1, "no content diff ran");
});

void test("git diff leaves out changed files outside the path scope", async (t) => {
  const { deps, runs } = direct(t, {
    runGit: fakeRunner({ "--literal-pathspecs": { exitCode: 0, stdout: "doc.txt\0other/secret.txt\0" } }),
    admitPath: (path) => {
      if (path !== "doc.txt") {
        throw makeRealmError("POLICY_DENIED");
      }
    },
  });
  await executeGitCall(deps, { op: "diff" });
  const diffed = runs.at(-1) ?? [];
  assert.deepEqual(diffed.slice(diffed.indexOf("--") + 1), ["doc.txt"]);
});

void test("git diff reports a failed listing or a failed batch as git's own exit", async (t) => {
  const listing = direct(t, { runGit: fakeRunner({ "--literal-pathspecs": { exitCode: 128, stdout: "", stderr: "fatal: listing\n" } }) });
  const unlisted = await executeGitCall(listing.deps, { op: "diff" });
  assert.equal(unlisted.exitCode, 128);
  assert.match(unlisted.output, /fatal: listing/);
  assert.equal(listing.runs.length, 1);

  const batch = direct(t, {
    runGit: (argv) => Promise.resolve(argv.includes("--name-only") ? { exitCode: 0, stdout: "doc.txt\0", stderr: "" } : { exitCode: 129, stdout: "", stderr: "fatal: batch\n" }),
  });
  const failed = await executeGitCall(batch.deps, { op: "diff" });
  assert.equal(failed.exitCode, 129);
  assert.match(failed.output, /fatal: batch/);
});

void test("git add and commit record nothing when the listing of what they would record fails", async (t) => {
  for (const params of [{ op: "add", paths: ["doc.txt"] }, { op: "commit", message: "m" }] as const) {
    const { deps, runs } = direct(t, { runGit: fakeRunner({ "--literal-pathspecs": { exitCode: 128, stdout: "", stderr: "fatal: index\n" } }) });
    const value = await executeGitCall(deps, params);
    assert.equal(value.exitCode, 128, params.op);
    assert.match(value.output, /fatal: index/);
    assert.equal(runs.length, 1, `${params.op} never ran`);
  }
});

void test("git pull does not merge after a failed fetch", async (t) => {
  const { deps, runs } = direct(t, {
    runGit: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
      fetch: { exitCode: 128, stdout: "", stderr: "fatal: unreachable\n" },
    }),
  });
  assert.equal((await executeGitCall(deps, { op: "pull" })).exitCode, 128);
  assert.ok(!runs.some((argv) => argv[0] === "merge"));
});

void test("git network ops refuse when origin's URL cannot be read", async (t) => {
  const { deps, runs } = direct(t, {
    runGit: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --all origin": { exitCode: 2, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
    }),
  });
  await assert.rejects(executeGitCall(deps, { op: "fetch" }), { code: "POLICY_DENIED" });
  assert.ok(!runs.some((argv) => argv[0] === "fetch"));
});

void test("git push sends nothing unless the branch resolves to a commit id", async (t) => {
  const base = {
    "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
    "remote get-url --push --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
  };
  const missing = direct(t, { runGit: fakeRunner({ ...base, [HEAD_QUERY]: { exitCode: 128, stdout: "", stderr: "fatal: needed a single revision\n" } }) });
  assert.equal((await executeGitCall(missing.deps, { op: "push" })).exitCode, 128);
  const empty = direct(t, { runGit: fakeRunner({ ...base, [HEAD_QUERY]: { exitCode: 0, stdout: "\n" } }) });
  await assert.rejects(executeGitCall(empty.deps, { op: "push" }), { code: "POLICY_DENIED" });
  for (const { runs } of [missing, empty]) {
    assert.ok(!runs.some((argv) => argv[0] === "push"));
  }
});

void test("a rejected push does not move the tracking ref", async (t) => {
  const { deps, runs } = direct(t, {
    runGit: fakeRunner({
      "symbolic-ref --short HEAD": { exitCode: 0, stdout: "feat/x\n" },
      "remote get-url --push --all origin": { exitCode: 0, stdout: "https://github.com/swcstudiospace/agent-realm.git\n" },
      push: { exitCode: 1, stdout: "", stderr: "rejected\n" },
    }),
  });
  assert.equal((await executeGitCall(deps, { op: "push" })).exitCode, 1);
  assert.ok(!runs.some((argv) => argv[0] === "update-ref"));
});

void test("a phase path scope holds git to paths inside it and refuses whole-tree operations", async (t) => {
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
    { git: { op: "checkout", name: "main" } },
    { git: { op: "pull" } },
    { git: { op: "diff", path: "doc.txt" } },
    { git: { op: "add", paths: ["sub/a", "doc.txt"] } },
  ]) {
    assert.deepEqual(await h.dispatcher.call(call), refusal("git", "POLICY_DENIED", false), JSON.stringify(call));
  }
  assert.deepEqual(await h.dispatcher.call({ git: { op: "add", paths: [":!sub/a"] } }), refusal("git", "SCHEMA_INVALID", false));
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
          if (checks > 1) {
            throw makeRealmError("LEASE_STALE_TOKEN");
          }
        },
        remainingMs: () => undefined,
      },
    },
  );
  assert.equal(outcome.outcome === "refused" ? outcome.code : outcome.outcome, "LEASE_STALE_TOKEN");
  assert.deepEqual(
    h.gitRuns,
    [["--literal-pathspecs", "ls-files", "-z", "--modified", "--deleted", "--others", "--exclude-standard", "--", "doc.txt"]],
    "the add never runs",
  );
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
