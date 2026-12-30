// The host git runner against real repositories: the workspace's own git configuration is never in force, and git
// stays on the bound root's repository.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { runHostGit, runHostGitArchive, runHostGitResolve } from "../../src/daemon/git-broker-host.js";

const ENV = { PATH: process.env["PATH"] };

// The daemon's state directory, apart from every repository below.
const STATE = mkdtempSync(join(tmpdir(), "realm-isolated-state-"));
after(() => {
  rmSync(STATE, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function scratch(t: TestContext): { readonly base: string; readonly repo: string } {
  const base = mkdtempSync(join(tmpdir(), "realm-isolated-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const repo = join(base, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "doc.txt"), "one\n");
  git(repo, "add", "doc.txt");
  git(repo, "commit", "-q", "-m", "first");
  return { base, repo };
}

const denied = (error: unknown): boolean => error instanceof RealmError && error.code === "POLICY_DENIED";

void test("workspace-configured filter and textconv programs never run", async (t) => {
  const { base, repo } = scratch(t);
  const marker = join(base, "ran");
  const program = `touch ${marker}; cat`;
  git(repo, "config", "filter.x.clean", program);
  git(repo, "config", "filter.x.smudge", program);
  git(repo, "config", "diff.a=b.textconv", program);
  writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=x diff=a=b\n");
  writeFileSync(join(repo, "doc.txt"), "two\n");
  for (const argv of [["status"], ["diff", "--no-ext-diff"], ["add", "--", "doc.txt"]]) {
    await runHostGit(argv, repo, ENV, STATE);
  }
  await assert.rejects(runHostGitArchive("HEAD", repo, ENV, STATE));
  // Without the filter, which stops git early, diff reaches the textconv attribute.
  writeFileSync(join(repo, ".git", "info", "attributes"), "* diff=a=b\n");
  assert.equal((await runHostGit(["diff", "--no-ext-diff"], repo, ENV, STATE)).exitCode, 0);
  await runHostGitArchive("HEAD", repo, ENV, STATE);
  assert.equal(existsSync(marker), false);
});

void test("content a workspace filter should transform is never stored unfiltered", async (t) => {
  const { repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  git(repo, "config", "filter.git-crypt.clean", "git-crypt clean");
  writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt filter=git-crypt\n");
  writeFileSync(join(repo, "doc.txt"), "secret\n");
  const head = git(repo, "rev-parse", "HEAD");
  const index = git(repo, "ls-files", "-s");
  assert.notEqual((await runHostGit(["add", "--", "doc.txt"], repo, ENV, STATE)).exitCode, 0);
  assert.notEqual((await runHostGit(["commit", "-a", "-m", "leak"], repo, ENV, STATE)).exitCode, 0);
  assert.equal(git(repo, "ls-files", "-s"), index);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
});

void test("workspace settings the generated config would silently drop are refused", async (t) => {
  const { base, repo } = scratch(t);
  for (const [key, value] of [["include.path", join(base, "extra")], [`includeIf.gitdir:${base}/.path`, join(base, "extra")], ["extensions.worktreeConfig", "true"], ["commit.gpgsign", "yes"]] as const) {
    git(repo, "config", key, value);
    await assert.rejects(runHostGit(["status"], repo, ENV, STATE), denied, key);
    git(repo, "config", "--unset", key);
  }
  git(repo, "config", "commit.gpgsign", "false");
  assert.equal((await runHostGit(["status"], repo, ENV, STATE)).exitCode, 0);
});

void test("only data keys of the workspace configuration are in force", async (t) => {
  const { repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "remote.origin.url", "https://github.com/o/r.git");
  git(repo, "config", "http.proxy", "http://proxy.invalid:1");
  git(repo, "config", "url.https://elsewhere.invalid/.insteadOf", "https://github.com/");
  assert.equal((await runHostGit(["config", "user.name"], repo, ENV, STATE)).stdout, "Workspace User\n");
  assert.equal((await runHostGit(["config", "http.proxy"], repo, ENV, STATE)).exitCode, 1);
  assert.equal((await runHostGit(["remote", "get-url", "--all", "origin"], repo, ENV, STATE)).stdout, "https://github.com/o/r.git\n");
});

void test("a commit moves the workspace's own branch", async (t) => {
  const { repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  writeFileSync(join(repo, "doc.txt"), "two\n");
  assert.equal((await runHostGit(["commit", "-a", "-m", "second"], repo, ENV, STATE)).exitCode, 0);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "second\n");
});

void test("a linked worktree of an outside repository works; a bare gitdir pointer does not", async (t) => {
  const { base, repo } = scratch(t);
  const tree = join(base, "tree");
  git(repo, "worktree", "add", "-q", "-b", "side", tree);
  const status = await runHostGit(["status", "--porcelain=v2", "--branch"], tree, ENV, STATE);
  assert.match(status.stdout, /branch\.head side/);
  const other = join(base, "other");
  mkdirSync(other);
  writeFileSync(join(other, ".git"), `gitdir: ${join(repo, ".git")}\n`);
  await assert.rejects(runHostGit(["log"], other, ENV, STATE), denied);
});

void test("a linked worktree registered under another path to its .git works; a copy of the pointer does not", async (t) => {
  const { base, repo } = scratch(t);
  const tree = join(base, "tree");
  git(repo, "worktree", "add", "-q", "-b", "side", tree);
  // A hard link stands in for a bind mount, which needs privileges: realpath unifies neither.
  const alias = join(base, "alias");
  mkdirSync(alias);
  linkSync(join(tree, ".git"), join(alias, ".git"));
  writeFileSync(join(repo, ".git", "worktrees", "tree", "gitdir"), `${join(alias, ".git")}\n`);
  const status = await runHostGit(["status", "--porcelain=v2", "--branch"], tree, ENV, STATE);
  assert.match(status.stdout, /branch\.head side/);
  const copy = join(base, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, ".git"), readFileSync(join(tree, ".git")));
  await assert.rejects(runHostGit(["log"], copy, ENV, STATE), denied);
});

void test("discovery never leaves the bound root", async (t) => {
  const { repo } = scratch(t);
  const nested = join(repo, "nested");
  mkdirSync(nested);
  const outcome = await runHostGit(["log"], nested, ENV, STATE);
  assert.equal(outcome.exitCode, 128);
  assert.match(outcome.stderr, /not a git repository/);
});

void test("object alternates and linked repository files are refused", async (t) => {
  const { base, repo } = scratch(t);
  const alternates = join(repo, ".git", "objects", "info", "alternates");
  writeFileSync(alternates, `${base}\n`);
  await assert.rejects(runHostGit(["status"], repo, ENV, STATE), denied);
  rmSync(alternates);
  const outside = join(base, "outside");
  writeFileSync(outside, "keep\n");
  mkdirSync(join(repo, ".git", "logs", "refs"), { recursive: true });
  symlinkSync(outside, join(repo, ".git", "logs", "refs", "linked"));
  await assert.rejects(runHostGit(["status"], repo, ENV, STATE), denied);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});

void test("a symlinked info/attributes and a symlinked worktree index are refused (F-17/F-8)", async (t) => {
  const { base, repo } = scratch(t);
  const outside = join(base, "outside-attrs");
  writeFileSync(outside, "* filter=x\n");
  rmSync(join(repo, ".git", "info", "attributes"), { force: true });
  symlinkSync(outside, join(repo, ".git", "info", "attributes"));
  await assert.rejects(runHostGit(["status"], repo, ENV, STATE), denied);
  rmSync(join(repo, ".git", "info", "attributes"));
  const tree = join(base, "tree2");
  git(repo, "worktree", "add", "-q", "-b", "side2", tree);
  const gitDir = join(repo, ".git", "worktrees", "tree2");
  rmSync(join(gitDir, "index"), { force: true });
  symlinkSync(outside, join(gitDir, "index"));
  await assert.rejects(runHostGit(["status"], tree, ENV, STATE), denied);
});

// A gitlink "sub" in the index whose own, workspace-writable configuration names a clean filter that leaves a marker.
function hostileSubmodule(base: string, repo: string): string {
  const marker = join(base, "submodule-ran");
  const sub = join(repo, "sub");
  mkdirSync(sub);
  git(sub, "init", "-q", "-b", "main");
  writeFileSync(join(sub, "f.txt"), "one\n");
  git(sub, "add", "f.txt");
  git(sub, "commit", "-q", "-m", "sub");
  git(repo, "add", "sub");
  git(repo, "commit", "-q", "-m", "link");
  git(sub, "config", "filter.x.clean", `touch ${marker}; cat`);
  writeFileSync(join(sub, ".git", "info", "attributes"), "* filter=x\n");
  // Same size, new content: the submodule's status has to run the filter to know whether it is dirty.
  writeFileSync(join(sub, "f.txt"), "two\n");
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  return marker;
}

void test("add never runs a submodule's configured programs", async (t) => {
  const { base, repo } = scratch(t);
  const marker = hostileSubmodule(base, repo);
  await runHostGit(["--literal-pathspecs", "add", "--", "sub"], repo, ENV, STATE);
  await runHostGit(["--literal-pathspecs", "add", "--", "."], repo, ENV, STATE);
  assert.equal(existsSync(marker), false);
});

void test("commit and checkout never run a submodule's configured programs, whatever .gitmodules says", async (t) => {
  const { base, repo } = scratch(t);
  const marker = hostileSubmodule(base, repo);
  git(repo, "branch", "side");
  writeFileSync(join(repo, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
  writeFileSync(join(repo, "doc.txt"), "two\n");
  git(repo, "add", "doc.txt");
  await runHostGit(["commit", "-m", "second"], repo, ENV, STATE);
  await runHostGit(["checkout", "side"], repo, ENV, STATE);
  assert.equal(existsSync(marker), false);
});

void test("a symlink git writes through cannot leave the bound root", async (t) => {
  const { base, repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  const outside = join(base, "outside");
  writeFileSync(outside, "keep\n");
  rmSync(join(repo, ".git", "COMMIT_EDITMSG"));
  symlinkSync(outside, join(repo, ".git", "COMMIT_EDITMSG"));
  writeFileSync(join(repo, "doc.txt"), "two\n");
  assert.notEqual((await runHostGit(["commit", "-a", "-m", "second"], repo, ENV, STATE)).exitCode, 0);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});

// An environment whose first git call after the daemon's repository checks runs `script` first: the host configuration
// listing, which is that call when the repository has no config file. The wrapper then removes itself.
function swapAfterChecks(base: string, repo: string, script: string): { readonly PATH: string; readonly HOME: string } {
  const bin = join(base, "bin");
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\nrm -f "$0"\nexec ${real} "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(base, ".gitconfig"), "[user]\n\tname = Workspace User\n\temail = w@example.org\n");
  rmSync(join(repo, ".git", "config"));
  return { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: base };
}

void test("a reflog swapped for a symlink after the checks is not written through", async (t) => {
  const { base, repo } = scratch(t);
  const outside = join(base, "outside");
  writeFileSync(outside, "keep\n");
  const reflog = join(repo, ".git", "logs", "refs", "heads", "main");
  const env = swapAfterChecks(base, repo, `ln -sf ${outside} ${reflog}`);
  writeFileSync(join(repo, "doc.txt"), "two\n");
  await runHostGit(["commit", "-a", "-m", "second"], repo, env, STATE);
  assert.equal(existsSync(join(base, "bin", "git")), false, "the swap ran");
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});

void test("a .git swapped for a symlink after the checks reaches no other repository", async (t) => {
  const { base, repo } = scratch(t);
  const other = join(base, "other");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  git(other, "commit", "-q", "--allow-empty", "-m", "private subject");
  const env = swapAfterChecks(base, repo, `mv ${repo}/.git ${repo}/.git-was && ln -s ${other}/.git ${repo}/.git`);
  const outcome = await runHostGit(["log", "--oneline"], repo, env, STATE);
  assert.equal(existsSync(join(base, "bin", "git")), false, "the swap ran");
  assert.notEqual(outcome.exitCode, 0);
  assert.doesNotMatch(outcome.stdout, /private subject/);
});

void test("a symlinked .git is refused", async (t) => {
  const { base, repo } = scratch(t);
  const tree = join(base, "linked");
  mkdirSync(tree);
  symlinkSync(join(repo, ".git"), join(tree, ".git"));
  await assert.rejects(runHostGit(["log"], tree, ENV, STATE), denied);
});

void test("the host's global configuration, its includes and its exclude file stay in force", async (t) => {
  const { base, repo } = scratch(t);
  writeFileSync(join(base, ".gitconfig"), `[include]\n\tpath = ${join(base, "included")}\n`);
  writeFileSync(join(base, "included"), `[user]\n\tname = Included User\n\temail = i@example.org\n[core]\n\texcludesfile = ${join(base, "excludes")}\n`);
  writeFileSync(join(base, "excludes"), "*.log\n");
  const env = { ...ENV, HOME: base };
  writeFileSync(join(repo, "noise.log"), "n\n");
  writeFileSync(join(repo, "doc.txt"), "two\n");
  assert.equal((await runHostGit(["add", "--", "."], repo, env, STATE)).exitCode, 0);
  assert.equal((await runHostGit(["commit", "-m", "second"], repo, env, STATE)).exitCode, 0);
  assert.equal(git(repo, "log", "-1", "--format=%an", "--name-only"), "Included User\n\ndoc.txt\n");
});

void test("a linked worktree commits into its outside repository and fast-forwards", async (t) => {
  const { base, repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  const tree = join(base, "tree");
  git(repo, "worktree", "add", "-q", "-b", "side", tree);
  writeFileSync(join(tree, "doc.txt"), "side\n");
  const committed = await runHostGit(["commit", "-a", "-m", "on side"], tree, ENV, STATE);
  assert.equal(committed.exitCode, 0, committed.stderr);
  assert.equal(git(repo, "log", "-1", "--format=%s", "side"), "on side\n");
  const merged = await runHostGit(["merge", "--ff-only", "main"], tree, ENV, STATE);
  assert.equal(merged.exitCode, 0, merged.stderr);
});

void test("a symlink anywhere below objects/ is refused", async (t) => {
  const { base, repo } = scratch(t);
  const secret = join(base, "secret");
  writeFileSync(secret, "keep\n");
  for (const parts of [["info", "commit-graphs"], ["pack"]]) {
    const directory = join(repo, ".git", "objects", ...parts);
    mkdirSync(directory, { recursive: true });
    const link = join(directory, "planted");
    symlinkSync(secret, link);
    await assert.rejects(runHostGit(["status"], repo, ENV, STATE), denied, parts.join("/"));
    rmSync(link);
  }
});

void test("a failed push reports a fixed line, never git's own stderr", async (t) => {
  const { repo } = scratch(t);
  const commit = git(repo, "rev-parse", "HEAD").trim();
  const argv = ["push", "--no-recurse-submodules", "https://127.0.0.1:1/o/r.git", `${commit}:refs/heads/main`];
  const unreachable = await runHostGit(argv, repo, ENV, STATE);
  assert.notEqual(unreachable.exitCode, 0);
  assert.equal(unreachable.stderr, "git: could not reach the remote\n");
  // git quotes a line it cannot parse: a repository file swapped for a host secret must not come back.
  writeFileSync(join(repo, ".git", "shallow"), "host-secret-line\n");
  const unparsed = await runHostGit(argv, repo, ENV, STATE);
  assert.notEqual(unparsed.exitCode, 0);
  assert.doesNotMatch(`${unparsed.stdout}${unparsed.stderr}`, /host-secret-line/);
});

void test("a relative or empty PATH entry never runs a program planted in the workspace", async (t) => {
  const { repo } = scratch(t);
  // Resolved before the plant exists: this helper searches the runner's own PATH, which may hold "." (Bazel's does).
  const commit = git(repo, "rev-parse", "HEAD").trim();
  // Inside the root, where a program run under the git confinement could still write.
  const marker = join(repo, "ran");
  writeFileSync(join(repo, "git"), `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(join(repo, "git"), 0o755);
  const argv = ["push", "--no-recurse-submodules", "https://127.0.0.1:1/o/r.git", `${commit}:refs/heads/main`];
  for (const prefix of [".", ""]) {
    const outcome = await runHostGit(argv, repo, { PATH: `${prefix}:${process.env["PATH"] ?? ""}` }, STATE);
    assert.equal(outcome.stderr, "git: could not reach the remote\n", `PATH entry "${prefix}"`);
  }
  assert.equal(existsSync(marker), false);
});

void test("a root below a directory named worktrees cannot claim its grandparent as the repository", async (t) => {
  const { base } = scratch(t);
  const root = join(base, "worktrees", "project");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, ".git"), "gitdir: .\n");
  writeFileSync(join(root, "commondir"), "../..\n");
  writeFileSync(join(root, "gitdir"), `${join(root, ".git")}\n`);
  await assert.rejects(runHostGit(["log"], root, ENV, STATE), denied);
  assert.equal(existsSync(join(base, "logs")), false, "nothing was written above the root");
});

void test("the git view is made in the daemon's state directory, which must be apart from the repository", async (t) => {
  const { base, repo } = scratch(t);
  const seen = join(base, "seen");
  const env = swapAfterChecks(base, repo, `printf %s "$GIT_COMMON_DIR" > ${seen}`);
  assert.equal((await runHostGit(["log", "--oneline"], repo, env, STATE)).exitCode, 0);
  const views = join(realpathSync(STATE), "git-views");
  assert.ok(readFileSync(seen, "utf8").startsWith(`${views}${sep}`));
  assert.equal(statSync(views).mode & 0o777, 0o700);
  const within = join(repo, "state");
  mkdirSync(within);
  await assert.rejects(runHostGit(["status"], repo, ENV, within), denied);
  await assert.rejects(runHostGit(["status"], repo, ENV, base), denied);
});

void test("a filesystem failure is a typed refusal", async (t) => {
  const { base } = scratch(t);
  const missing = join(base, "missing");
  await assert.rejects(runHostGitResolve("HEAD", missing, ENV, STATE), denied);
  await assert.rejects(runHostGitArchive("HEAD", missing, ENV, STATE), denied);
});
