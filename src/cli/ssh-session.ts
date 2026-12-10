// realm ssh-session (Phase 88): the SSH forced-command entry for the muse-ssh host. sshd runs
// this verb for the Muse key only (the per-key forced command the ssh-forced-command install
// recipe writes), so this process is the root of the agent session: every check below runs
// before the agent is spawned, and any refusal exits nonzero with the agent never started.
//
// The conjunction, in order: the policy on disk is fail-closed (C2b; advisory would re-open
// host writes for a designated session); the workspace canonicalizes to one selection and the
// daemon attach plus status readback name exactly that root and session in the active state
// (C1/C3, the boot-driver readback rules); the confinement ruleset builds and the Landlock
// launcher binary sits beside its module (C2; absent means refuse, never launch unconfined);
// one audit admission line is appended (C4). Only then is the agent spawned, confined, with
// every inherited REALM_* variable scrubbed. This verb never sends down.

import { statSync } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "../audit/log.js";
import { defaultHostIdentityPath, loadOrCreateHostIdentityFile } from "../capability/host-identity.js";
import type { Policy } from "../contract/validate.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { loadPolicyFile } from "../core/policy.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { connectDaemon, selectionOf } from "../daemon/client.js";
import { launchFilteredDaemon } from "../daemon/launch.js";
import { createDaemonAttach, type DaemonAttachResult } from "../host/attach.js";
import { BOOT_BOUNDS, withStartupBudget } from "../host/boot.js";
import { buildConfinementRules, LANDLOCK_ABI_UNIX_CONNECT_MIN } from "../host/confinement/landlock-rules.js";
import { defaultPolicyPath } from "../runtime/host-paths.js";
import type { EnvironmentLike } from "../session/paths.js";
import { defaultSpawnConfined } from "./ssh-spawn.js";


export interface SshSessionInput {
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  readonly socketPath: string;
}

export type { SpawnConfinedRequest } from "./ssh-spawn.js";

export type SpawnConfined = typeof defaultSpawnConfined;
export type AttachSshSession = (workspaceRoot: string) => unknown;

export type LoadSshPolicy = (policyPath: string) => Policy;

export interface SshSessionOptions {
  readonly spawnConfined?: SpawnConfined;
  readonly attach?: AttachSshSession;
  readonly loadPolicy?: LoadSshPolicy;
  readonly buildRules?: typeof buildConfinementRules;
  readonly launcherPath?: string;
  // The highest Landlock ABI the host kernel reports. Unprobed here (Node cannot ask), the
  // default assumes the minimum ABI with unix CONNECT: the launcher re-checks at exec time
  // and refuses below it, exiting 97 with the agent never spawned, so a wrong guess fails
  // closed. A probed value can be injected by the entry in tests.
  readonly landlockAbi?: number;
}

const SSH_SESSION_USAGE =
  "usage: realm ssh-session --workspace absolute-path -- agent-command [args...]\n";

function daemonEntryPath(): string {
  return decodeURIComponent(new URL("../daemon/main.js", import.meta.url).pathname);
}

function defaultLauncherPath(): string {
  return decodeURIComponent(new URL("../host/confinement/landlock-launch", import.meta.url).pathname);
}

function launcherPresent(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

// Every inherited REALM_* variable is dropped: the agent session must not be able to point
// its own realm child at a spoofed state directory or socket. Values this verb itself needs
// (the state directory, the control socket) travel in-process to the attach and the rules
// builder, never through the agent environment; no code in src reads them from the env.
function scrubbedEnv(env: EnvironmentLike): { readonly [key: string]: string } {
  const out: { [key: string]: string } = {};
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (value !== undefined && !key.startsWith("REALM_")) {
      out[key] = value;
    }
  }
  return out;
}

interface ParsedSshSession {
  readonly workspace: string;
  readonly agent: readonly string[];
}

function parseSshSessionArgs(words: readonly string[]): ParsedSshSession | undefined {
  if (words.length === 0 || words.length === 1 || words.length === 2 || words.length === 3) {
    return undefined;
  }
  const flag = words[0];
  const workspace = words[1];
  const separator = words[2];
  if (flag !== "--workspace" || workspace === undefined || !workspace.startsWith("/") || separator !== "--") {
    return undefined;
  }
  const agent = words.slice(3);
  if (agent.some((word) => word.length === 0 || word.includes("\n") || word.includes("\r") || word.includes("\0"))) {
    return undefined;
  }
  return { workspace, agent };
}

function realAttach(input: SshSessionInput): AttachSshSession {
  return createDaemonAttach({
    socketPath: input.socketPath,
    stateDir: input.stateDir,
    connect: connectDaemon,
    host: "muse-ssh",
    loadSiwsIdentity: () => loadOrCreateHostIdentityFile(defaultHostIdentityPath(input.env, "muse-ssh")),
    spawnDaemon: () => {
      launchFilteredDaemon(daemonEntryPath(), input.stateDir, input.env);
    },
    diagnostics: process.stderr,
    upBoundMs: CONTROL_TIMEOUT_MS.up,
    pollMs: 100,
    refusalRetention: "never",
  });
}

async function adoptSshSession(attach: AttachSshSession, workspaceRoot: string) {
  const attached = (await attach(workspaceRoot)) as DaemonAttachResult;
  const client = attached.client;
  try {
    if (attached.refusal !== null) {
      throw attached.refusal;
    }
    const status = await client.status();
    return { client, status };
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function runSshSession(words: readonly string[], input: SshSessionInput, options: SshSessionOptions = {}) {
  const parsed = parseSshSessionArgs(words);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: "", stderr: SSH_SESSION_USAGE };
  }
  try {
    const loadPolicy = options.loadPolicy ?? loadPolicyFile;
    const policy = loadPolicy(defaultPolicyPath(input.stateDir));
    if (policy.mode !== "fail-closed") {
      throw makeRealmError("POLICY_DENIED");
    }
    const selection = selectionOf(parsed.workspace);
    const home = input.env["HOME"];
    if (home === undefined || !home.startsWith("/")) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const xdg = input.env["XDG_CONFIG_HOME"];
    const museConfigDir = xdg !== undefined && xdg.startsWith("/") ? join(xdg, "muse") : join(home, ".config", "muse");
    const attach = options.attach ?? realAttach(input);
    const adopted = await withStartupBudget(adoptSshSession(attach, selection.workspaceRoot), BOOT_BOUNDS.startupBudgetMs);
    try {
      const status = adopted.status;
      if (status.boundRoot !== selection.workspaceRoot || status.sessionId !== selection.sessionId) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      if (status.mode !== "fail-closed") {
        throw makeRealmError("POLICY_DENIED");
      }
      if (status.snapshot.state !== "active") {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
    } finally {
      adopted.client.close();
    }
    const buildRules = options.buildRules ?? buildConfinementRules;
    const built = buildRules({
      root: selection.workspaceRoot,
      stateDir: input.stateDir,
      controlSocket: input.socketPath,
      home,
      museConfigDir,
      landlockAbi: options.landlockAbi ?? LANDLOCK_ABI_UNIX_CONNECT_MIN,
    });
    if (!built.available) {
      throw makeRealmError("POLICY_DENIED");
    }
    const launcherPath = options.launcherPath ?? defaultLauncherPath();
    if (!launcherPresent(launcherPath)) {
      throw makeRealmError("POLICY_DENIED");
    }
    appendAudit(input.stateDir, {
      sessionId: selection.sessionId,
      tool: "status",
      outcome: "ok",
      phase: "admission",
      host: "muse-ssh",
    });
    const spawnConfined = options.spawnConfined ?? defaultSpawnConfined;
    const code = await spawnConfined({
      launcherPath,
      rules: built.rules,
      agent: parsed.agent,
      env: scrubbedEnv(input.env),
      cwd: selection.workspaceRoot,
    });
    return { exitCode: code, stdout: "", stderr: "" };
  } catch (error) {
    const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    return { exitCode: 1, stdout: "", stderr: code + ": " + ERROR_CATALOGUE[code].reason + "\n" };
  }
}

