// The daemon-side git tool (P-SPE-26, ruling B). One tool, `git`, with an op discriminator: the
// minimum operation set that unblocks real work in a bound workspace (status, diff, log,
// branch_list, branch_create, checkout, add, commit, fetch, pull, push). The handler runs
// host-side in the daemon process, like the file tools in workspace.ts, against the session's
// pinned bound root only: no workspace parameter exists, and every argv is constructed here
// from the structured params. There is no shell form and no flag passthrough, so force-push,
// merge, rebase and every other unlisted operation are unrepresentable, not merely refused.
//
// The workspace's own git configuration is never in force: the runner (src/daemon/git-broker-host.ts)
// gives git a daemon-owned configuration holding only data keys (src/daemon/git-isolated-repo.ts).
//
// Credentials: this module never sees one. The runner spawns git on the host with the credential
// broker's stripped child environment, so the host's own credential-helper chain (HTTPS) or the
// host account's SSH keys answer; key material never enters the sandbox, a tool call, or an audit
// line. Network ops additionally require the existing gitCredentials policy enabled with the origin
// host and repository allowlisted: the lists' meaning widens from "the broker may answer" to "git
// may talk to this host/repo".
//
// Audit: the dispatcher writes the admission/result pair (D-89 stages 4 and 6) with the path
// field carrying the summary built here (op, branch, and for network ops host/repo) — the
// git.credential broker's precedent. Commit message text and diff content never reach a line.

import { posix } from "node:path";
import type { GitParams, Policy } from "../contract/validate.js";
import type { EventBus } from "../core/events.js";
import type { StateSnapshot } from "../core/state-machine.js";
import type { GateOutcome } from "../lifecycle/mutation-gate.js";
import { execRefusalCode, waitLeavingConnecting } from "./state-wait.js";
import { isAllowlistedRemote, parseGitRemote } from "./git-remote.js";
import type { JournalledPush, PushDetail } from "../knowledge/dataplane.js";
import type { DataplaneRuntime } from "../knowledge/dataplane-runtime.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { assertCredentialAccess } from "../fs/credentials.js";
import type { PinnedRoot } from "../fs/root.js";

// One host git invocation's outcome, as the runner reports it. stderr is a bounded summary
// channel: the runner caps it and the value below caps it again before it reaches a caller.
export interface GitRunOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// Runs one constructed argv in the given working directory. Production is runHostGit
// (src/daemon/git-broker-host.ts); a test passes a recording fake.
export type GitRunner = (argv: readonly string[], cwd: string) => Promise<GitRunOutcome>;

// What a git call returns: the op, the branch it ran on when one is known, the capped output,
// and git's exit code. A non-zero exit is a done outcome carrying the failure, exactly as an
// exec result carries its exit code; a refusal (policy, allowlist, shape) is a RealmError.
export interface GitValue {
  readonly op: string;
  readonly branch?: string;
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
}

export type GitClass = "read" | "write" | "network";

// The mutation class of an op: read ops are not mutation-gated, write and network ops are.
export function gitClassOf(op: string): GitClass {
  switch (op) {
    case "status":
    case "diff":
    case "log":
    case "branch_list":
      return "read";
    case "branch_create":
    case "checkout":
    case "add":
    case "commit":
      return "write";
    case "fetch":
    case "pull":
    case "push":
      return "network";
    default:
      // An op outside the v1 set classifies as network: the highest tier, never low.
      return "network";
  }
}

const OUTPUT_MAX_CHARS = 65_536;
const STDERR_MAX_CHARS = 2_048;
const MESSAGE_MAX_CHARS = 4_096;

// A branch or ref name the handler will place in an argv: the git check-ref-format subset that
// also cannot be read as a flag. No leading dash or dot, no "..", no "//", no trailing slash or
// dot, no ".lock" component, no control or ref-hostile characters.
const REF_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?![A-Za-z0-9._/-]*[ ~^:?*[\\])[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

function assertRefName(value: string | undefined): string {
  if (value === undefined || !REF_PATTERN.test(value) || value.endsWith("/") || value.endsWith(".") || value.endsWith(".lock")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  for (const part of value.split("/")) {
    if (part.startsWith(".") || part.endsWith(".lock") || part.length === 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
  return value;
}

function cap(text: string, max: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= max) {
    return { text, truncated: false };
  }
  return { text: text.slice(0, max), truncated: true };
}

// Shapes one runner outcome into the tool value. Output prefers stdout; a failed call's
// bounded stderr summary rides in output so the caller sees why git refused, in the value and
// never in an audit line.
function valueOf(op: string, branch: string | undefined, outcome: GitRunOutcome): GitValue {
  const raw = outcome.exitCode === 0 ? outcome.stdout : `${outcome.stdout}${outcome.stderr.slice(0, STDERR_MAX_CHARS)}`;
  const capped = cap(raw, OUTPUT_MAX_CHARS);
  return {
    op,
    ...(branch === undefined ? {} : { branch }),
    exitCode: outcome.exitCode,
    output: capped.text,
    truncated: capped.truncated,
  };
}

// The controller surface the git stages read: the dispatcher's own Pick, restated structurally
// so this module needs no import from the dispatcher.
export interface GitController {
  readonly events: EventBus;
  snapshot(): StateSnapshot;
  mutationGate(): GateOutcome;
}

export interface GitToolDeps {
  readonly boundRoot: PinnedRoot;
  readonly policy: Policy;
  readonly controller: GitController;
  // Absent: git refuses POLICY_DENIED (not configured), the knowledge tools' substrate rule.
  readonly runGit?: GitRunner;
  // The confinement phase's path scope (FF-C-5), as the file tools ask it: throws POLICY_DENIED outside it.
  readonly admitPath?: (relPath: string) => void;
  // The live data plane of the session: its policy epochs hold git's changes as they hold the file tools' writes.
  readonly runtime?: Pick<DataplaneRuntime, "mutate">;
  // Under the data plane, a push is journalled before it runs; `unchanged` records one that moved nothing.
  readonly journalPush?: (push: PushDetail) => Promise<JournalledPush>;
  // The dispatcher's audit pair for this call: admission before execute, result after.
  readonly audited: (path: string, execute: () => Promise<GitValue>) => Promise<GitValue>;
}

// The per-op field discipline the schema cannot express (the rollback exactly-one precedent:
// the dispatcher refuses in the handler). An op accepts exactly its own fields; a field that
// belongs to another op is SCHEMA_INVALID, so a stray flag-shaped value has nowhere to hide.
function fieldsOf(params: GitParams): void {
  const allowed: Readonly<Record<GitParams["op"], readonly string[]>> = {
    status: ["op"],
    diff: ["op", "staged", "path"],
    log: ["op", "limit"],
    branch_list: ["op"],
    branch_create: ["op", "name", "from"],
    checkout: ["op", "name"],
    add: ["op", "paths"],
    commit: ["op", "message", "paths"],
    fetch: ["op"],
    pull: ["op"],
    push: ["op"],
  };
  for (const key of Object.keys(params)) {
    if (!allowed[params.op].includes(key)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
}

// The argv of one local op, built here and nowhere else. Network ops build theirs in
// executeGitCall, where the current branch and the allowlisted remote are known.
function localArgv(params: GitParams, deps?: GitToolDeps): readonly string[] {
  switch (params.op) {
    case "status":
      return ["status", "--porcelain=v2", "--branch", IGNORE_DIRTY_SUBMODULES];
    case "diff":
      // Built by runDiff, which limits it to the paths this call may read.
      throw makeRealmError("SCHEMA_INVALID");
    case "log":
      return ["log", "--oneline", `-${String(params.limit ?? 10)}`];
    case "branch_list":
      return ["branch", "--format=%(refname:short)"];
    case "branch_create": {
      // No "--" separator: a ref name the validator accepts cannot be read as a flag (it can
      // never start with a dash), and "git checkout -- <name>" would name a pathspec, not a
      // branch, so checkout takes the bare validated name too.
      const name = assertRefName(params.name);
      const argv = ["branch", name];
      if (params.from !== undefined) {
        argv.push(assertRefName(params.from));
      }
      return argv;
    }
    case "checkout":
      return ["checkout", assertRefName(params.name)];
    case "add": {
      if (params.paths === undefined || params.paths.length === 0) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return ["--literal-pathspecs", "add", "--", ...(deps === undefined ? params.paths : params.paths.map((path) => assertPath(deps, path)))];
    }
    case "commit": {
      if (params.message === undefined || params.message.length === 0 || params.message.length > MESSAGE_MAX_CHARS) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const argv = ["--literal-pathspecs", "commit", "-m", params.message];
      if (params.paths !== undefined) {
        if (params.paths.length === 0) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        argv.push("--", ...(deps === undefined ? params.paths : params.paths.map((path) => assertPath(deps, path))));
      }
      return argv;
    }
    case "fetch":
    case "pull":
    case "push":
      throw makeRealmError("SCHEMA_INVALID");
  }
}

const IGNORE_DIRTY_SUBMODULES = "--ignore-submodules=dirty";
// The most path characters one diff argv carries; a longer change list is diffed in batches.
const PATHSPEC_BATCH_CHARS = 65_536;

// A path the caller named: plain (no pathspec magic), and under the same credential and phase rules as the file tools.
function assertPath(deps: GitToolDeps, path: string): string {
  if (path.startsWith(":")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  // The normalized form is what argv carries (F-11): raw spellings like
  // "a/../.env" or "sub//x" must not reach git in a different shape than
  // the one credential/phase checks judged.
  let relPath = posix.normalize(path);
  if (relPath.length > 1) {
    relPath = relPath.replace(/\/+$/, "");
  }
  assertCredentialAccess(relPath, deps.policy.credentialAllow);
  deps.admitPath?.(relPath);
  return relPath;
}

function isReadable(deps: GitToolDeps, relPath: string): boolean {
  try {
    assertPath(deps, relPath);
    return true;
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      return false;
    }
    throw error;
  }
}

// Diff content is file content, so it covers only the changed files a read would admit: git lists the changed
// names first, and the diff then names exactly the admitted ones, literally. Renames are not paired, so each
// side is judged by its own name.
async function runDiff(deps: GitToolDeps, params: GitParams, run: (argv: readonly string[]) => Promise<GitRunOutcome>): Promise<GitRunOutcome> {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-renames", IGNORE_DIRTY_SUBMODULES, ...(params.staged === true ? ["--cached"] : [])];
  const listedPath = params.path === undefined ? undefined : assertPath(deps, params.path);
  const listed = await run(["--literal-pathspecs", "diff", ...flags, "--name-only", "-z", "--", ...(listedPath === undefined ? [] : [listedPath])]);
  if (listed.exitCode !== 0) {
    return listed;
  }
  const names = listed.stdout.split("\0").filter((name) => name !== "" && isReadable(deps, name));
  let stdout = "";
  let start = 0;
  while (start < names.length && stdout.length <= OUTPUT_MAX_CHARS) {
    let end = start;
    for (let chars = 0; end < names.length && chars < PATHSPEC_BATCH_CHARS; end += 1) {
      chars += (names[end]?.length ?? 0) + 1;
    }
    const outcome = await run(["--literal-pathspecs", "diff", ...flags, "--", ...names.slice(start, end)]);
    if (outcome.exitCode !== 0) {
      return outcome;
    }
    stdout += outcome.stdout;
    start = end;
  }
  return { exitCode: 0, stdout, stderr: "" };
}

// add and commit record more than the paths they name: a directory expands, and a commit takes what is staged. So the
// files git would record are listed first and each is held to assertPath; one it refuses refuses the whole call. add
// would stage the modified, deleted and untracked unignored files under its paths; commit takes the staged ones and,
// for named paths, the modified tracked ones under them. A listing git fails is returned as the call's outcome.
async function assertRecordable(deps: GitToolDeps, params: GitParams, run: (argv: readonly string[]) => Promise<GitRunOutcome>): Promise<GitRunOutcome | undefined> {
  const paths = (params.paths ?? []).map((path) => assertPath(deps, path));
  const unstaged = ["--literal-pathspecs", "ls-files", "-z", "--modified", "--deleted"];
  const staged = ["--literal-pathspecs", "diff", "--cached", "--name-only", "--no-renames", "-z", "--", ...paths];
  const listings = params.op === "add" ? [[...unstaged, "--others", "--exclude-standard", "--", ...paths]] : [staged, ...(paths.length === 0 ? [] : [[...unstaged, "--", ...paths]])];
  for (const argv of listings) {
    const listed = await run(argv);
    if (listed.exitCode !== 0) {
      return listed;
    }
    for (const name of listed.stdout.split("\0")) {
      if (name !== "") {
        assertPath(deps, name);
      }
    }
  }
  return undefined;
}

type Rewrite = (changes: () => Promise<readonly string[]>) => Promise<void>;

// Runs one op that changes the repository, under the data plane runtime when there is one.
function mutating<T>(deps: GitToolDeps, run: (rewrite: Rewrite) => Promise<T>): Promise<T> {
  return deps.runtime === undefined ? run(() => Promise.resolve()) : deps.runtime.mutate(run);
}

// The files a move between two commits rewrites in the work tree. Unlisted is refused: nothing says what would change.
async function changedFiles(run: (argv: readonly string[]) => Promise<GitRunOutcome>, commits: readonly string[]): Promise<readonly string[]> {
  const listed = await run(["diff", "--name-only", "--no-renames", "-z", IGNORE_DIRTY_SUBMODULES, ...commits, "--"]);
  if (listed.exitCode !== 0) {
    throw makeRealmError("POLICY_DENIED");
  }
  return listed.stdout.split("\0").filter((name) => name !== "");
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function listedNames(run: (argv: readonly string[]) => Promise<GitRunOutcome>, argv: readonly string[]): Promise<string[]> {
  const listed = await run(argv);
  if (listed.exitCode !== 0) {
    throw makeRealmError("POLICY_DENIED");
  }
  return listed.stdout.split("\0").filter((name) => name !== "");
}

// Files a move to `target` rewrites in the worktree: commit-to-commit, worktree-vs-target
// (modified tracked files differing from HEAD), and untracked files the target would overwrite.
async function rewriteFiles(run: (argv: readonly string[]) => Promise<GitRunOutcome>, target: string, bases: readonly string[]): Promise<readonly string[]> {
  const names = new Set<string>();
  for (const base of bases) {
    for (const name of await changedFiles(run, [base, target])) names.add(name);
  }
  for (const name of await listedNames(run, ["diff", "--name-only", "--no-renames", "-z", IGNORE_DIRTY_SUBMODULES, target, "--"])) names.add(name);
  const targetFiles = new Set(await listedNames(run, ["ls-tree", "-r", "--name-only", "-z", target]));
  for (const name of await listedNames(run, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--"])) {
    if (targetFiles.has(name)) names.add(name);
  }
  return [...names];
}

// The files a checkout of `name` rewrites. A name with no local commit is the remote branch git would create it from.
async function checkoutFiles(run: (argv: readonly string[]) => Promise<GitRunOutcome>, name: string): Promise<readonly string[]> {
  const local = await run(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  // An unborn HEAD (an empty repository) has no commit to diff against: the empty tree is the base,
  // so a first checkout lists the target's files instead of being refused.
  const head = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return rewriteFiles(run, local.exitCode === 0 ? name : `refs/remotes/origin/${name}`, [head.exitCode === 0 ? "HEAD" : EMPTY_TREE]);
}

// Journals what a push will move before running it, and records one that left the remote ref as it was. A remote whose
// ref cannot be read is not pushed to: the journal could not say what to undo.
async function journalled(
  journal: (push: PushDetail) => Promise<JournalledPush>,
  push: Omit<PushDetail, "before">,
  url: string,
  run: (argv: readonly string[]) => Promise<GitRunOutcome>,
  execute: () => Promise<GitRunOutcome>,
): Promise<GitRunOutcome> {
  const remoteHead = async (): Promise<{ readonly listed: GitRunOutcome; readonly head: string | undefined }> => {
    const listed = await run(["ls-remote", url, push.ref]);
    const head = listed.stdout.split(/\s/, 1)[0];
    return { listed, head: listed.exitCode !== 0 ? undefined : head === undefined || head === "" ? "0".repeat(push.after.length) : head };
  };
  const { listed, head: before } = await remoteHead();
  if (before === undefined) {
    return listed;
  }
  const entry = await journal({ ...push, before });
  let outcome: GitRunOutcome | undefined;
  try {
    outcome = await execute();
    return outcome;
  } finally {
    // A failed push may still have reached the remote, so the remote decides. Unread or unrecorded, the entry stands.
    const moved = outcome?.exitCode === 0 ? before !== push.after : (await remoteHead().catch(() => undefined))?.head !== before;
    if (!moved) {
      await entry.unchanged().catch(() => undefined);
    }
  }
}

// Executes one git call between the dispatcher's audit pair. The pre-admission stage resolves
// what the audit summary and the network gate need (current branch, origin URL) with read-only
// git invocations; the admitted stage runs exactly one op argv.
export async function executeGitCall(deps: GitToolDeps, params: GitParams): Promise<GitValue> {
  fieldsOf(params);
  // Stages 2 and the mutation gate (D-89, D-63), the dispatcher's own order for exec and
  // write: wait out connecting, run only while active, and a write or network op the gate
  // refuses is refused before admission, so it writes no audit line.
  let state = deps.controller.snapshot().state;
  if (state === "connecting") {
    await waitLeavingConnecting(deps.controller.events, deps.policy.toolQueueMs);
    state = deps.controller.snapshot().state;
  }
  if (state !== "active") {
    throw makeRealmError(execRefusalCode(state));
  }
  if (gitClassOf(params.op) !== "read") {
    const gate = deps.controller.mutationGate();
    if (gate.outcome === "refused") {
      throw makeRealmError(gate.code);
    }
  }
  const runGit = deps.runGit;
  if (runGit === undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  const cwd = deps.boundRoot.realPath;
  const run = async (argv: readonly string[]): Promise<GitRunOutcome> => {
    try {
      return await runGit(argv, cwd);
    } catch (error: unknown) {
      // A raw spawn failure (F-10) must surface as a typed refusal, never leak past the dispatcher.
      if (error instanceof RealmError) {
        throw error;
      }
      throw makeRealmError("POLICY_DENIED");
    }
  };

  if (gitClassOf(params.op) !== "network") {
    if (params.path !== undefined) {
      assertPath(deps, params.path);
    }
    for (const path of params.paths ?? []) {
      assertPath(deps, path);
    }
    const path = params.op === "checkout" || params.op === "branch_create" ? `git ${params.op} ${params.name ?? ""}` : `git ${params.op}`;
    if (params.op === "diff") {
      return deps.audited(path, async () => valueOf(params.op, undefined, await runDiff(deps, params, run)));
    }
    const argv = localArgv(params, deps);
    const execute = async (): Promise<GitValue> => {
      const failed = params.op === "add" || params.op === "commit" ? await assertRecordable(deps, params, run) : undefined;
      return valueOf(params.op, undefined, failed ?? (await run(argv)));
    };
    if (gitClassOf(params.op) === "read") {
      return deps.audited(path, execute);
    }
    return deps.audited(path, () =>
      mutating(deps, async (rewrite) => {
        if (params.op === "checkout") {
          await rewrite(() => checkoutFiles(run, assertRefName(params.name)));
        }
        return execute();
      }),
    );
  }

  // Network ops: the gitCredentials allowlist decides before the op runs. The policy check
  // comes first, so a disabled policy costs no git invocation at all.
  const credentials = deps.policy.gitCredentials;
  if (credentials === undefined || !credentials.enabled) {
    throw makeRealmError("POLICY_DENIED");
  }
  const branchOutcome = await run(["symbolic-ref", "--short", "HEAD"]);
  const branch = branchOutcome.exitCode === 0 ? branchOutcome.stdout.trim() : "";
  if (branch === "") {
    // A detached HEAD has no current branch to pull or push: refused, not improvised.
    throw makeRealmError("POLICY_DENIED");
  }
  assertRefName(branch);
  // Every effective URL is read (push URLs for push), origin must name exactly one, and the op is then given
  // that judged URL itself, so git cannot talk to any other.
  const urlOutcome = await run(["remote", "get-url", ...(params.op === "push" ? ["--push"] : []), "--all", "origin"]);
  const urls = urlOutcome.exitCode === 0 ? urlOutcome.stdout.split("\n").filter((line) => line !== "") : [];
  const url = urls.length === 1 ? (urls[0] ?? "").trim() : "";
  const remote = parseGitRemote(url);
  if (remote === undefined || !isAllowlistedRemote(remote, credentials)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const tracking = `refs/remotes/origin/${branch}`;
  const execute = async (rewrite: Rewrite): Promise<GitRunOutcome> => {
    if (params.op === "fetch") {
      return run(["fetch", "--no-recurse-submodules", url, `+refs/heads/${branch}:${tracking}`]);
    }
    if (params.op === "pull") {
      // The rewrite is judged before any fetch moves the tracking ref: the remote commit is named
      // by ls-remote and diffed where it is already known locally, so a denial leaves refs untouched.
      const listed = await run(["ls-remote", url, `refs/heads/${branch}`]);
      if (listed.exitCode !== 0) {
        return listed;
      }
      const remoteSha = listed.stdout.split(/\s/, 1)[0] ?? "";
      const known = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(remoteSha) ? remoteSha : undefined;
      const scratch = `refs/realm-pull-check/${branch}`;
      let scratchFetched = false;
      // The commit ls-remote named and the rewrite judged, when it is local: the merge below
      // takes exactly it, never a tracking ref a fetch could move to a different commit.
      let pinned: string | undefined;
      try {
        await rewrite(async () => {
          if (known !== undefined && (await run(["cat-file", "-e", `${known}^{commit}`])).exitCode === 0) {
            pinned = known;
            return rewriteFiles(run, known, ["HEAD"]);
          }
          // The commit is nowhere local yet: fetch only to a scratch ref the merge below promotes
          // to the tracking ref once admitted, and the denial path deletes.
          const fetched = await run(["fetch", "--no-recurse-submodules", url, `+refs/heads/${branch}:${scratch}`]);
          if (fetched.exitCode !== 0) {
            throw makeRealmError("POLICY_DENIED");
          }
          scratchFetched = true;
          return rewriteFiles(run, scratch, ["HEAD"]);
        });
      } catch (error) {
        if (scratchFetched) {
          await run(["update-ref", "-d", scratch]).catch(() => undefined);
        }
        throw error;
      }
      if (scratchFetched) {
        const merged = await run(["merge", "--ff-only", scratch]);
        if (merged.exitCode !== 0) {
          await run(["update-ref", "-d", scratch]).catch(() => undefined);
          return merged;
        }
        // Success only when HEAD actually fast-forwarded to the pinned commit and the
        // tracking ref moves with it; a failed update-ref must not report merged success.
        const scratchSha = (await run(["rev-parse", "--verify", `${scratch}^{commit}`]).catch(() => undefined))?.stdout.trim();
        const headSha = scratchSha === undefined || scratchSha === "" ? undefined : (await run(["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => undefined))?.stdout.trim();
        const updated = scratchSha === undefined || scratchSha === "" || headSha !== scratchSha ? undefined : await run(["update-ref", tracking, scratch]).catch(() => undefined);
        await run(["update-ref", "-d", scratch]).catch(() => undefined);
        if (updated === undefined) {
          return { exitCode: 1, stdout: merged.stdout, stderr: "merge did not advance HEAD to the pinned commit" };
        }
        if (updated.exitCode !== 0) {
          return updated;
        }
        return merged;
      }
      if (pinned !== undefined) {
        return run(["merge", "--ff-only", pinned]);
      }
      const fetched = await run(["fetch", "--no-recurse-submodules", url, `+refs/heads/${branch}:${tracking}`]);
      if (fetched.exitCode !== 0) {
        return fetched;
      }
      return run(["merge", "--ff-only", tracking]);
    }
    // A push to a URL moves no tracking ref, so the pushed commit is recorded after it succeeds.
    const head = await run(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    if (head.exitCode !== 0) {
      return head;
    }
    const commit = head.stdout.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      // An empty source would make the refspec delete the remote branch.
      throw makeRealmError("POLICY_DENIED");
    }
    const ref = `refs/heads/${branch}`;
    const push = (): Promise<GitRunOutcome> => run(["push", "--no-recurse-submodules", url, `${commit}:${ref}`]);
    const pushed = deps.journalPush === undefined ? await push() : await journalled(deps.journalPush, { remote: `${remote.host}/${remote.repo}`, ref, after: commit }, url, run, push);
    if (pushed.exitCode === 0) {
      // Best-effort only (F-12): the push already succeeded remotely, so a
      // failed or refused tracking-ref update must not report the push as failed.
      await run(["update-ref", tracking, commit]).catch(() => undefined);
    }
    return pushed;
  };
  const summary = `git ${params.op} ${remote.host}/${remote.repo}`;
  return deps.audited(summary, () => mutating(deps, async (rewrite) => valueOf(params.op, branch, await execute(rewrite))));
}
