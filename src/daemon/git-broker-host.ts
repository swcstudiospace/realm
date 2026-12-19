// The two process spawns of the git credential broker, kept in one allowlisted module so every other broker module stays
// free of child_process (eslint.config.js, TOOL-02):
//   runHostCommand       runs the host's `git credential fill` or `gh auth token` for the resolver (git-credential-source.ts);
//   spawnGitBrokerRelay  starts the relay child, `openshell sandbox exec ... git-credential-realm relay`, with piped stdio
//                        (git-broker-relay.ts drives it).
// Both spawn an explicit argv with no shell and an explicit environment. Neither reads the process environment, and neither
// logs or returns child stderr, which is discarded.

import { spawn } from "node:child_process";
import { makeRealmError } from "../core/errors.js";
import { selectOpenShellEnvironment } from "../runtime/session-execution.js";
import { childEnvironment } from "./git-credential-source.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { RelaySpawner } from "./git-broker-relay.js";

const MAX_STDOUT_BYTES = 16 * 1024;
// The longest relay stdout line kept while waiting for its newline. A child that overruns it is killed.
const MAX_RELAY_LINE_CHARS = 2048;
const RELAY_KILL_GRACE_MS = 2000;

// Runs one host command to completion: its exit code and stdout. stdout is capped; the child is killed when the cap is passed.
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

export const runHostCommand: HostCommandRunner = (file, args, input, env, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(makeRealmError("TOOL_TIMEOUT"));
      return;
    }
    const ownGroup = process.platform !== "win32";
    const child = spawn(file, [...args], { shell: false, env: { ...env }, stdio: ["pipe", "pipe", "ignore"], detached: ownGroup });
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
    child.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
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

// The daemon-side git tool's runner (P-SPE-26, ruling B): runs one constructed git argv in the
// bound workspace directory, with the credential resolver's child environment discipline
// (childEnvironment in git-credential-source.ts: only PATH, HOME and XDG_CONFIG_HOME pass, so
// the host's own credential-helper chain or SSH keys answer and nothing else leaks in). The
// argv is built by src/tools/git.ts from structured params; this module only spawns it, with
// no shell. stdout is capped at the tool's output bound; stderr is kept only as a bounded
// summary (the last bytes, where git puts its refusal), and neither stream is ever logged here.
const GIT_STDOUT_MAX_CHARS = 1_048_576;
const GIT_STDERR_MAX_CHARS = 4_096;
const GIT_TIMEOUT_MS = 120_000;

export type HostGitRunner = (argv: readonly string[], cwd: string, sourceEnv: EnvironmentLike) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

// The worktree and the discovery ceiling are pinned to the bound root (the spawn cwd) through
// the environment, which outranks config: a workspace-written core.worktree cannot move the
// tree, and repository discovery cannot ascend above the bound root (F-3/F-4).
// Command-line config that outranks the workspace's .git/config (writable through the host-side file
// tools) for the single-valued keys that run host commands: hooks, fsmonitor, a custom ssh command
// and the pager. The multi-valued or arbitrarily-named helpers (credential.helper, filter drivers,
// diff drivers, url rewrites) cannot be fixed with one -c and are refused on their local presence in
// src/tools/git.ts instead, so the host's own global helper chain and SSH keys still answer here.
const SAFE_GIT_CONFIG: readonly string[] = Object.freeze([
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.sshCommand=ssh",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "commit.gpgsign=false",
  "-c", "gpg.program=gpg",
  "-c", "gpg.ssh.program=ssh-keygen",
  "-c", "gpg.format=openpgp",
  "-c", "extensions.worktreeConfig=false",
  "-c", "submodule.recurse=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "push.recurseSubmodules=false",
  "-c", "protocol.ext.allow=never",
]);

export const runHostGit: HostGitRunner = (argv, cwd, sourceEnv) =>
  new Promise((resolve, reject) => {
    const child = spawn("git", [...SAFE_GIT_CONFIG, ...argv], { shell: false, cwd, env: { ...childEnvironment(sourceEnv), GIT_WORK_TREE: cwd, GIT_CEILING_DIRECTORIES: cwd }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderrTail = "";
    let over = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, GIT_TIMEOUT_MS);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > GIT_STDOUT_MAX_CHARS) {
        over = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-GIT_STDERR_MAX_CHARS);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(makeRealmError("TOOL_TIMEOUT"));
        return;
      }
      if (over) {
        reject(makeRealmError("POLICY_DENIED"));
        return;
      }
      resolve({ exitCode: code ?? 1, stdout, stderr: stderrTail });
    });
  });

// Resolves a ref of the workspace to its commit id: `git rev-parse --verify <ref>^{commit}` under the same stripped
// environment and safe config as the other host git commands. The ref is shape-checked by the caller (src/session/clean-room-stage.ts: it starts
// with an alphanumeric, so it is never read as an option).
// An unknown ref or a ref that does not name a commit is SCHEMA_INVALID; the output is the commit id alone, never trusted text.
export async function runHostGitResolve(ref: string, workspaceDir: string, sourceEnv: EnvironmentLike): Promise<string> {
  const result = await runHostGit(["rev-parse", "--verify", `${ref}^{commit}`], workspaceDir, sourceEnv);
  const commit = result.stdout.trim();
  if (result.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return commit;
}

// The most bytes of archive one clean room's `git archive` may return (Realm 20, E14).
const GIT_ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;
const GIT_ARCHIVE_TIMEOUT_MS = 100_000;

export type HostGitArchiveRunner = (ref: string, workspaceDir: string, sourceEnv: EnvironmentLike) => Promise<Buffer>;

// Runs `git archive --format=tar <revision>` (the commit id the resolver returned) in the workspace with the same stripped child environment, discovery ceiling and
// command-line safety config as runHostGit. The command reads objects and writes nothing to the repository or its worktree.
// The ref is shape-checked by the caller (src/session/clean-room-stage.ts); `--end-of-options` keeps it a revision whatever it
// says. An unknown ref, an over-large archive and a hung git are typed refusals, never partial output.
export const runHostGitArchive: HostGitArchiveRunner = (ref, workspaceDir, sourceEnv) =>
  new Promise((resolve, reject) => {
    const child = spawn("git", [...SAFE_GIT_CONFIG, "archive", "--format=tar", "--end-of-options", ref], {
      shell: false,
      cwd: workspaceDir,
      env: { ...childEnvironment(sourceEnv), GIT_CEILING_DIRECTORIES: workspaceDir },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let over = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, GIT_ARCHIVE_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > GIT_ARCHIVE_MAX_BYTES) {
        over = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(makeRealmError("TOOL_TIMEOUT"));
      } else if (over) {
        reject(makeRealmError("POLICY_DENIED"));
      } else if (code !== 0) {
        reject(makeRealmError("SCHEMA_INVALID"));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
