// The host resolver of the git credential broker (git-broker.ts). It runs the host's own credential tooling with a fixed
// argv and an explicit environment, and returns the username and password it prints. Nothing here reads the process
// environment: the caller passes the host environment, and only the names below reach the child.
//
// Two sources, chosen by the policy's gitCredentials.source:
//   git-helper  `git -c credential.useHttpPath=true credential fill`, fed protocol, host and path on stdin. It answers
//               with whatever helper chain the operator configured, which is the place to keep a repo-scoped token.
//   gh          `gh auth token --hostname <host>`. The token is the one gh holds for the host, with gh's own scopes.
// Neither prompts: the child gets no terminal and prompting is switched off. The credential is returned to the caller and
// kept nowhere; stderr is discarded and no refusal carries any child output.

import type { GitCredentialSource } from "../contract/validate.js";
import { makeRealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { GitCredential, GitCredentialResolver } from "./git-broker.js";
import { runHostCommand, type HostCommandRunner } from "./git-broker-host.js";

// The host environment names the child may see. Credentials in the environment (GH_TOKEN, GITHUB_TOKEN) are not among them.
const CHILD_ENV_NAMES: readonly string[] = ["PATH", "HOME", "XDG_CONFIG_HOME"];
const CHILD_ENV_FIXED: Readonly<Record<string, string>> = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
});

const RESOLVE_TIMEOUT_MS = 15_000;
// The most host credential commands one resolver runs at once. A request over it is refused rather than queued, so a hung
// helper cannot pile processes up behind the per-request timeout.
const MAX_CONCURRENT_RESOLVES = 4;
const MAX_VALUE_CHARS = 4096;
const GH_USERNAME = "x-access-token";

export function childEnvironment(source: EnvironmentLike): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return Object.freeze({ ...env, ...CHILD_ENV_FIXED });
}

// A value git can carry on one line: non-empty, bounded, and free of control characters.
export function isUsableCredentialValue(value: string): boolean {
  if (value.length === 0 || value.length > MAX_VALUE_CHARS) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

// The credential in the output of `git credential fill`: the last username= and password= lines.
function fromFill(stdout: string): GitCredential | undefined {
  let username: string | undefined;
  let password: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("username=")) {
      username = line.slice("username=".length).replace(/\r$/, "");
    } else if (line.startsWith("password=")) {
      password = line.slice("password=".length).replace(/\r$/, "");
    }
  }
  return username !== undefined && password !== undefined && isUsableCredentialValue(username) && isUsableCredentialValue(password) ? { username, password } : undefined;
}

// A resolver for the configured source over the host environment. run is the seam: production spawns the command. Each
// command runs under an abort signal that fires when it outlives RESOLVE_TIMEOUT_MS, when it fails, and when cancel
// aborts (the owner of the resolver is shutting down), and the runner kills the command's process group on it; at most
// MAX_CONCURRENT_RESOLVES run at once.
export function createHostCredentialResolver(
  source: GitCredentialSource,
  environment: EnvironmentLike,
  run: HostCommandRunner = runHostCommand,
  cancel?: AbortSignal,
): GitCredentialResolver {
  const env = childEnvironment(environment);
  let active = 0;
  const runBounded = async (file: string, args: readonly string[], input: string): Promise<{ readonly exitCode: number; readonly stdout: string }> => {
    if (active >= MAX_CONCURRENT_RESOLVES || cancel?.aborted === true) {
      throw makeRealmError("POLICY_DENIED");
    }
    active += 1;
    const controller = new AbortController();
    const onCancel = (): void => {
      controller.abort();
    };
    cancel?.addEventListener("abort", onCancel, { once: true });
    try {
      return await withTimeout(run(file, args, input, env, controller.signal), RESOLVE_TIMEOUT_MS, "TOOL_TIMEOUT");
    } catch (error: unknown) {
      controller.abort();
      throw error;
    } finally {
      active -= 1;
      cancel?.removeEventListener("abort", onCancel);
    }
  };
  return async (host, repo) => {
    let credential: GitCredential | undefined;
    try {
      if (source === "gh") {
        const outcome = await runBounded("gh", ["auth", "token", "--hostname", host], "");
        const token = outcome.stdout.trim();
        credential = outcome.exitCode === 0 && isUsableCredentialValue(token) ? { username: GH_USERNAME, password: token } : undefined;
      } else {
        const input = `protocol=https\nhost=${host}\npath=${repo}\n\n`;
        const outcome = await runBounded("git", ["-c", "credential.useHttpPath=true", "credential", "fill"], input);
        credential = outcome.exitCode === 0 ? fromFill(outcome.stdout) : undefined;
      }
    } catch {
      // The child's failure text can carry the value or a path; only the refusal is reported.
      credential = undefined;
    }
    if (credential === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    return credential;
  };
}
