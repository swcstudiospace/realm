// The process spawns of the git credential broker and the host git runner, kept in one allowlisted module so every other broker module stays
// free of child_process (eslint.config.js, TOOL-02):
//   runHostCommand       runs the host's `git credential fill` or `gh auth token` for the resolver (git-credential-source.ts);
//   runHostGit and co.    run git on a workspace's repository (the git tool and the clean room);
//   spawnGitBrokerRelay  starts the relay child, `openshell sandbox exec ... git-credential-realm relay`, with piped stdio
//                        (git-broker-relay.ts drives it).
// Each spawns an explicit argv with no shell and an explicit environment. None reads the process environment or logs child
// stderr; only the git runner returns a bounded tail of it to its caller, and for fetch and push a fixed line instead.

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRealmError, RealmError } from "../core/errors.js";
import { selectOpenShellEnvironment } from "../runtime/session-execution.js";
import { childEnvironment } from "./git-credential-source.js";
import { gitConfinementRules, type GitGrants } from "./git-confinement.js";
import { hostConfig, isolateRepository } from "./git-isolated-repo.js";
import { renderConfinementRulesFile } from "../host/confinement/landlock-rules.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { RelaySpawner } from "./git-broker-relay.js";
import { hasControlCharacter } from "../tools/git-remote.js";

const MAX_STDOUT_BYTES = 16 * 1024;
// The longest relay stdout line kept while waiting for its newline. A child that overruns it is killed.
const MAX_RELAY_LINE_CHARS = 2048;
const RELAY_KILL_GRACE_MS = 2000;

// Runs one host command to completion: its exit code and stdout. It runs in "/", never in the daemon's own directory,
// so no project's repository configuration applies to it. stdout is capped; the child is killed when the cap is passed.
// The child leads its own process group, and the whole group is killed (SIGKILL) when the cap is passed or when signal aborts,
// so a credential helper that forks (a keyring or browser helper under `git credential fill`) leaves nothing behind. An abort
// rejects TOOL_TIMEOUT at once; a signal already aborted spawns nothing.
export type HostCommandRunner = (
  file: string,
  args: readonly string[],
  input: string,
  env: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) => Promise<{ readonly exitCode: number; readonly stdout: string }>;

// Root cwd on POSIX; a drive-letter root on Windows, where bare "/" is not a valid cwd (F-16).
// Deliberate trade-off: credential helpers configured with relative paths resolve against this
// root, never against a project or the daemon dir.
const HOST_COMMAND_CWD = process.platform === "win32" ? "C:\\" : "/";
export const runHostCommand: HostCommandRunner = (file, args, input, env, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(makeRealmError("TOOL_TIMEOUT"));
      return;
    }
    const ownGroup = process.platform !== "win32";
    const child = spawn(file, [...args], { shell: false, cwd: HOST_COMMAND_CWD, env: { ...env }, stdio: ["pipe", "pipe", "ignore"], detached: ownGroup });
    const killTree = (): void => {
      if (ownGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The group is gone or cannot be signalled; the child alone gets the signal below.
        }
      }
      child.kill("SIGKILL");
    };
    const onAbort = (): void => {
      killTree();
      reject(makeRealmError("TOOL_TIMEOUT"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let stdout = "";
    let over = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_STDOUT_BYTES) {
        over = true;
        killTree();
      }
    });
    child.stdin.on("error", () => {
      // A child that exits before reading its input closes the pipe; the exit code reports the outcome.
    });
    child.on("error", () => {
      signal?.removeEventListener("abort", onAbort);
      reject(makeRealmError("POLICY_DENIED"));
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (over) {
        reject(makeRealmError("POLICY_DENIED"));
        return;
      }
      resolve({ exitCode: code ?? 1, stdout });
    });
    child.stdin.end(input);
  });

// The production relay spawner: `openshell sandbox exec` with piped stdin and stdout, the environment names every OpenShell
// call gets, and its own process group so a stop reaches what the exec forks.
export function spawnGitBrokerRelay(environment: EnvironmentLike): RelaySpawner {
  const env = selectOpenShellEnvironment(environment);
  return (argv) => {
    const [file, ...args] = argv;
    if (file === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const ownGroup = process.platform !== "win32";
    const proc = spawn(file, args, { shell: false, env: { ...env }, stdio: ["pipe", "pipe", "ignore"], detached: ownGroup });
    let exited = false;
    const exitListeners: Array<() => void> = [];
    const finish = (): void => {
      if (!exited) {
        exited = true;
        for (const listener of exitListeners) {
          listener();
        }
      }
    };
    proc.on("exit", finish);
    proc.on("error", () => {
      if (proc.pid === undefined) {
        finish();
      }
    });
    proc.stdin.on("error", () => {
      // The child closed its stdin; its exit is reported through onExit.
    });
    const signal = (name: NodeJS.Signals): void => {
      if (ownGroup && proc.pid !== undefined) {
        try {
          process.kill(-proc.pid, name);
          return;
        } catch {
          // The group is gone or cannot be signalled; the child alone gets the signal below.
        }
      }
      proc.kill(name);
    };
    return {
      onLine(listener): void {
        let buffer = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          buffer += chunk;
          for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
            listener(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
          }
          if (buffer.length > MAX_RELAY_LINE_CHARS) {
            buffer = "";
            signal("SIGKILL");
          }
        });
      },
      write(line): void {
        if (!exited && proc.stdin.writable) {
          proc.stdin.write(line);
        }
      },
      onExit(listener): void {
        if (exited) {
          listener();
          return;
        }
        exitListeners.push(listener);
      },
      kill(): void {
        proc.stdin.end();
        signal("SIGTERM");
        setTimeout(() => {
          if (!exited) {
            signal("SIGKILL");
          }
        }, RELAY_KILL_GRACE_MS).unref();
      },
    };
  };
}

// The daemon-side git tool's runner (P-SPE-26, ruling B): runs one constructed git argv against the
// bound workspace, with the credential resolver's child environment discipline (childEnvironment in
// git-credential-source.ts: only PATH, HOME and XDG_CONFIG_HOME pass, so the host's own
// credential-helper chain or SSH keys answer and nothing else leaks in). The argv is built by
// src/tools/git.ts from structured params; this module only spawns it, with no shell. stdout is
// capped at the tool's output bound; stderr is kept only as a bounded summary (the last bytes, where
// git puts its refusal), and neither stream is ever logged here. fetch and push may read the host's
// credential files, and git echoes lines of the files it fails to parse, which the workspace can
// point elsewhere: their stderr never leaves this module, only a fixed line chosen from it.
const GIT_STDOUT_MAX_BYTES = 1_048_576;
// A `-z` config listing expands the (at most 1 MiB, git-isolated-repo.ts) file
// with a key and separators per entry, so its cap must sit well above the
// file cap or a large-but-legal config is spuriously POLICY_DENIED (F-7).
const GIT_CONFIG_LIST_MAX_BYTES = 8 * 1024 * 1024;
const GIT_STDERR_MAX_CHARS = 4_096;
const GIT_TIMEOUT_MS = 120_000;

export type HostGitRunner = (argv: readonly string[], cwd: string, sourceEnv: EnvironmentLike, stateDir: string) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

// Command-line config for every host git call. It outranks the host's global configuration for the
// keys that would run a command or reach past the one repository; the workspace's configuration is
// not in force at all (git-isolated-repo.ts).
const SAFE_GIT_CONFIG: readonly string[] = Object.freeze([
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.sshCommand=ssh -o BatchMode=yes",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "diff.ignoreSubmodules=dirty",
  "-c", "status.submoduleSummary=false",
  "-c", "merge.autoStash=false",
  "-c", "log.showSignature=false",
  "-c", "commit.gpgsign=false",
  "-c", "gpg.program=gpg",
  "-c", "gpg.ssh.program=ssh-keygen",
  "-c", "gpg.format=openpgp",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "submodule.recurse=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "push.recurseSubmodules=false",
  "-c", "protocol.ext.allow=never",
]);

// What a failed fetch or push is reported as: the first pattern its stderr matches.
const NETWORK_FAILURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ ! \[rejected\] .*\((?:non-fast-forward|fetch first)\)$/m, "rejected: not a fast-forward; fetch first"],
  [/^ ! \[remote rejected\] /m, "rejected by the remote"],
  [/^(?:fatal: Authentication failed |fatal: could not read (?:Username|Password) )|Permission denied \(publickey/m, "authentication failed"],
  [/^(?:remote: Repository not found|fatal: repository .* not found$)/m, "repository not found"],
  [/^fatal: couldn't find remote ref /m, "the remote has no such branch"],
  [/^(?:ssh: (?:connect to host|Could not resolve hostname) |fatal: unable to access .*(?:Could not resolve host|Failed to connect|Couldn't connect|Connection refused|timed out))/m, "could not reach the remote"],
];

function networkFailure(stderr: string): string {
  const found = NETWORK_FAILURES.find(([pattern]) => pattern.test(stderr));
  return `git: ${found?.[1] ?? "the network operation failed"}\n`;
}

interface ProcessOutcome {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

// Built by `npm run build:launcher`. Missing or failing, no git runs (POLICY_DENIED).
const LAUNCHER = fileURLToPath(new URL("../host/confinement/landlock-launch", import.meta.url));
const LAUNCHER_FAILURE_EXIT = 97;

// Runs one process in its own process group. Passing the stdout cap or the time bound kills the whole group
// (ssh and credential helpers included) and settles at once, without waiting for inherited pipes.
function spawnBounded(command: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, maxBytes: number, timeoutMs: number): Promise<ProcessOutcome> {
  return new Promise((resolve, reject) => {
    const ownGroup = process.platform !== "win32";
    const child = spawn(command, [...args], { shell: false, cwd, env: { ...env }, stdio: ["ignore", "pipe", "pipe"], detached: ownGroup });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderrTail = "";
    const abandon = (code: "TOOL_TIMEOUT" | "POLICY_DENIED"): void => {
      clearTimeout(timer);
      if (ownGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group is already gone; the child alone gets the signal.
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
      reject(makeRealmError(code));
    };
    const timer = setTimeout(() => {
      abandon("TOOL_TIMEOUT");
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        abandon("POLICY_DENIED");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-GIT_STDERR_MAX_CHARS);
    });
    child.on("error", () => {
      clearTimeout(timer);
      // A spawn failure is a typed refusal (F-10), never a raw Error leaking
      // past the dispatcher's RealmError handling.
      reject(makeRealmError("POLICY_DENIED"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout: Buffer.concat(chunks), stderr: stderrTail });
    });
  });
}

// Runs git under the launcher's Landlock ruleset, written into the view. Without the network grant it also runs no
// other program: no filter, hook or submodule `git status`, whatever the repository holds by the time git reads it.
async function spawnConfinedGit(args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, grants: GitGrants, view: string, maxBytes: number, timeoutMs: number): Promise<ProcessOutcome> {
  const rulesFile = join(view, "landlock-rules");
  const rules = gitConfinementRules(grants, env);
  if ([...rules.readWrite, ...rules.readOnly, ...rules.fileReadOnly].some((path) => hasControlCharacter(path))) {
    throw makeRealmError("POLICY_DENIED");
  }
  await writeFile(rulesFile, renderConfinementRulesFile(rules), { mode: 0o600 });
  const launch = [...(grants.network ? [] : ["--no-exec"]), rulesFile, "git", ...args];
  const outcome = await spawnBounded(LAUNCHER, launch, cwd, { ...env, TMPDIR: view }, maxBytes, timeoutMs);
  if (outcome.exitCode === LAUNCHER_FAILURE_EXIT && outcome.stderr.startsWith("landlock-launch:")) {
    throw makeRealmError("POLICY_DENIED");
  }
  return outcome;
}

const NOT_A_REPOSITORY: ProcessOutcome = Object.freeze({ exitCode: 128, stdout: Buffer.alloc(0), stderr: "fatal: not a git repository\n" });

// The child environment of host git. A relative or empty PATH entry resolves against git's working directory, the
// workspace, so the sandbox could plant the git or helper the host would run: only absolute entries pass.
function gitEnvironment(sourceEnv: EnvironmentLike): Readonly<Record<string, string>> {
  const { PATH, ...rest } = childEnvironment(sourceEnv);
  const search = (PATH ?? "").split(":").filter((entry) => isAbsolute(entry)).join(":");
  return search === "" ? rest : { ...rest, PATH: search };
}

// Runs one git argv on the workspace's repository under the daemon's own configuration and confinement. The work
// tree and the repository are named through the environment, so git never discovers one; a workspace with no .git
// entry gets git's own "not a repository" outcome without a spawn.
async function runIsolated(argv: readonly string[], workspaceDir: string, sourceEnv: EnvironmentLike, stateDir: string, maxBytes: number, timeoutMs: number): Promise<ProcessOutcome> {
  const base = gitEnvironment(sourceEnv);
  const repository = await isolateRepository(workspaceDir, stateDir, async (configPath, view, writable) => {
    const env = { ...base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CEILING_DIRECTORIES: dirname(view) };
    const listed = await spawnConfinedGit(["config", "--file", configPath, "--no-includes", "--list", "-z"], view, env, { network: false, writable, hostFiles: [] }, view, GIT_CONFIG_LIST_MAX_BYTES, timeoutMs);
    if (listed.exitCode !== 0) {
      throw makeRealmError("POLICY_DENIED");
    }
    return listed.stdout.toString("utf8");
  });
  if (repository === undefined) {
    return NOT_A_REPOSITORY;
  }
  try {
    const repositoryEnv = { ...base, GIT_DIR: repository.gitDir, GIT_COMMON_DIR: repository.commonDir, GIT_WORK_TREE: workspaceDir };
    // The host's configuration is read here, unconfined, so includes and includeIf conditions work; it runs nothing.
    const listed = await spawnBounded("git", ["config", "--list", "--show-scope", "--includes", "-z"], repository.commonDir, repositoryEnv, GIT_CONFIG_LIST_MAX_BYTES, timeoutMs);
    if (listed.exitCode !== 0) {
      throw makeRealmError("POLICY_DENIED");
    }
    const host = hostConfig(listed.stdout.toString("utf8"), base["HOME"]);
    const hostConfigPath = join(repository.commonDir, "host-config");
    await writeFile(hostConfigPath, host.text, { mode: 0o600 });
    const gitEnv = { ...repositoryEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: hostConfigPath, GIT_NO_LAZY_FETCH: "1" };
    const network = argv[0] === "fetch" || argv[0] === "push" || argv[0] === "ls-remote";
    const grants = { network, writable: repository.writable, hostFiles: host.files };
    // commit-graph files are one more workspace-held parser fetch and push would feed with those grants.
    const args = [...SAFE_GIT_CONFIG, ...(network ? ["-c", "core.commitGraph=false"] : []), ...argv];
    const outcome = await spawnConfinedGit(args, workspaceDir, gitEnv, grants, repository.commonDir, maxBytes, timeoutMs);
    if (!network) {
      return outcome;
    }
    return outcome.exitCode === 0 ? { ...outcome, stderr: "" } : { exitCode: outcome.exitCode, stdout: Buffer.alloc(0), stderr: networkFailure(outcome.stderr) };
  } finally {
    await repository.dispose();
  }
}

// Every failure leaves as a typed refusal: a raw filesystem error from building or removing the view is POLICY_DENIED.
async function runOnWorkspace(argv: readonly string[], workspaceDir: string, sourceEnv: EnvironmentLike, stateDir: string, maxBytes: number, timeoutMs: number): Promise<ProcessOutcome> {
  try {
    return await runIsolated(argv, workspaceDir, sourceEnv, stateDir, maxBytes, timeoutMs);
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      throw error;
    }
    throw makeRealmError("POLICY_DENIED");
  }
}

export const runHostGit: HostGitRunner = async (argv, cwd, sourceEnv, stateDir) => {
  const outcome = await runOnWorkspace(argv, cwd, sourceEnv, stateDir, GIT_STDOUT_MAX_BYTES, GIT_TIMEOUT_MS);
  return { exitCode: outcome.exitCode, stdout: outcome.stdout.toString("utf8"), stderr: outcome.stderr };
};

// Resolves a ref of the workspace to its commit id: `git rev-parse --verify <ref>^{commit}` under the same stripped
// environment and configuration as the other host git commands. The ref is shape-checked by the caller (src/session/clean-room-stage.ts: it starts
// with an alphanumeric, so it is never read as an option).
// An unknown ref or a ref that does not name a commit is SCHEMA_INVALID; the output is the commit id alone, never trusted text.
export async function runHostGitResolve(ref: string, workspaceDir: string, sourceEnv: EnvironmentLike, stateDir: string): Promise<string> {
  const result = await runHostGit(["rev-parse", "--verify", `${ref}^{commit}`], workspaceDir, sourceEnv, stateDir);
  const commit = result.stdout.trim();
  if (result.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return commit;
}

// The most bytes of archive one clean room's `git archive` may return (Realm 20, E14).
const GIT_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;
const GIT_ARCHIVE_TIMEOUT_MS = 100_000;

export type HostGitArchiveRunner = (ref: string, workspaceDir: string, sourceEnv: EnvironmentLike, stateDir: string) => Promise<Buffer>;

// Runs `git archive --format=tar <revision>` (the commit id the resolver returned) on the workspace's repository under
// the same child environment and configuration as runHostGit. The command reads objects and writes nothing to the
// repository or its worktree. The ref is shape-checked by the caller (src/session/clean-room-stage.ts);
// `--end-of-options` keeps it a revision whatever it says. An unknown ref, an over-large archive and a hung git are
// typed refusals, never partial output.
export const runHostGitArchive: HostGitArchiveRunner = async (ref, workspaceDir, sourceEnv, stateDir) => {
  const outcome = await runOnWorkspace(["archive", "--format=tar", "--end-of-options", ref], workspaceDir, sourceEnv, stateDir, GIT_ARCHIVE_MAX_BYTES, GIT_ARCHIVE_TIMEOUT_MS);
  if (outcome.exitCode !== 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return outcome.stdout;
};
