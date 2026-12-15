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
//
// The Landlock ABI the rules are built for is probed from the host kernel, never assumed:
// the entry (src/cli/main.ts) probes it through the launcher's --probe-abi mode and threads
// the value in; when no value arrives this verb probes the same way itself. On an ABI < 5
// host the rules are built without the unix CONNECT leg, and the admission line records the
// probed ABI and that CONNECT confinement is inactive (landlockConnect: false), so the
// reduced profile is visible to every reader of the audit — never a silent degradation.

import { statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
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
import { buildConfinementRules } from "../host/confinement/landlock-rules.js";
import { defaultPolicyPath } from "../runtime/host-paths.js";
import type { EnvironmentLike } from "../session/paths.js";
import { defaultProbeLandlockAbi, defaultSpawnConfined, type ProbeLandlockAbi } from "./ssh-spawn.js";
import { startBroker, type BrokerHandle, type StartBroker } from "./ssh-broker.js";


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
  // The probed highest Landlock ABI of the host kernel, threaded in by the entry
  // (src/cli/main.ts probes it via probeHostLandlockAbi). There is deliberately no default
  // value: when this is absent the verb probes the host itself through probeLandlockAbi,
  // and a failed probe refuses the session rather than guessing. Tests inject a value here
  // as a test override (landlockAbiTestOverride is the same seam under its explicit name).
  readonly landlockAbi?: number;
  readonly landlockAbiTestOverride?: number;
  // The ABI probe seam (tests only): replaces the launcher --probe-abi call.
  readonly probeLandlockAbi?: ProbeLandlockAbi;
  // The byte-proxy broker seam (Phase 101 revised): starts the per-session broker between
  // the confined agent and the daemon control socket. Absent: the real broker. Any start
  // failure (LOCK_CONFLICT from a live broker or squatter, or any setup error) fails the
  // session closed: it never degrades to a direct daemon CONNECT grant, keeping the broker
  // the sole dialer.
  readonly startBroker?: StartBroker;
}

// Probes the host Landlock ABI through the launcher at launcherPath (its --probe-abi mode is
// the LANDLOCK_CREATE_RULESET_VERSION syscall; Node cannot make that syscall itself).
// Returns undefined when the probe fails: the caller then falls back to probing inside
// runSshSession, whose own probe failure refuses the session with POLICY_DENIED.
function probeHostLandlockAbi(launcherPath: string = defaultLauncherPath()): number | undefined {
  try {
    return defaultProbeLandlockAbi(launcherPath);
  } catch {
    return undefined;
  }
}

// The entry point's ssh-session options: the probed host Landlock ABI, threaded into
// runSshSession so the confinement rules are built for the ABI the host actually reports
// (no CONNECT leg below ABI 5), never for an assumed constant. A failed probe leaves the
// option absent; runSshSession then probes again itself and refuses on failure.
export function sshSessionEntryOptions(): SshSessionOptions {
  const landlockAbi = probeHostLandlockAbi();
  return landlockAbi === undefined ? {} : { landlockAbi };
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
    // The byte-proxy broker (Phase 101 revised): started only after the ACTIVE readback
    // passes, with the daemon control socket as its upstream. Any start failure fails
    // the session closed (outer catch) and never degrades to a direct daemon CONNECT
    // grant; the broker is the sole dialer. The admission line below therefore always
    // records broker:true. The finally below closes it after the agent exits, and on
    // every refusal past this point, so no listener or broker directory leaks. No
    // environment variable is added for the child: it derives the broker path from its session id.
    let broker: BrokerHandle | null = null;
    broker = await (options.startBroker ?? startBroker)({
      sessionId: selection.sessionId,
      upstreamSocketPath: input.socketPath,
    });
    try {
      const launcherPath = options.launcherPath ?? defaultLauncherPath();
      // The probed ABI: the entry's threaded value first, then the explicit test override,
      // then this verb's own probe of the same launcher that will apply the rules. A probe
      // failure throws POLICY_DENIED (defaultProbeLandlockAbi) — no constant is ever assumed.
      const landlockAbi =
        options.landlockAbi ??
        options.landlockAbiTestOverride ??
        (options.probeLandlockAbi ?? defaultProbeLandlockAbi)(launcherPath);
      const buildRules = options.buildRules ?? buildConfinementRules;
      // The agent's own directories, threaded into the rules (main #380): agent bin dir RO,
      // agent state dir (~/.local/share/muse) RW. A relative agent command names no dir.
      const agentCommand = parsed.agent[0];
      const agentBinDir =
        agentCommand !== undefined && isAbsolute(agentCommand) ? dirname(agentCommand) : undefined;
      const built = buildRules({
        root: selection.workspaceRoot,
        stateDir: input.stateDir,
        controlSocket: broker!.socketPath,
        home,
        museConfigDir,
        ...(agentBinDir === undefined ? {} : { agentBinDir }),
        agentStateDir: join(home, ".local", "share", "muse"),
        landlockAbi,
      });
      if (!built.available) {
        throw makeRealmError("POLICY_DENIED");
      }
      if (!launcherPresent(launcherPath)) {
        throw makeRealmError("POLICY_DENIED");
      }
      // The admission line records the confinement profile the session will actually run
      // with: the probed ABI, whether the unix CONNECT leg is active, and that the
      // CONNECT grant names a running broker (broker:true). Below ABI 5
      // landlockConnect is false — the reduced profile is on the record, never silent;
      // a failed broker start fails closed before this line, so broker is never false here.
      appendAudit(input.stateDir, {
        sessionId: selection.sessionId,
        tool: "status",
        outcome: "ok",
        phase: "admission",
        host: "muse-ssh",
        landlockAbi: built.landlockAbi,
        landlockConnect: built.connect,
        broker: broker !== null,
      });
      const spawnConfined = options.spawnConfined ?? defaultSpawnConfined;
      const code = await spawnConfined({
        launcherPath,
        rules: built.rules,
        agent: parsed.agent,
        env: scrubbedEnv(input.env),
        cwd: selection.workspaceRoot,
      });
      // The surfaced status of the session carries the same profile as the audit line.
      return {
        exitCode: code,
        stdout: "",
        stderr: "",
        confinement: { landlockAbi: built.landlockAbi, connect: built.connect },
      };
    } finally {
      if (broker !== null) {
        try {
          await broker.close();
        } catch {
          // A close failure must not mask the session outcome already decided above.
          broker = null;
        }
      }
    }
  } catch (error) {
    const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    return { exitCode: 1, stdout: "", stderr: code + ": " + ERROR_CATALOGUE[code].reason + "\n" };
  }
}

