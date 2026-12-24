// The host git runner against real repositories: the workspace's own git configuration is never in force, and git
// stays on the bound root's repository.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { runHostGit, runHostGitArchive } from "../../src/daemon/git-broker-host.js";

const ENV = { PATH: process.env["PATH"] };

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
    assert.equal((await runHostGit(argv, repo, ENV)).exitCode, 0, argv.join(" "));
  }
  await runHostGitArchive("HEAD", repo, ENV);
  assert.equal(existsSync(marker), false);
});

void test("only data keys of the workspace configuration are in force", async (t) => {
  const { repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "remote.origin.url", "https://github.com/o/r.git");
  git(repo, "config", "http.proxy", "http://proxy.invalid:1");
  git(repo, "config", "url.https://elsewhere.invalid/.insteadOf", "https://github.com/");
  assert.equal((await runHostGit(["config", "user.name"], repo, ENV)).stdout, "Workspace User\n");
  assert.equal((await runHostGit(["config", "http.proxy"], repo, ENV)).exitCode, 1);
  assert.equal((await runHostGit(["remote", "get-url", "--all", "origin"], repo, ENV)).stdout, "https://github.com/o/r.git\n");
});

void test("a commit moves the workspace's own branch", async (t) => {
  const { repo } = scratch(t);
  git(repo, "config", "user.name", "Workspace User");
  git(repo, "config", "user.email", "w@example.org");
  writeFileSync(join(repo, "doc.txt"), "two\n");
  assert.equal((await runHostGit(["commit", "-a", "-m", "second"], repo, ENV)).exitCode, 0);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "second\n");
});

void test("a linked worktree of an outside repository works; a bare gitdir pointer does not", async (t) => {
  const { base, repo } = scratch(t);
  const tree = join(base, "tree");
  git(repo, "worktree", "add", "-q", "-b", "side", tree);
  const status = await runHostGit(["status", "--porcelain=v2", "--branch"], tree, ENV);
  assert.match(status.stdout, /branch\.head side/);
  const other = join(base, "other");
  mkdirSync(other);
  writeFileSync(join(other, ".git"), `gitdir: ${join(repo, ".git")}\n`);
  await assert.rejects(runHostGit(["log"], other, ENV), denied);
});

void test("discovery never leaves the bound root", async (t) => {
  const { repo } = scratch(t);
  const nested = join(repo, "nested");
  mkdirSync(nested);
  const outcome = await runHostGit(["log"], nested, ENV);
  assert.equal(outcome.exitCode, 128);
  assert.match(outcome.stderr, /not a git repository/);
});

void test("object alternates and linked repository files are refused", async (t) => {
  const { base, repo } = scratch(t);
  const alternates = join(repo, ".git", "objects", "info", "alternates");
  writeFileSync(alternates, `${base}\n`);
  await assert.rejects(runHostGit(["status"], repo, ENV), denied);
  rmSync(alternates);
  const outside = join(base, "outside");
  writeFileSync(outside, "keep\n");
  mkdirSync(join(repo, ".git", "logs", "refs"), { recursive: true });
  symlinkSync(outside, join(repo, ".git", "logs", "refs", "linked"));
  await assert.rejects(runHostGit(["status"], repo, ENV), denied);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});

void test("a symlinked info/attributes and a symlinked worktree index are refused (F-17/F-8)", async (t) => {
  const { base, repo } = scratch(t);
  const outside = join(base, "outside-attrs");
  writeFileSync(outside, "* filter=x\n");
  rmSync(join(repo, ".git", "info", "attributes"), { force: true });
  symlinkSync(outside, join(repo, ".git", "info", "attributes"));
  await assert.rejects(runHostGit(["status"], repo, ENV), denied);
  rmSync(join(repo, ".git", "info", "attributes"));
  const tree = join(base, "tree2");
  git(repo, "worktree", "add", "-q", "-b", "side2", tree);
  const gitDir = join(repo, ".git", "worktrees", "tree2");
  rmSync(join(gitDir, "index"), { force: true });
  symlinkSync(outside, join(gitDir, "index"));
  await assert.rejects(runHostGit(["status"], tree, ENV), denied);
});

void test("a regular file at .git/logs is a typed POLICY_DENIED, not a raw fs error (F-7)", async (t) => {
  const { repo } = scratch(t);
  rmSync(join(repo, ".git", "logs"), { recursive: true, force: true });
  writeFileSync(join(repo, ".git", "logs"), "not a directory\n");
  await assert.rejects(runHostGit(["status"], repo, ENV), denied);
  await assert.rejects(runHostGitArchive("HEAD", repo, ENV), denied);
});
