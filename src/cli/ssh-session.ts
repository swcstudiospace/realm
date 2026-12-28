// realm ssh-session (Phase 88): the SSH forced-command entry for the muse-ssh host. sshd runs
// this verb for the Muse key only (the per-key forced command the ssh-forced-command install
// recipe writes), so this process is the root of the agent session: every check below runs
// before the agent is spawned, and any refusal exits nonzero with the agent never started.
//
// The agent gets a private temporary directory (TMPDIR) and a private configuration home
// (XDG_CONFIG_HOME, see ssh-agent-config.ts), both removed when the session ends.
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
// the value in; when no value arrives this verb probes the same way itself. The unix
// CONNECT leg needs the right that restricts unix-socket connect by path (Landlock ABI 9,
// kernel 7.1): at ABI >= 9 the entry also probes the right itself through the launcher's
// --probe-connect-unix mode and threads the answer in, and this verb probes it the same way
// when no answer arrives; below ABI 9 the answer cannot change the rules. Without the right
// the rules are built without the leg. That reduced profile leaves unix sockets unrestricted,
// so a confined agent can reach the user's sockets (systemd-run --user among them) and the
// session is NOT a host boundary: it is refused with POLICY_DENIED unless the policy accepts it
// (allowUnrestrictedUnixSockets), and an accepted one is recorded on the admission line
// (landlockConnect: false, hostBoundary: false).

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { appendAudit } from "../audit/log.js";
import { defaultHostIdentityPath, loadOrCreateHostIdentityFile } from "../capability/host-identity.js";
import type { DirectoryGrant, Policy } from "../contract/validate.js";
import { grantStatusAt, overlapsProtectedPath, resolveEffectiveGrants } from "../core/directory-grants.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { loadPolicyFile } from "../core/policy.js";
import { PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { DirectoryGrantStore, neverGrantablePaths } from "../session/directory-grant-store.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { connectDaemon, selectionOf } from "../daemon/client.js";
import { launchFilteredDaemon } from "../daemon/launch.js";
import { resolveAgentPath } from "../host/agent-path.js";
import { createDaemonAttach, type DaemonAttachResult } from "../host/attach.js";
import { BOOT_BOUNDS, withStartupBudget } from "../host/boot.js";
import { buildConfinementRules, LANDLOCK_ABI_UNIX_CONNECT_MIN, STARTUP_SKILL_ROOTS } from "../host/confinement/landlock-rules.js";
import { defaultPolicyPath } from "../runtime/host-paths.js";
import type { EnvironmentLike } from "../session/paths.js";
import { writeSessionAgentConfig } from "./ssh-agent-config.js";
import {
  defaultProbeLandlockAbi,
  defaultProbeLandlockConnectUnix,
  defaultSpawnConfined,
  type ProbeLandlockAbi,
  type ProbeLandlockConnectUnix,
} from "./ssh-spawn.js";
import { brokerRuntimeDirFor, startBroker, type StartBroker } from "./ssh-broker.js";


export interface SshSessionInput {
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  readonly socketPath: string;
  // The process working directory the entry started in (src/cli/main.ts supplies
  // process.cwd()). Only the pin form (`-- agent...`) needs it: when absent, pin
  // discovery is unavailable and the pin form is a usage refusal, while the
  // explicit `--workspace` form is unaffected.
  readonly cwd?: string;
  // The configured secret and sandbox state roots, which no directory grant may cover.
  readonly protectedRoots?: readonly string[];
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
  // Whether the host kernel implements the unix CONNECT right itself, threaded in by the
  // entry alongside the ABI (it probes via probeHostLandlockConnectUnix). Deliberately no
  // default either: when absent and the ABI could include the CONNECT leg, the verb probes
  // the host itself through probeLandlockConnectUnix, and a failed probe refuses the
  // session rather than guessing. Below the ABI minimum the value is never consulted.
  // Tests inject a value here as a test override (landlockConnectUnixTestOverride is the
  // same seam under its explicit name).
  readonly landlockConnectUnix?: boolean;
  readonly landlockConnectUnixTestOverride?: boolean;
  // The CONNECT-right probe seam (tests only): replaces the launcher
  // --probe-connect-unix call.
  readonly probeLandlockConnectUnix?: ProbeLandlockConnectUnix;
  // The filtering broker seam (Phase 101 revised): starts the per-session broker between
  // the confined agent and the daemon control socket. Absent: the real broker. Any start
  // failure (LOCK_CONFLICT from a live broker or squatter, or any setup error) fails the
  // session closed: it never degrades to a direct daemon CONNECT grant, keeping the broker
  // the sole dialer.
  readonly startBroker?: StartBroker;
  // The agent resolution seam (tests only): replaces the PATH/wrapper-hop lookup
  // (default: resolveAgentPath over this verb's PATH).
  readonly resolveAgent?: (agent: string, pathDirs: readonly string[]) => string;
  // The directory-grant read seam: the session's grant records from the daemon's store
  // under the state directory. Absent: DirectoryGrantStore over input.stateDir. A test
  // injects records (or a throw, for the unreadable-store case) here.
  readonly directoryGrants?: (stateDir: string, sessionId: string) => readonly DirectoryGrant[];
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

// Probes whether the host kernel implements the unix CONNECT right, through the launcher
// at launcherPath (its --probe-connect-unix mode attempts the ruleset creation the right
// gates; Node cannot make that syscall itself). Returns undefined when the probe fails,
// with the same fallback contract as probeHostLandlockAbi.
function probeHostLandlockConnectUnix(launcherPath: string = defaultLauncherPath()): boolean | undefined {
  try {
    return defaultProbeLandlockConnectUnix(launcherPath);
  } catch {
    return undefined;
  }
}

// The entry point's ssh-session options: the probed host Landlock ABI, threaded into
// runSshSession so the confinement rules are built for the ABI the host actually reports
// (no CONNECT leg below ABI 9), never for an assumed constant. A failed probe leaves the
// option absent; runSshSession then probes again itself and refuses on failure. When the
// ABI could include the CONNECT leg, the CONNECT right is probed and threaded the same way.
export function sshSessionEntryOptions(): SshSessionOptions {
  const landlockAbi = probeHostLandlockAbi();
  if (landlockAbi === undefined) {
    return {};
  }
  if (landlockAbi < LANDLOCK_ABI_UNIX_CONNECT_MIN) {
    return { landlockAbi };
  }
  const landlockConnectUnix = probeHostLandlockConnectUnix();
  return landlockConnectUnix === undefined ? { landlockAbi } : { landlockAbi, landlockConnectUnix };
}

const SSH_SESSION_USAGE =
  "usage: realm ssh-session --workspace absolute-path -- agent-command [args...]\n" +
  "       realm ssh-session -- agent-command [args...]\n" +
  "  pin form: the workspace is discovered from a .realm-muse-pin file in the cwd or an ancestor directory\n";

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

// The agent's exact startup config files under home, enumerated host-side before confinement:
// the personal rules file plus <closed skill root>/<name>/SKILL.md for every installed skill
// (STARTUP_SKILL_ROOTS, the same closed set the rules builder validates against). A missing
// root or file grants nothing; a file that is itself a symlink is never named, so a rule
// cannot reach its target (symlinked skill directories still count). Names with
// control characters are skipped here — the rules file is line-based and the builder would
// refuse them. No env-skip is used instead: the agent's foreign-personal-context kill switch
// covers only the .claude/.codex roots, leaving the remaining roots' denied reads fatal.
function startupReadFilesOf(home: string): readonly string[] {
  const files: string[] = [];
  const pushIfFile = (path: string): void => {
    try {
      if (lstatSync(path).isFile()) {
        files.push(path);
      }
    } catch {
      // Absent startup source: granting nothing is the safe outcome.
    }
  };
  pushIfFile(join(home, ".claude", "CLAUDE.md"));
  for (const root of STARTUP_SKILL_ROOTS) {
    const dir = join(home, ...root.split("/"));
    let names: readonly string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of [...names].sort()) {
      if (name.includes("\n") || name.includes("\r") || name.includes("\0")) {
        continue;
      }
      pushIfFile(join(dir, name, "SKILL.md"));
    }
  }
  return [...new Set(files)].sort();
}

// The running realm install's own code subtrees, derived host-side from this module's
// realpath (the built layout is <install>/dist/src/cli/ssh-session.js, so the dist tree
// is two levels above this file's directory and node_modules sits beside it under the
// install root). Only real directories under the install root are returned, and only in
// that dist layout (a source-tree run names no dist directory and grants nothing):
// no repository path is hardcoded. The confined realm MCP child loads exactly these
// trees under node, and without the read-only grants the load dies with EACCES.
function realmInstallReadDirs(): readonly string[] {
  let moduleReal: string;
  try {
    moduleReal = realpathSync(decodeURIComponent(new URL(import.meta.url).pathname));
  } catch {
    return [];
  }
  const moduleDir = dirname(moduleReal);
  const distDir = join(moduleDir, "..", "..");
  if (basename(distDir) !== "dist") {
    return [];
  }
  let installRoot: string;
  try {
    installRoot = realpathSync(join(distDir, ".."));
  } catch {
    return [];
  }
  const within = (parent: string, child: string): boolean =>
    child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
  const dirs: string[] = [];
  for (const candidate of [distDir, join(installRoot, "node_modules")]) {
    try {
      const real = realpathSync(candidate);
      if (statSync(real).isDirectory() && within(installRoot, real)) {
        dirs.push(real);
      }
    } catch {
      // Absent install subtree (a bundled install has no node_modules): grant nothing.
    }
  }
  return dirs;
}

// Creates <stateDir>/hosts/muse-ssh-active host-side when absent, refusing a symlinked
// or non-directory component (the presence module's trust style). The launcher requires
// every RW path to exist and fails closed (exit 97) otherwise, so without this the
// first-ever session on a fresh state directory would die before the agent starts; the
// confined MCP child then only writes inside the already-existing directory.
function ensureMuseSshActiveDir(stateDir: string): void {
  for (const dir of [join(stateDir, "hosts"), join(stateDir, "hosts", "muse-ssh-active")]) {
    let stat: Stats;
    try {
      stat = lstatSync(dir);
    } catch {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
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

// The confined agent's sandbox-probe skip: under Landlock confinement the agent's bwrap
// probe helper dies writing uid_map (EACCES), so the confined argv carries exactly this
// flag, ahead of the caller's own args. Realm's Landlock rules remain the confinement;
// this only skips the agent's inner probe. This verb is the muse-ssh entry, so no other
// host or launch path gains the flag. An exact flag already present is not duplicated.
// The flag is Muse-specific (a bystander binary refuses on the unknown switch when it
// arrives through an env hop), so it is inserted only for the closed Muse family: the
// resolved agent's basename is `muse`, `muse-launcher`, or a `muse-bin` build binary.
// Every other resolved agent (an `/usr/bin/env` hop, another agent entirely) spawns
// with its argv unchanged.
const CONFINED_AGENT_DISABLE_SANDBOX_FLAG = "--disable-sandbox";

function isSandboxSkipAgent(resolvedAgent: string): boolean {
  const base = basename(resolvedAgent);
  return base === "muse" || base === "muse-launcher" || base.startsWith("muse-bin");
}

function confinedAgentArgv(resolvedAgent: string, agentArgs: readonly string[]): readonly string[] {
  if (!isSandboxSkipAgent(resolvedAgent)) {
    return [resolvedAgent, ...agentArgs];
  }
  return agentArgs.includes(CONFINED_AGENT_DISABLE_SANDBOX_FLAG)
    ? [resolvedAgent, ...agentArgs]
    : [resolvedAgent, CONFINED_AGENT_DISABLE_SANDBOX_FLAG, ...agentArgs];
}

interface ParsedSshSession {
  // The explicit `--workspace` value, or undefined for the pin form (`-- agent...`),
  // where the workspace is discovered from the cwd instead (resolvePinWorkspace).
  readonly workspace: string | undefined;
  readonly agent: readonly string[];
}

function isValidAgentWords(agent: readonly string[]): boolean {
  return (
    agent.length > 0 &&
    agent.every((word) => word.length > 0 && !word.includes("\n") && !word.includes("\r") && !word.includes("\0"))
  );
}

function parseSshSessionArgs(words: readonly string[]): ParsedSshSession | undefined {
  // Pin form: `realm ssh-session -- agent-command [args...]`. The workspace is not
  // named here; runSshSession discovers it from the cwd (see resolvePinWorkspace).
  if (words[0] === "--") {
    const agent = words.slice(1);
    return isValidAgentWords(agent) ? { workspace: undefined, agent } : undefined;
  }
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
  if (!isValidAgentWords(agent)) {
    return undefined;
  }
  return { workspace, agent };
}

// Folder pin (Phase 102): the file `realm ssh-session -- agent...` discovers the
// workspace from. Walk the cwd and its ancestors, at most PIN_MAX_DIRS directories
// and stopping after the filesystem root, looking for this name.
const PIN_FILENAME = ".realm-muse-pin";
const PIN_MAX_DIRS = 16;
const PIN_MAX_BYTES = 4096;

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

// Resolves the workspace for the pin form from `cwd`. The nearest pin file wins:
// the walk stops at the first `.realm-muse-pin` found, and that candidate must be
// trustworthy on its own — a regular file (per lstat, so a symlink is refused, never
// followed), at most PIN_MAX_BYTES bytes, and owned by the effective uid when the
// process can report one (the ssh-broker isPrivateDir trust style: lstat plus uid).
// A present-but-invalid pin (symlink, non-file, oversize, wrong owner, unreadable,
// non-absolute or multi-line content, or a workspace that does not canonicalize)
// refuses the session with SCHEMA_INVALID; it never falls through to a higher
// ancestor pin, so a pin planted nearer the cwd cannot be skipped by ignoring it.
// Returns undefined only when no pin exists within the search bound.
// Content: surrounding whitespace is trimmed; an empty file names the pin's own
// directory, a single-line absolute path names that path. The chosen workspace is
// canonicalized with realpathSync before it reaches any downstream gate.
function resolvePinWorkspace(cwd: string): string | undefined {
  if (!isAbsolute(cwd)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const geteuid = (process as unknown as { geteuid?: () => number }).geteuid;
  let dir = cwd;
  for (let depth = 0; depth !== PIN_MAX_DIRS; depth++) {
    const candidate = join(dir, PIN_FILENAME);
    let stat: Stats;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = dirname(dir);
        if (parent === dir) {
          return undefined;
        }
        dir = parent;
        continue;
      }
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > PIN_MAX_BYTES) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (typeof geteuid === "function" && stat.uid !== geteuid()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    let content: string;
    try {
      content = readFileSync(candidate, "utf8");
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const trimmed = content.trim();
    if (trimmed.includes("\n") || trimmed.includes("\r") || trimmed.includes("\0")) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    let chosen: string;
    if (trimmed === "") {
      chosen = dir;
    } else if (isAbsolute(trimmed)) {
      chosen = trimmed;
    } else {
      throw makeRealmError("SCHEMA_INVALID");
    }
    try {
      return realpathSync(chosen);
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
  return undefined;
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
  if (parsed.workspace === undefined && input.cwd === undefined) {
    return { exitCode: 2, stdout: "", stderr: SSH_SESSION_USAGE };
  }
  try {
    const loadPolicy = options.loadPolicy ?? loadPolicyFile;
    const policy = loadPolicy(defaultPolicyPath(input.stateDir));
    if (policy.mode !== "fail-closed") {
      throw makeRealmError("POLICY_DENIED");
    }
    let workspace: string;
    if (parsed.workspace !== undefined) {
      workspace = parsed.workspace;
    } else if (input.cwd !== undefined) {
      const pinned = resolvePinWorkspace(input.cwd);
      if (pinned === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      workspace = pinned;
    } else {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const selection = selectionOf(workspace);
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
    // The filtering broker (Phase 101 revised): started only after the ACTIVE readback
    // passes, with the daemon control socket as its upstream. Any start failure fails
    // the session closed (outer catch) and never degrades to a direct daemon CONNECT
    // grant; the broker is the sole dialer. The admission line below therefore always
    // records broker:true. The finally below closes it after the agent exits, and on
    // every refusal past this point, so no listener or broker directory leaks. No
    // environment variable is added for the child: it derives the broker path from its session id.
    const broker = await (options.startBroker ?? startBroker)({
      sessionId: selection.sessionId,
      workspaceRoot: selection.workspaceRoot,
      upstreamSocketPath: input.socketPath,
      env: input.env,
    });
    // Per-session private directories (temporary space and configuration home).
    const privateDirs: string[] = [];
    const privateDir = (prefix: string): string => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      privateDirs.push(dir);
      return dir;
    };
    try {
      const launcherPath = options.launcherPath ?? defaultLauncherPath();
      // The probed ABI: the entry's threaded value first, then the explicit test override,
      // then this verb's own probe of the same launcher that will apply the rules. A probe
      // failure throws POLICY_DENIED (defaultProbeLandlockAbi) — no constant is ever assumed.
      const landlockAbi =
        options.landlockAbi ??
        options.landlockAbiTestOverride ??
        (options.probeLandlockAbi ?? defaultProbeLandlockAbi)(launcherPath);
      // The CONNECT right, resolved the same way — but probed only when the ABI could
      // include the leg: below LANDLOCK_ABI_UNIX_CONNECT_MIN the leg is dropped on the ABI
      // alone and the probe's answer cannot change the rules, so the value is simply
      // false there and no probe runs. A probe failure at or above the minimum throws
      // POLICY_DENIED (defaultProbeLandlockConnectUnix): the right is never inferred
      // from the ABI number.
      const landlockConnectUnix =
        landlockAbi >= LANDLOCK_ABI_UNIX_CONNECT_MIN
          ? (options.landlockConnectUnix ??
            options.landlockConnectUnixTestOverride ??
            (options.probeLandlockConnectUnix ?? defaultProbeLandlockConnectUnix)(launcherPath))
          : false;
      const buildRules = options.buildRules ?? buildConfinementRules;
      // The agent command resolves to an absolute executable path before the rules are
      // built (a bare name through this verb's PATH, following the one wrapper hop to the
      // real binary: the grant must cover the binary the confined exec actually reaches,
      // not the wrapper on PATH). An unresolvable agent refuses the session. The directory
      // holding the resolved agent is granted read-only (the native launcher maps RO to
      // EXECUTE): agent installs live outside the system paths (~/.local/bin for Muse),
      // so without the grant the confined exec dies with Landlock EACCES (ssh exit 126,
      // SPE-48298). The agent's per-user state directory under home
      // (~/.local/share/muse) is granted read-write: the agent writes its session state
      // there continuously, and a read-only state dir would trade the exec failure for a
      // later write failure. The muse-ssh active marker directory under stateDir is the
      // one stateDir subtree granted read-write (the confined MCP process writes its
      // live marker there); the rules builder validates its exact shape, and it is
      // created host-side below because the launcher fails closed on a missing RW
      // path. The running install's own dist and node_modules trees are granted
      // read-only (derived from this module's realpath): the confined realm MCP
      // child loads its module graph from them and dies with EACCES without the
      // grant. The /proc subtree grant rides the builder's system read-only paths.
      // This session runs the write-deny model (writeDenyRootRead below): the builder
      // grants one RO subtree on "/" and drops every covered per-path read grant (system
      // dirs, /proc, install trees, agent binary dir, startup files, LIST anchors), while
      // writes stay only on the RW set. The derivations above are still passed so the
      // closed-set validations run; the covered entries drop at build time. Same-uid
      // disclosure: the confined agent can read any file the user can read — confinement
      // protects writes outside the RW set only (see the builder header).
      const agentCommand = parsed.agent[0];
      if (agentCommand === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const resolveAgent = options.resolveAgent ?? resolveAgentPath;
      const resolvedAgent = resolveAgent(agentCommand, (input.env["PATH"] ?? "").split(":"));
      const agentBinDir = dirname(resolvedAgent);
      ensureMuseSshActiveDir(input.stateDir);
      const tmpDir = privateDir("realm-ssh-tmp-");
      const configHome = privateDir("realm-ssh-config-");
      writeSessionAgentConfig({
        sourceHome: dirname(museConfigDir),
        targetHome: configHome,
        runtimeDir: brokerRuntimeDirFor(input.env),
      });
      // The session's directory grants (Realm for AI Surfaces): read from the daemon's
      // grant store under the state directory — this verb runs host-side in the daemon's
      // trust domain, and the store is the daemon-owned record (the read-only
      // directory-grants control query serves other callers). Each active grant's
      // directory is re-pinned against the identity recorded at grant time: a directory
      // swapped after the grant (a different device or inode at the path) refuses the
      // session with POLICY_DENIED, so the confinement never covers a directory the
      // owner did not grant. A store that cannot be read grants nothing, and the failure
      // is recorded on the admission line (grantsUnreadable) rather than widening on a guess.
      const loadGrants =
        options.directoryGrants ?? ((dir: string, sid: string): readonly DirectoryGrant[] => new DirectoryGrantStore(dir).load(sid));
      let grantRecords: readonly DirectoryGrant[] = [];
      let grantsUnreadable = false;
      try {
        grantRecords = loadGrants(input.stateDir, selection.sessionId);
      } catch {
        grantsUnreadable = true;
      }
      const grantsNow = Date.now();
      for (const grant of grantRecords) {
        if (grantStatusAt(grant, grantsNow) !== "active") {
          continue;
        }
        verifyPinnedAt(new PinnedRoot(grant.path, grant.dev, grant.ino), grant.path);
      }
      const resolvedGrants = resolveEffectiveGrants(grantRecords, selection.workspaceRoot, grantsNow);
      // buildRules compares paths as given; a protected directory behind a symlink is caught here by its real path.
      const neverGrantable = neverGrantablePaths(input.stateDir, [broker.socketPath, ...(input.protectedRoots ?? [])], home, input.env["XDG_CONFIG_HOME"]);
      if (resolvedGrants.grants.some((grant) => overlapsProtectedPath(grant.path, neverGrantable))) {
        throw makeRealmError("POLICY_DENIED");
      }
      const built = buildRules({
        root: selection.workspaceRoot,
        stateDir: input.stateDir,
        controlSocket: broker.socketPath,
        home,
        tmpDir,
        museConfigDir,
        agentBinDir,
        agentStateDir: join(home, ".local", "share", "muse"),
        museSshActiveDir: join(input.stateDir, "hosts", "muse-ssh-active"),
        startupReadFiles: startupReadFilesOf(home),
        installReadDirs: realmInstallReadDirs(),
        writeDenyRootRead: true,
        landlockAbi,
        landlockConnectUnix,
        additionalDirs: resolvedGrants.grants.map((grant) => ({ path: grant.path, scope: grant.scope })),
      });
      if (!built.available) {
        throw makeRealmError("POLICY_DENIED");
      }
      // Without the CONNECT leg the confined agent can dial any unix socket the user can, so
      // it can leave the confinement (systemd-run --user): not a host boundary.
      if (!built.connect && policy.allowUnrestrictedUnixSockets !== true) {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "POLICY_DENIED: this kernel cannot restrict unix sockets for the confined agent, so the session " +
            "would not be a host boundary; set allowUnrestrictedUnixSockets to true in the policy to accept that\n",
        };
      }
      if (!launcherPresent(launcherPath)) {
        throw makeRealmError("POLICY_DENIED");
      }
      // The admission line records the confinement profile the session will actually run
      // with: the probed ABI, whether the unix CONNECT leg is active, and that the
      // CONNECT grant names a running broker (broker:true). On a kernel without the
      // CONNECT right landlockConnect is false and hostBoundary false: the accepted reduced
      // profile is on the record, never silent; a failed broker start fails closed before this line, so broker is
      // never false here.
      appendAudit(input.stateDir, {
        sessionId: selection.sessionId,
        tool: "status",
        outcome: "ok",
        phase: "admission",
        host: "muse-ssh",
        landlockAbi: built.landlockAbi,
        landlockConnect: built.connect,
        ...(built.connect ? {} : { hostBoundary: false }),
        broker: true,
        // The grants folded into this session's rules, each with its id, full path, scope
        // and lifetime kind, and the ids deduped away (inside the root, so already
        // covered): the admission line is where a reader learns what the confinement
        // actually covers beyond the root. Absent when no grant applies, so a session
        // without grants keeps the pre-grant line shape.
        ...(resolvedGrants.grants.length === 0
          ? {}
          : {
              grants: resolvedGrants.grants.map((grant) => ({
                id: grant.id,
                path: grant.path,
                scope: grant.scope,
                lifetime: grant.lifetime.kind,
              })),
            }),
        ...(resolvedGrants.deduped.length === 0 ? {} : { grantsDeduped: resolvedGrants.deduped }),
        ...(grantsUnreadable ? { grantsUnreadable: true } : {}),
      });
      const spawnConfined = options.spawnConfined ?? defaultSpawnConfined;
      const code = await spawnConfined({
        launcherPath,
        rules: built.rules,
        agent: confinedAgentArgv(resolvedAgent, parsed.agent.slice(1)),
        env: { ...scrubbedEnv(input.env), TMPDIR: tmpDir, XDG_CONFIG_HOME: configHome },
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
      for (const dir of privateDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
      try {
        await broker.close();
      } catch {
        // A close failure must not mask the session outcome already decided above.
      }
    }
  } catch (error) {
    const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    return { exitCode: 1, stdout: "", stderr: code + ": " + ERROR_CATALOGUE[code].reason + "\n" };
  }
}

