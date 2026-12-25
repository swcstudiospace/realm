#!/usr/bin/env node
// Realm CLI (CLI-01, CLI-02; P6-D1, P6-D5, P6-D7, P6-D9, P6-D12, P6-D13). One module
// parses argv into up, down, status, doctor, mcp, and acp; dials the control socket with every
// request bounded by its CONTROL_TIMEOUT_MS; spawns the detached daemon with node:child_process
// argv form (no shell) when no daemon answers; probes Podman first on up with a bounded
// wait and never spawns on probe failure; and serves the Phase 5 MCP server over stdio for
// mcp through a daemon client, so every tool call crosses the shared daemon. Exit codes: 0
// success, 1 catalogue-coded failure, 2 usage error. Machine-readable codes go to stdout, human
// reasons to stderr; no env value is ever printed. Only runCli's caller supplies the environment
// (main hands over the host environment once, at the entry edge), so every command path stays
// hermetic under test.

import type { runAcpOverStdio } from "../acp/stdio.js";
import { createJsonRpc, type AnchorRpc } from "../audit/anchor.js";
import { dialWithin } from "../core/timeout.js";
import { ERROR_CATALOGUE, ERROR_CODES, RealmError, type ErrorCode } from "../core/errors.js";
import { STATUS_LABELS } from "../core/status.js";
import { packageVersion } from "../core/package-version.js";
import {
  isControlErrorDetail,
  sendRequest,
  CONTROL_TIMEOUT_MS,
  SOCKET_TIMEOUT_MS,
  type ControlReply,
  type ControlRequest,
  type ControlSelection,
} from "../daemon/channel.js";
import { connectDaemon, selectionOf, type ConnectDaemonOptions, type DaemonClient, type DaemonStatus } from "../daemon/client.js";
import { defaultHostIdentityPath, loadOrCreateHostIdentityFile } from "../capability/host-identity.js";
import { ensureDaemon, daemonAnswers, daemonLogPath, reportingStartFailure } from "../daemon/ensure.js";
import { defaultSpawnDaemon, launchFilteredDaemon, type SpawnDaemon } from "../daemon/launch.js";
import { formatDiagnoseLine, startDiagnose } from "../daemon/diagnose.js";
import { newCorrelationId } from "../observe/ids.js";
import { defaultRunCommand, runChecks, type DoctorOptions } from "../doctor/checks.js";
import { applySafeFixes, FixRefusal, type FixAction } from "../doctor/fix.js";
import { runHeal } from "../doctor/heal.js";
import { runtimeChecks } from "../doctor/runtime-checks.js";
import type { createMcpServer } from "../mcp/server.js";
import { loadRuntimeConfig, retiredKeyNotes, type RuntimeConfig } from "../runtime/config.js";
import { readRuntimeConfigFile } from "../runtime/config-file.js";
import { defaultPolicyPath, isDirectEntry, resolveConfigPath } from "../runtime/host-paths.js";
import { HOST_RUNTIMES } from "../host/runtimes.js";
import { systemTimers } from "../host/boot-driver.js";
import { HOST_IDS, type HostId, type HostRuntimeEntry, type HostTimers } from "../host/types.js";
import { resolveSkillDirs } from "../knowledge/local.js";
import { resolveSubstrateConfig } from "../knowledge/substrate.js";
import type { LibpodClient } from "../runtime/libpod-client.js";
import type { Policy } from "../contract/validate.js";
import {
  probePodman,
  type ConnectSocket,
  type PodmanProbeResult,
  type RunCommand,
} from "../runtime/podman-probe.js";
import { controlSocketPath, type EnvironmentLike } from "../session/paths.js";
import { parseAnchorArgs, parseAnchorKeyArgs, runAnchor, runAnchorKey } from "./anchor.js";
import { runAuditCommand } from "./audit.js";
import { runCheckpointCommand } from "./checkpoint.js";
import { runRollbackCommand } from "./rollback.js";
import { runBreakGlassCommand } from "./break-glass.js";
import { runGrantDirCommand } from "./grant-dir.js";
import { runBrokerCommand } from "./broker.js";
import { runEventsCommand } from "./events.js";
import { runConfinementCommand } from "./confinement.js";
import { runLeaseCommand } from "./lease.js";
import { runCrewCommand } from "./crew.js";
import { runPreflightCommand } from "./preflight.js";
import { runResetCommand } from "./reset.js";
import { runDriftCommand } from "./drift.js";
import { runVerifyCleanCommand } from "./verify-clean.js";
import { runHostCommand } from "./host.js";
import { runStdioHost, type StdioHostFormat, type StdioSignal, type StdioSignals } from "./stdio-host.js";
import { runSshSession, sshSessionEntryOptions } from "./ssh-session.js";
import { INIT_USAGE, InitRefusal, parseInitArgs, runInitWithHosts } from "./init.js";

export const CLI_COMMANDS = ["init", "up", "down", "status", "doctor", "heal", "mcp", "acp", "ssh-session", "anchor", "audit", "metrics", "checkpoint", "host", "rollback", "preflight", "broker", "events", "confinement", "lease", "reset", "drift", "verify-clean", "break-glass", "grant-dir", "crew"] as const;
export type CliCommand = (typeof CLI_COMMANDS)[number];

const USAGE =
  "Usage: realm <init|up|down|status|doctor|heal|mcp|acp|ssh-session|anchor|audit|metrics|checkpoint|host|rollback|preflight|broker|events|confinement|lease|reset|drift|verify-clean|break-glass|grant-dir|crew> (realm init --image <name@sha256:digest> [--workspace <absolute path>] [--state-dir <absolute path>]; realm up|down|metrics [--workspace <absolute path>]; realm status [--workspace <absolute path>] [--minimal]; realm mcp|acp [--workspace <absolute path>] [--host <id>] [--reattach]; realm ssh-session --workspace <absolute path> -- <agent argv...>; realm doctor [--workspace <absolute path> | --fix [--dry-run]]; realm heal [--workspace <absolute path>] [--dry-run]; realm anchor --session <id> [--publish] [--rpc <url>] | realm anchor key --pubkey; realm audit verify [--file <path> | --session <id>] [--head <seq>:<sha256>] [--anchor <record.json>] | realm audit proof --session <id> --seq <n> [--anchor <record.json>]; realm checkpoint create|restore --workspace <absolute path> --id <checkpointId>; realm host <list|detect|status|install|uninstall|setup> [<host> ...] [--dry-run] [--config-home <absolute path>] [--workspace <absolute path> --key-line <key line>]; realm host token <status|rotate> [--revoke-previous]; realm rollback --workspace <absolute path> --to <seq> [--yes <digest>]; realm preflight --workspace <absolute path> [--ttl-seconds <seconds>] | realm preflight --verify <receipt file> --workspace <absolute path>; realm broker list --workspace <absolute path>; realm events tail [--since <seq>] [--session <id>] [--json]; realm confinement derive --graph <file> [--json] | realm confinement phase [--workspace <absolute path>] [--to <phase>] | realm confinement prove [--workspace <absolute path>] [--json] | realm confinement prove --verify <proof file>; realm lease <status|acquire|renew|release|verify> ...; realm reset plan|run|rollback|status --session <id> [--confirm <inventory digest>]; realm drift [--json] [--workspace <absolute path>]; realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--timeout-ms <ms>] -- <argv...> | realm verify-clean --verify <receipt file>; realm break-glass request --grant <host:port|absolute path> --reason <text> --ttl <seconds> | approve <request-id> [--ttl <seconds>] | list | status | revoke <request-id> | realm grant-dir add --workspace <absolute path> --path <absolute dir> --reason <text> [--scope read-only|read-write] [--standing | --ttl <seconds>] | list | status | revoke <grant-id> | realm crew create --member <role>=<absolute workspace path> ... | realm crew status [--crew <id>] | realm crew handoff --crew <id> --token <fencing token> | realm crew dissolve --crew <id> | realm crew verify <receipt file>)";
const RETRY_INTERVAL_MS = 25;
const MCP_POLL_INTERVAL_MS = 100;

// The signal seam of the stdio sessions: the process's own signals and exit. The default exit does not return.
const PROCESS_SIGNALS: StdioSignals = {
  once: (signal: StdioSignal, handler: () => void) => {
    process.once(signal, handler);
    return () => {
      process.removeListener(signal, handler);
    };
  },
  exit: (code) => {
    process.exit(code);
  },
};

function isCliCommand(value: string): value is CliCommand {
  return (CLI_COMMANDS as readonly string[]).includes(value);
}

interface ParsedArgv {
  readonly command: CliCommand;
  readonly workspace: string | undefined;
  // The words after `init`, `doctor`, `anchor`, `audit`, `checkpoint`, `host`, `rollback`, `preflight`, `broker`, `events`, `confinement`, `lease`, `reset`, `drift`, `verify-clean` or `crew`; empty for every other command.
  readonly words: readonly string[];
  // realm mcp and realm acp only: the canonical mcp-config host id of --host, and whether --reattach was given.
  readonly host: HostId | undefined;
  readonly reattach: boolean;
  // realm status only: --minimal (the two-state external view, Phase 93).
  readonly minimal: boolean;
}

// The canonical ids a stdio session may name with --host: the mcp-config hosts. An alias, a differently cased name, an unknown id
// and an extension host (omp, whose markers its plugin writes) all fail here.
function stdioHostOf(value: string): HostId | undefined {
  return HOST_IDS.find((id) => id === value && HOST_RUNTIMES[id].integration === "mcp-config");
}

// realm mcp and realm acp take --workspace <path>, --host <id> and --reattach in any order, each at most once.
function parseStdioArgv(command: "mcp" | "acp", rest: readonly string[]): ParsedArgv | undefined {
  let workspace: string | undefined;
  let host: HostId | undefined;
  let reattach = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--reattach") {
      if (reattach) {
        return undefined;
      }
      reattach = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) {
      return undefined;
    }
    if (flag === "--workspace" && workspace === undefined) {
      workspace = value;
    } else if (flag === "--host" && host === undefined) {
      host = stdioHostOf(value);
      if (host === undefined) {
        return undefined;
      }
    } else {
      return undefined;
    }
    index += 1;
  }
  return { command, workspace, words: [], host, reattach, minimal: false };
}

// `up`, `down` and `metrics` take no arguments or `--workspace <path>`; `status` also takes `--minimal`, each flag at most
// once in any order. `mcp` and `acp` also take `--host <id>` and `--reattach`. `init`, `anchor`, `audit`, `checkpoint`,
// `host`, `rollback`, `preflight`, `broker`, `events`, `confinement`, `lease`, `reset`, `drift`, `verify-clean` and `crew` take their own words. `doctor` takes --workspace <path>, --fix [--dry-run], or no flags.
function parseArgv(argv: readonly string[]): ParsedArgv | undefined {
  const [command, ...rest] = argv;
  if (command === undefined || !isCliCommand(command)) {
    return undefined;
  }
  if (command === "init" || command === "anchor" || command === "audit" || command === "checkpoint" || command === "host" || command === "rollback" || command === "preflight" || command === "broker" || command === "events" || command === "confinement" || command === "lease" || command === "reset" || command === "drift" || command === "verify-clean" || command === "break-glass" || command === "grant-dir" || command === "crew" || command === "ssh-session") {
    return { command, workspace: undefined, words: rest, host: undefined, reattach: false, minimal: false };
  }
  if (command === "mcp" || command === "acp") {
    return parseStdioArgv(command, rest);
  }
  if (command === "doctor") {
    if (rest.length === 0 || (rest[0] === "--fix" && (rest.length === 1 || (rest.length === 2 && rest[1] === "--dry-run")))) {
      return { command, workspace: undefined, words: rest, host: undefined, reattach: false, minimal: false };
    }
    if (rest.length === 2 && rest[0] === "--workspace" && rest[1] !== undefined) {
      return { command, workspace: rest[1], words: [], host: undefined, reattach: false, minimal: false };
    }
    return undefined;
  }
  if (command === "heal") {
    // realm heal takes --workspace <path> and --dry-run, each at most once in any order.
    let workspace: string | undefined;
    let dryRun = false;
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index];
      if (flag === "--dry-run") {
        if (dryRun) {
          return undefined;
        }
        dryRun = true;
        continue;
      }
      const value = rest[index + 1];
      if (flag === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
        index += 1;
        continue;
      }
      return undefined;
    }
    return { command, workspace, words: dryRun ? ["--dry-run"] : [], host: undefined, reattach: false, minimal: false };
  }
  if (command === "status") {
    let workspace: string | undefined;
    let minimal = false;
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index];
      if (flag === "--minimal") {
        if (minimal) {
          return undefined;
        }
        minimal = true;
        continue;
      }
      const value = rest[index + 1];
      if (flag === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
        index += 1;
        continue;
      }
      return undefined;
    }
    return { command, workspace, words: [], host: undefined, reattach: false, minimal };
  }
  if (rest.length === 0) {
    return { command, workspace: undefined, words: [], host: undefined, reattach: false, minimal: false };
  }
  const [flag, value] = rest;
  if (rest.length === 2 && flag === "--workspace" && value !== undefined) {
    return { command, workspace: value, words: [], host: undefined, reattach: false, minimal: false };
  }
  return undefined;
}

export type SendControlRequest = (
  socketPath: string,
  request: ControlRequest,
  timeoutMs: number,
) => Promise<ControlReply>;

export type ConnectDaemon = (
  socketPath: string,
  selection: ControlSelection,
  options?: ConnectDaemonOptions,
) => DaemonClient;

type McpInput = Parameters<typeof createMcpServer>[1];
type McpOutput = Parameters<typeof createMcpServer>[2];
type AcpInput = Parameters<typeof runAcpOverStdio>[0]["stdin"];
type AcpOutput = Parameters<typeof runAcpOverStdio>[0]["stdout"];

export interface CliDeps {
  readonly env: EnvironmentLike;
  // Working directory that `realm up`, `realm mcp`, and `realm acp` use as the workspace root when --workspace
  // is absent. Defaults to process.cwd(); no other command reads it.
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly daemonEntry?: string;
  readonly spawn?: SpawnDaemon;
  readonly send?: SendControlRequest;
  // Dials the control socket for the liveness probe and the mcp client (default connectDaemon).
  readonly connect?: ConnectDaemon;
  readonly runCommand?: RunCommand;
  readonly connectSocket?: ConnectSocket;
  readonly mcpInput?: McpInput;
  readonly mcpOutput?: McpOutput;
  readonly acpInput?: AcpInput;
  readonly acpOutput?: AcpOutput;
  // Stderr for the startup messages and refusals of mcp and acp (default process.stderr).
  readonly diagnostics?: McpOutput;
  // Reads the runtime config file that names the state directory (default readRuntimeConfigFile).
  readonly readConfig?: (path: string) => unknown;
  // Loads the policy file for realm checkpoint on a project that has no registry entry (default loadPolicyFile).
  readonly readPolicy?: (path: string) => Policy;
  // The libpod inspect of a named container for realm checkpoint; resolves null for an absent one (default: host Podman).
  readonly inspectContainer?: (containerName: string) => Promise<unknown>;
  // The filtered all-container listing used by the daemonless checkpoint proof.
  readonly listContainersByLabel?: LibpodClient["listContainersByLabel"];
  // REALM_ANCHOR_KEY_FILE, read once by the entry edge (main) and used only by `realm anchor --publish`.
  readonly anchorKeyFile?: string | undefined;
  // RPC factory for realm anchor --publish (default createJsonRpc); tests inject a fake.
  readonly createAnchorRpc?: (url: string) => AnchorRpc;
  // Clock for the anchor record's createdAt and the host operations' receipts and audit lines (default the wall clock).
  readonly now?: () => Date;
  // Test seams of realm host, with no production caller: the runtime table (default HOST_RUNTIMES) and the shipped adapters/
  // directory (default: the package's own). They let a test run the installer lifecycle on a fixture host.
  readonly hostRuntimes?: Readonly<Record<HostId, HostRuntimeEntry>>;
  readonly hostAdaptersDir?: string;
  // Test seams of realm mcp and realm acp, with no other production caller. signals: the process signals and exit (default the
  // process; the default exit does not return). bootTimers: the boot driver's timers (default real, unref'd timers). random:
  // the re-attach jitter source (default Math.random). pid: the process id a presence marker names (default process.pid).
  readonly signals?: StdioSignals;
  readonly bootTimers?: HostTimers;
  readonly random?: () => number;
  readonly pid?: number;
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ResolvedDeps {
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  readonly timeoutMs: number | undefined;
  readonly daemonEntry: string | undefined;
  readonly spawn: SpawnDaemon;
  readonly send: SendControlRequest;
  readonly connect: ConnectDaemon;
  readonly runCommand: RunCommand;
  readonly connectSocket: ConnectSocket;
  readonly mcpInput: McpInput;
  readonly mcpOutput: McpOutput;
  readonly acpInput: AcpInput;
  readonly acpOutput: AcpOutput;
  readonly diagnostics: McpOutput;
  readonly signals: StdioSignals;
  readonly bootTimers: HostTimers;
  readonly random: () => number;
  readonly now: () => Date;
  readonly pid: number;
}

// Dials a Unix socket and closes it at once, mirroring the doctor default (checks.ts). Rejects on refusal or a missing
// socket with the socket's error, and with PODMAN_MACHINE_DOWN when no connection completes within timeoutMs.
export async function defaultConnectSocket(socketPath: string, timeoutMs: number): Promise<void> {
  const socket = await dialWithin(socketPath, timeoutMs, "PODMAN_MACHINE_DOWN");
  socket.destroy();
}

function defaultSend(
  socketPath: string,
  request: ControlRequest,
  timeoutMs: number,
): Promise<ControlReply> {
  return sendRequest(socketPath, request, { timeoutMs });
}

// The compiled daemon entry beside this module (dist/src/daemon/main.js). Derived from
// import.meta.url with the global URL: node:url is outside the P6-D7 allowlist.
function defaultDaemonEntry(): string {
  return decodeURIComponent(new URL("../daemon/main.js", import.meta.url).pathname);
}

// The catalogue code and reason for any failure; a non-RealmError maps to SCHEMA_INVALID. A refusal detail that
// passes the wire bound follows the reason: the detail is already parenthesised where it carries one, so no
// second pair of parentheses is added here.
function refusalOf(error: unknown): { readonly code: ErrorCode; readonly reason: string } {
  const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
  const catalogueReason = ERROR_CATALOGUE[code].reason;
  const detail: unknown = error instanceof RealmError && "detail" in error ? error.detail : undefined;
  const reason = isControlErrorDetail(detail) ? `${catalogueReason} ${detail}` : catalogueReason;
  return { code, reason };
}

function failureFor(error: unknown): CliResult {
  const { code, reason } = refusalOf(error);
  return { exitCode: 1, stdout: `${code}\n`, stderr: `${reason}\n` };
}

// mcp's stdout carries only MCP messages, so its refusals go to stderr as code and reason.
function diagnosticFor(error: unknown): string {
  const { code, reason } = refusalOf(error);
  return `${code}: ${reason}\n`;
}

function replyToResult(reply: ControlReply): CliResult {
  if (reply.error !== undefined) {
    const code = reply.error.code;
    const catalogueReason = ERROR_CATALOGUE[code].reason;
    const detail = reply.error.detail;
    const reason = isControlErrorDetail(detail) ? `${catalogueReason} ${detail}` : catalogueReason;
    return { exitCode: 1, stdout: `${code}\n`, stderr: `${reason}\n` };
  }
  return { exitCode: 0, stdout: `${renderResult(reply.result)}\n`, stderr: "" };
}

function renderResult(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  if (result === undefined) {
    return "";
  }
  // JSON.stringify returns undefined for a function or symbol, which its declared string type hides. The reply is
  // untrusted socket input, so the fallback stays.
  const encoded = JSON.stringify(result) as string | undefined;
  return encoded ?? "";
}

function isAbsentDaemon(error: unknown): boolean {
  return error instanceof RealmError && error.code === "REALM_NOT_ACTIVE";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCatalogueCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

// The lifecycle the daemon reports in an up reply (its snapshot); the fields stay unknown until checked.
interface UpLifecycle {
  readonly state: unknown;
  readonly reason: unknown;
}

// The snapshot of an up reply, or undefined when the reply carries none.
function lifecycleOf(result: unknown): UpLifecycle | undefined {
  const snapshot = isRecord(result) ? result["snapshot"] : undefined;
  if (!isRecord(snapshot)) {
    return undefined;
  }
  return { state: snapshot["state"], reason: snapshot["reason"] };
}

// The refusal for an up reply that does not report active. A catalogue code reason keeps
// its own code; any other reason reads as REALM_NOT_ACTIVE; a reply with no lifecycle is SCHEMA_INVALID.
function upRefusal(lifecycle: UpLifecycle | undefined): { readonly code: ErrorCode; readonly reason: string } {
  let code: ErrorCode = "SCHEMA_INVALID";
  if (lifecycle !== undefined) {
    code =
      typeof lifecycle.reason === "string" && isCatalogueCode(lifecycle.reason)
        ? lifecycle.reason
        : "REALM_NOT_ACTIVE";
  }
  return { code, reason: ERROR_CATALOGUE[code].reason };
}

// realm up succeeds only when the daemon reports the realm active. Any other state keeps
// its JSON on stdout and writes one "CODE: reason" line to stderr.
function upResult(reply: ControlReply): CliResult {
  if (reply.error !== undefined) {
    return replyToResult(reply);
  }
  const lifecycle = lifecycleOf(reply.result);
  if (lifecycle?.state === "active") {
    return replyToResult(reply);
  }
  const { code, reason } = upRefusal(lifecycle);
  return { exitCode: 1, stdout: `${renderResult(reply.result)}\n`, stderr: `${code}: ${reason}\n` };
}

// The line a failed attach adds to stderr, naming the startup log so the user can read the daemon's own
// error. The log's contents are never printed.
function daemonLogHint(stateDir: string): string {
  return `realm: the daemon's startup output is in ${daemonLogPath(stateDir)}\n`;
}

// The stderr line for a failed attach: the catalogue code and reason, then the log hint.
function attachFailure(error: unknown, stateDir: string): string {
  return `${diagnosticFor(error)}${daemonLogHint(stateDir)}`;
}

// Spawns the detached daemon with its output on the startup log and returns at once; the ensureDaemon
// poll that follows is what waits for it (T-06-07, T-06-10). The knowledge tools' skill directories
// (Phase 96) are resolved here at the entry edge and handed to the daemon as REALM_SKILL_DIRS (kept
// by the spawn allowlist), so a daemon this CLI spawns reads the same directories the operator
// configured; an already-running daemon keeps the directories its own entry resolved. The substrate
// bridge endpoint (Phase 97) is resolved the same way and handed over as
// REALM_SUBSTRATE_MCP_URL/REALM_SUBSTRATE_TOKEN (also allowlisted); an unset or unusable URL hands
// over neither name, so the spawned daemon resolves no bridge. The token value is never printed here.
function spawnDetachedDaemon(deps: ResolvedDeps): () => void {
  return () => {
    const entry = deps.daemonEntry ?? defaultDaemonEntry();
    const skillDirs = resolveSkillDirs(deps.env);
    // Forward the operator's explicit skill list (trimmed/deduped) only; an unset
    // list stays unset so the daemon resolves the HOME defaults itself instead
    // of pinning this process's HOME-derived defaults into the daemon env.
    const substrate = resolveSubstrateConfig(deps.env);
    const baseEnv = { ...deps.env };
    delete baseEnv["REALM_SUBSTRATE_MCP_URL"];
    delete baseEnv["REALM_SUBSTRATE_TOKEN"];
    const env = {
      ...baseEnv,
      ...(deps.env["REALM_SKILL_DIRS"] === undefined ? {} : { REALM_SKILL_DIRS: skillDirs.join(":") }),
      ...(substrate === undefined
        ? {}
        : {
            REALM_SUBSTRATE_MCP_URL: substrate.url,
            ...(substrate.token === undefined ? {} : { REALM_SUBSTRATE_TOKEN: substrate.token }),
          }),
    };
    launchFilteredDaemon(entry, deps.stateDir, env, deps.spawn);
  };
}

// One control request's bound: an injected timeoutMs overrides it; otherwise the method's own
// CONTROL_TIMEOUT_MS entry applies (channel.ts), so no request runs on a shared default.
function controlTimeoutOf(deps: ResolvedDeps, method: keyof typeof CONTROL_TIMEOUT_MS): number {
  return deps.timeoutMs ?? CONTROL_TIMEOUT_MS[method];
}

// The operator-local start diagnostic (ADR-0003, AC-34): a POLICY_DENIED start refusal names the
// one missing directory and its one remedy, on the CLI stderr only. Audit and daemon.log lines stay
// code-only: this fragment is composed into the CLI result's stderr here and written nowhere else.
// The configured workspaceRoot (the `config.json` ceiling the daemon binds) is diagnosed first: the
// stale-config refusal. When it exists, the workspace the operator asked to bring up is diagnosed:
// a missing `--workspace` argument. Any other POLICY_DENIED cause names nothing.
function workspaceDiagnosis(error: unknown, configuredWorkspaceRoot: string, workspaceRoot: string): string {
  if (refusalOf(error).code !== "POLICY_DENIED") {
    return "";
  }
  for (const candidate of [configuredWorkspaceRoot, workspaceRoot]) {
    const line = formatDiagnoseLine(startDiagnose(candidate, newCorrelationId()));
    if (line !== null) {
      return `realm up: POLICY_DENIED: ${line}\n`;
    }
  }
  return "";
}


async function runUp(deps: ResolvedDeps, socketPath: string, workspaceRoot: string, configuredWorkspaceRoot: string): Promise<CliResult> {
  const upTimeoutMs = controlTimeoutOf(deps, "up");
  let probe: PodmanProbeResult;
  try {
    probe = await probePodman({
      runCommand: deps.runCommand,
      connectSocket: deps.connectSocket,
      env: deps.env,
      timeoutMs: deps.timeoutMs ?? SOCKET_TIMEOUT_MS,
    });
  } catch (error) {
    return failureFor(error);
  }
  if (!probe.ok) {
    // T-06-10: the host cannot run containers, so no daemon is spawned.
    return { exitCode: 1, stdout: `${probe.code}\n`, stderr: `${probe.reason}\n` };
  }
  // ensureDaemon spawns at most one detached daemon and polls the status probe until one answers;
  // an expired bound throws DAEMON_START_TIMEOUT, which failureFor reports as before.
  try {
    await ensureDaemon({
      socketPath,
      probe: reportingStartFailure(daemonAnswers(deps.connect, selectionOf(workspaceRoot)), deps.stateDir, deps.diagnostics),
      spawnDaemon: spawnDetachedDaemon(deps),
      timeoutMs: upTimeoutMs,
      pollMs: RETRY_INTERVAL_MS,
    });
    return upResult(
      await deps.send(socketPath, { id: 1, method: "up", params: { workspaceRoot } }, upTimeoutMs),
    );
  } catch (error: unknown) {
    const failure = failureFor(error);
    return { ...failure, stderr: `${failure.stderr}${workspaceDiagnosis(error, configuredWorkspaceRoot, workspaceRoot)}${daemonLogHint(deps.stateDir)}` };
  }
}

async function runDown(deps: ResolvedDeps, socketPath: string, workspaceRoot: string): Promise<CliResult> {
  try {
    return replyToResult(
      await deps.send(
        socketPath,
        { id: 1, method: "down", params: { selection: selectionOf(workspaceRoot) } },
        controlTimeoutOf(deps, "down"),
      ),
    );
  } catch (error) {
    if (!isAbsentDaemon(error)) {
      return failureFor(error);
    }
    // CORE-06: down is idempotent, so a realm with no daemon is already down.
    return { exitCode: 0, stdout: "disconnected\n", stderr: "already down (REALM_NOT_ACTIVE)\n" };
  }
}


async function runMetrics(deps: ResolvedDeps, socketPath: string, workspaceRoot: string): Promise<CliResult> {
  try {
    return replyToResult(
      await deps.send(
        socketPath,
        { id: 1, method: "metrics", params: { selection: selectionOf(workspaceRoot) } },
        controlTimeoutOf(deps, "metrics"),
      ),
    );
  } catch (error) {
    if (!isAbsentDaemon(error)) {
      return failureFor(error);
    }
    return { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: "realm metrics: daemon absent (REALM_NOT_ACTIVE)\n" };
  }
}

// The two-state external view (Phase 93): only `active` is running; every other
// lifecycle state (unbound, connecting, stopping, error) is not-running, matching
// the display mapping in src/core/status.ts. A reply with no snapshot falls back to
// the display label, and anything unrecognised is not-running (fail-closed: the
// minimal view never claims running on evidence it could not read).
function minimalStateOf(result: unknown): "running" | "not-running" {
  const snapshot = isRecord(result) ? result["snapshot"] : undefined;
  if (isRecord(snapshot)) {
    return snapshot["state"] === "active" ? "running" : "not-running";
  }
  const display = isRecord(result) ? result["display"] : undefined;
  if (isRecord(display) && display["label"] === STATUS_LABELS.active) {
    return "running";
  }
  return "not-running";
}

// Exactly one `state` key, one line: no paths, session ids, reasons or counts.
function minimalResult(state: "running" | "not-running", exitCode: number, stderr: string): CliResult {
  return { exitCode, stdout: `${JSON.stringify({ state })}\n`, stderr };
}

async function runStatus(deps: ResolvedDeps, socketPath: string, workspaceRoot: string, minimal: boolean): Promise<CliResult> {
  try {
    const reply = await deps.send(
      socketPath,
      { id: 1, method: "status", params: { selection: selectionOf(workspaceRoot) } },
      controlTimeoutOf(deps, "status"),
    );
    if (!minimal) {
      return replyToResult(reply);
    }
    if (reply.error !== undefined) {
      return minimalResult("not-running", 1, `${ERROR_CATALOGUE[reply.error.code].reason}\n`);
    }
    return minimalResult(minimalStateOf(reply.result), 0, "");
  } catch (error) {
    if (!isAbsentDaemon(error)) {
      if (!minimal) {
        return failureFor(error);
      }
      return minimalResult("not-running", 1, `${refusalOf(error).reason}\n`);
    }
    if (!minimal) {
      // OQ-P6-02: no daemon, so report disconnected locally and say the daemon is absent.
      return {
        exitCode: 0,
        stdout: "disconnected\n",
        stderr: "realm status: daemon absent (REALM_NOT_ACTIVE); local report\n",
      };
    }
    return minimalResult("not-running", 0, "");
  }
}

async function runDoctor(
  deps: ResolvedDeps,
  runtimeConfig: RuntimeConfig,
  socketPath: string,
  workspace: string | undefined,
): Promise<CliResult> {
  try {
    // Without --workspace doctor names no session, so the daemon reports its agent-OS reading as unbound (C4).
    const request =
      workspace === undefined
        ? { id: 1, method: "doctor" }
        : { id: 1, method: "doctor", params: { selection: selectionOf(workspace) } };
    return replyToResult(await deps.send(socketPath, request, controlTimeoutOf(deps, "doctor")));
  } catch (error) {
    if (!isAbsentDaemon(error)) {
      return failureFor(error);
    }
  }
  // OQ-P6-02: no daemon, so run the local checks and say the daemon is absent.
  const options = localDoctorOptions(deps, runtimeConfig, workspace);
  let checks: readonly { readonly id: string }[];
  try {
    checks = await runChecks(options);
  } catch (error) {
    return failureFor(error);
  }
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(checks)}\n`,
    stderr: `realm doctor: daemon absent (REALM_NOT_ACTIVE); ran ${String(checks.length)} local checks\n`,
  };
}

function localDoctorOptions(deps: ResolvedDeps, runtimeConfig: RuntimeConfig, workspace?: string): DoctorOptions {
  return {
    stateDir: runtimeConfig.stateDir,
    policyPath: defaultPolicyPath(runtimeConfig.stateDir),
    env: deps.env,
    runtimeConfig, ...(workspace === undefined ? {} : { workspace }), // Phase 98: workspace-traversable evaluates this bound root, else the configured one.
    runCommand: deps.runCommand,
    connectSocket: deps.connectSocket,
    probeTimeoutMs: deps.timeoutMs ?? SOCKET_TIMEOUT_MS,
  };
}

// Fixes are host-local even when a daemon answers. The protected workspace is from config,
// never the invoking cwd. Diagnostics stay local too, and cannot make dry-run mutate disk.
async function runDoctorFix(
  deps: ResolvedDeps,
  runtimeConfig: RuntimeConfig,
  dryRun: boolean,
): Promise<CliResult> {
  let fixes: readonly FixAction[] = [];
  try {
    fixes = applySafeFixes(runtimeConfig.stateDir, dryRun, {
      home: deps.env["HOME"] ?? "",
      workspace: runtimeConfig.workspaceRoot,
    });
    const checks = await runChecks(localDoctorOptions(deps, runtimeConfig));
    const lines = fixes.map((fix) =>
      `realm doctor --fix: ${dryRun ? "would " : ""}${fix.kind} ${fix.path} to 0700\n`,
    );
    lines.push(`realm doctor --fix: ran ${String(checks.length)} local checks\n`);
    return { exitCode: 0, stdout: `${JSON.stringify({ dryRun, fixes, checks })}\n`, stderr: lines.join("") };
  } catch (error: unknown) {
    const failure = failureFor(error);
    const completed = (error instanceof FixRefusal ? error.applied : fixes)
      .map((fix) => `realm doctor --fix: ${dryRun ? "would " : "applied "}${fix.kind} ${fix.path} to 0700\n`)
      .join("");
    if (!(error instanceof FixRefusal)) return { ...failure, stderr: `${failure.stderr}${completed}` };
    return {
      ...failure,
      stderr: `${failure.stderr}${completed}realm doctor --fix: refused ${error.path} (${error.detail}); no further actions applied\n`,
    };
  }
}

// realm heal (Phase 94) is host-local like doctor --fix: the bounded loop diagnoses with the
// local doctor options, repairs through the pinned doctor helpers, and reaches the daemon only
// through the existing ensure/up seams. It starts no gateway or driver. The report is the JSON
// on stdout; exit 0 only when the last diagnosis is healthy.
async function runHealCommand(
  deps: ResolvedDeps,
  runtimeConfig: RuntimeConfig,
  socketPath: string,
  workspaceRoot: string,
  dryRun: boolean,
): Promise<CliResult> {
  try {
    const report = await runHeal({
      stateDir: runtimeConfig.stateDir,
      policyPath: defaultPolicyPath(runtimeConfig.stateDir),
      env: deps.env,
      runtimeConfig,
      workspace: workspaceRoot,
      dryRun,
      runChecks: () => runChecks(localDoctorOptions(deps, runtimeConfig, workspaceRoot)),
      ensureDaemon: () =>
        ensureDaemon({
          socketPath,
          probe: reportingStartFailure(daemonAnswers(deps.connect, selectionOf(workspaceRoot)), deps.stateDir, deps.diagnostics),
          spawnDaemon: spawnDetachedDaemon(deps),
          timeoutMs: controlTimeoutOf(deps, "up"),
          pollMs: RETRY_INTERVAL_MS,
        }),
      attachWorkspace: async () => {
        const result = await runUp(deps, socketPath, workspaceRoot, runtimeConfig.workspaceRoot);
        if (result.exitCode !== 0) {
          const code = result.stdout.trim().split("\n")[0] ?? "";
          throw new RealmError(isCatalogueCode(code) ? code : "REALM_NOT_ACTIVE");
        }
      },
    });
    const lines = report.actions.map(
      (action) => `realm heal: ${action.check}: ${action.action} ${action.outcome}${action.detail === undefined ? "" : ` (${action.detail})`}\n`,
    );
    for (const notice of report.notices) lines.push(`realm heal: ${notice}\n`);
    lines.push(
      report.healthy
        ? `realm heal: healthy after ${String(report.attempts)} attempt(s)\n`
        : `realm heal: remaining failures: ${report.remaining.join(", ")}\n`,
    );
    return { exitCode: report.healthy ? 0 : 1, stdout: `${JSON.stringify(report)}\n`, stderr: lines.join("") };
  } catch (error: unknown) {
    return failureFor(error);
  }
}

// The exact stderr texts of the pinned CLI behavior, handed to the stdio runner (src/cli/stdio-host.ts) so it produces them with
// the same functions.
function stdioFormat(deps: ResolvedDeps): StdioHostFormat {
  return {
    attachFailure: (error) => attachFailure(error, deps.stateDir),
    diagnosticFor,
    upRefusal: (lifecycle) => upRefusal(lifecycle),
    writeNotice: (status) => {
      writeNotice(deps, status);
    },
  };
}

// The daemon's startup-reap notice (CRASH-04) goes to the diagnostics sink, never stdout: stdout carries only
// protocol frames. Absent notice writes nothing.
function writeNotice(deps: ResolvedDeps, status: DaemonStatus): void {
  if (status.notice !== undefined) {
    deps.diagnostics.write(`${status.notice}\n`);
  }
}

// realm mcp and realm acp attach to the shared daemon (P6-D9) through the boot sequence in src/cli/stdio-host.ts: ensure the
// daemon, claim the workspace with up, read the status back. realm mcp reads and answers frames at once (tool calls are refused
// REALM_NOT_ACTIVE until the attach settles); realm acp reads frames only after it. stdout carries only protocol messages, so
// every refusal and diagnostic goes to stderr. Neither entry ever sends down.
function runStdio(
  transport: "mcp" | "acp",
  deps: ResolvedDeps,
  socketPath: string,
  workspaceRoot: string,
  host: HostId | undefined,
  reattach: boolean,
): Promise<CliResult> {
  return runStdioHost({
    transport,
    workspaceRoot,
    hostId: host ?? null,
    // The SIWS identity loader for a labelled host: the key file at its default path, created on first use.
    // The client calls it only when an attach carries or answers a challenge, so a label-auth daemon never
    // touches it.
    ...(host === undefined
      ? {}
      : { loadSiwsIdentity: () => loadOrCreateHostIdentityFile(defaultHostIdentityPath(deps.env, host)) }),
    env: deps.env,
    reattach,
    socketPath,
    stateDir: deps.stateDir,
    connect: deps.connect,
    spawnDaemon: spawnDetachedDaemon(deps),
    send: deps.send,
    diagnostics: deps.diagnostics,
    mcpInput: deps.mcpInput,
    mcpOutput: deps.mcpOutput,
    acpInput: deps.acpInput,
    acpOutput: deps.acpOutput,
    upBoundMs: controlTimeoutOf(deps, "up"),
    pollMs: MCP_POLL_INTERVAL_MS,
    logLevel: deps.env["REALM_LOG_LEVEL"],
    format: stdioFormat(deps),
    signals: deps.signals,
    timers: deps.bootTimers,
    random: deps.random,
    now: deps.now,
    pid: deps.pid,
    version: packageVersion(),
  });
}

// realm anchor: parseAnchorArgs refuses malformed flags with usage (exit 2); runAnchor refuses every other
// bad input with exit 1 and makes no network call unless --publish passed its checks.
async function runAnchorCommand(words: readonly string[], deps: CliDeps, stateDir: string): Promise<CliResult> {
  if (parseAnchorKeyArgs(words) !== undefined) {
    return runAnchorKey({ stateDir });
  }
  const args = parseAnchorArgs(words);
  if (args === undefined) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: "realm anchor: usage: realm anchor --session <id> [--publish] [--rpc <url>] | realm anchor key --pubkey\n",
    };
  }
  return runAnchor(args, {
    stateDir,
    keyFile: deps.anchorKeyFile,
    createRpc: deps.createAnchorRpc ?? ((url) => createJsonRpc({ url })),
    now: deps.now ?? (() => new Date()),
  });
}

// The state directory for realm audit verify --session and the selector-less form, read from the realm config the
// way runCli reads it for the other commands. Absent or invalid config yields the loader's catalogue code; the audit
// command then refuses with usage (exit 2) and prints that code.
function auditStateDir(deps: CliDeps): { readonly stateDir: string } | { readonly code: ErrorCode } {
  try {
    const config = loadRuntimeConfig((deps.readConfig ?? readRuntimeConfigFile)(resolveConfigPath(deps.env)));
    return { stateDir: config.stateDir };
  } catch (error) {
    return { code: refusalOf(error).code };
  }
}

// realm init (ONB-01) runs before any config is read: it is the command that writes the config. A malformed
// invocation is a usage error (exit 2). A refusal or write failure is its catalogue code on stdout and its detail
// on stderr (exit 1). Success prints one JSON line of paths and the mode; no file content is printed.
async function runInitCommand(words: readonly string[], deps: CliDeps): Promise<CliResult> {
  const args = parseInitArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${INIT_USAGE}\n` };
  }
  try {
    const { summary, notes } = await runInitWithHosts(args, { env: deps.env, cwd: deps.cwd ?? process.cwd() });
    return { exitCode: 0, stdout: `${JSON.stringify(summary)}\n`, stderr: notes.length === 0 ? "" : `${notes.join("\n")}\n` };
  } catch (error) {
    if (error instanceof InitRefusal) {
      return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm init: ${error.detail}\n` };
    }
    return failureFor(error);
  }
}
// Every failure the command raises, including a rejection from a seam, becomes one catalogue-coded stderr line and exit 1.
// No rejection escapes runCli, so the entry edge never sees an unhandled rejection.
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  try {
    return await dispatchCli(argv, deps);
  } catch (error: unknown) {
    return { exitCode: 1, stdout: "", stderr: diagnosticFor(error) };
  }
}

async function dispatchCli(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  const parsed = parseArgv(argv);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${USAGE}\n` };
  }
  if (parsed.command === "audit") {
    return runAuditCommand(parsed.words, () => auditStateDir(deps));
  }
  if (parsed.command === "events") {
    return runEventsCommand(parsed.words, () => auditStateDir(deps));
  }
  if (parsed.command === "init") {
    return runInitCommand(parsed.words, deps);
  }
  if (parsed.command === "checkpoint" || parsed.command === "reset") {
    return (parsed.command === "reset" ? runResetCommand : runCheckpointCommand)(parsed.words, deps);
  }
  if (parsed.command === "host") {
    return runHostCommand(parsed.words, deps);
  }
  const { command } = parsed;
  let stateDir: string;
  let runtimeConfig: RuntimeConfig;
  let configInput: unknown;
  let configRead = false;
  try {
    configInput = (deps.readConfig ?? readRuntimeConfigFile)(resolveConfigPath(deps.env));
    configRead = true;
    runtimeConfig = loadRuntimeConfig(configInput);
    stateDir = runtimeConfig.stateDir;
  } catch (error) {
    const { code } = refusalOf(error);
    // A retired key is refused like any other bad key. When the file was read, one more line per retired key it carries
    // says what to delete: the sentence is a literal, never the key or value read from the file (D-28-02).
    const notes = configRead
      ? retiredKeyNotes(configInput).map((sentence) => `realm ${command}: config.json: ${sentence}\n`).join("")
      : "";
    if (command === "doctor") {
      if (parsed.words.length !== 0) {
        const failure = failureFor(new RealmError("SCHEMA_INVALID"));
        return {
          ...failure,
          stderr: `${failure.stderr}realm doctor --fix: config must be present and valid; run realm init\n${notes}`,
        };
      }
      const checks = await runtimeChecks({ env: deps.env });
      return {
        exitCode: 0,
        stdout: `${JSON.stringify(checks)}\n`,
        stderr: `realm doctor: config is absent; ran ${String(checks.length)} local check (${code})\n${notes}`,
      };
    }
    return {
      exitCode: 2,
      stdout: "",
      stderr: `realm ${command}: cannot resolve a state directory (the realm config file under an absolute XDG_CONFIG_HOME or HOME must be present and valid) (${code})\n${notes}`,
    };
  }
  const resolved: ResolvedDeps = {
    env: deps.env,
    stateDir,
    timeoutMs: deps.timeoutMs,
    daemonEntry: deps.daemonEntry,
    spawn: deps.spawn ?? defaultSpawnDaemon,
    send: deps.send ?? defaultSend,
    connect: deps.connect ?? connectDaemon,
    runCommand: deps.runCommand ?? defaultRunCommand,
    connectSocket: deps.connectSocket ?? defaultConnectSocket,
    mcpInput: deps.mcpInput ?? process.stdin,
    mcpOutput: deps.mcpOutput ?? process.stdout,
    acpInput: deps.acpInput ?? process.stdin,
    acpOutput: deps.acpOutput ?? process.stdout,
    diagnostics: deps.diagnostics ?? process.stderr,
    signals: deps.signals ?? PROCESS_SIGNALS,
    bootTimers: deps.bootTimers ?? systemTimers,
    random: deps.random ?? Math.random,
    now: deps.now ?? (() => new Date()),
    pid: deps.pid ?? process.pid,
  };
  const socketPath = controlSocketPath(stateDir);
  switch (command) {
    case "ssh-session":
      return runSshSession(parsed.words, { env: deps.env, stateDir, socketPath, cwd: process.cwd() }, sshSessionEntryOptions());
    case "up":
    case "mcp":
    case "acp": {
      const workspaceRoot = parsed.workspace ?? deps.cwd ?? process.cwd();
      // Absolute POSIX path by string operations: node:path is outside the P6-D7 allowlist.
      if (!workspaceRoot.startsWith("/")) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `realm ${command}: the workspace root must be an absolute path (use --workspace <path>)\n`,
        };
      }
      if (command === "up") {
        return runUp(resolved, socketPath, workspaceRoot, runtimeConfig.workspaceRoot);
      }
      if (command === "mcp") {
        return runStdio("mcp", resolved, socketPath, workspaceRoot, parsed.host, parsed.reattach);
      }
      return runStdio("acp", resolved, socketPath, workspaceRoot, parsed.host, parsed.reattach);
    }
    case "down":
      return runDown(resolved, socketPath, parsed.workspace ?? deps.cwd ?? process.cwd());
    case "status":
      return runStatus(resolved, socketPath, parsed.workspace ?? deps.cwd ?? process.cwd(), parsed.minimal);
    case "metrics":
      return runMetrics(resolved, socketPath, parsed.workspace ?? deps.cwd ?? process.cwd());
    case "doctor":
      return parsed.words.length === 0
        ? runDoctor(resolved, runtimeConfig, socketPath, parsed.workspace)
        : runDoctorFix(resolved, runtimeConfig, parsed.words[1] === "--dry-run");
    case "heal": {
      const workspaceRoot = parsed.workspace ?? deps.cwd ?? process.cwd();
      return isAbsoluteWorkspace(workspaceRoot)
        ? runHealCommand(resolved, runtimeConfig, socketPath, workspaceRoot, parsed.words.includes("--dry-run"))
        : { exitCode: 2, stdout: "", stderr: "realm heal: the workspace root must be an absolute path (use --workspace <path>)\n" };
    }
    case "anchor":
      return runAnchorCommand(parsed.words, deps, stateDir);
    case "rollback":
      return runRollbackCommand(parsed.words, { socketPath, send: resolved.send, timeoutMs: resolved.timeoutMs });
    case "broker":
      return runBrokerCommand(parsed.words, { socketPath, send: resolved.send, timeoutMs: resolved.timeoutMs });
    case "confinement":
      return runConfinementCommand(parsed.words, { socketPath, send: resolved.send, timeoutMs: resolved.timeoutMs, policyPath: defaultPolicyPath(stateDir), stateDir, cwd: deps.cwd ?? process.cwd(), image: runtimeConfig.image, now: resolved.now });
    case "drift":
      return runDriftCommand(parsed.words, { stateDir, cwd: deps.cwd ?? process.cwd(), now: resolved.now, policyPath: defaultPolicyPath(stateDir) });
    case "break-glass":
      return runBreakGlassCommand(parsed.words, { socketPath, send: resolved.send, timeoutMs: resolved.timeoutMs, cwd: deps.cwd ?? process.cwd() });
    case "grant-dir":
      return runGrantDirCommand(parsed.words, { socketPath, stateDir, send: resolved.send, timeoutMs: resolved.timeoutMs, cwd: deps.cwd ?? process.cwd() });
    case "preflight":
      return runPreflightCommand(parsed.words, { ...resolved, socketPath });
    case "lease":
      return runLeaseCommand(parsed.words, { socketPath, stateDir, send: resolved.send, timeoutMs: resolved.timeoutMs });
    case "verify-clean":
      return runVerifyCleanCommand(parsed.words, { socketPath, stateDir, send: resolved.send, timeoutMs: resolved.timeoutMs });
    case "crew":
      return runCrewCommand(parsed.words, { socketPath, send: resolved.send, timeoutMs: resolved.timeoutMs });
  }
}

// An absolute workspace root by string operations (node:path is outside the P6-D7 allowlist): rooted, at least one
// segment, no `..` segment.
function isAbsoluteWorkspace(root: string): boolean {
  const segments = root.split("/");
  return root.startsWith("/") && segments.some((part) => part !== "") && !segments.includes("..");
}

// Resolves once text has been handed to the stream, so its bytes have left this process before the caller goes on.
function flushTo(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.write(text, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // The only host environment read in this module: the entry edge hands it to
  // runCli, which never reads it itself.
  const result = await runCli(argv, {
    env: process.env,
    anchorKeyFile: process.env.REALM_ANCHOR_KEY_FILE,
  });
  if (result.stdout !== "") {
    await flushTo(process.stdout, result.stdout);
  }
  if (result.stderr !== "") {
    await flushTo(process.stderr, result.stderr);
  }
  // mcp and acp serve over stdio until their input closes. The entry leaves them to end the process themselves, so a reply
  // still in flight is never cut short.
  if (argv[0] === "mcp" || argv[0] === "acp") {
    process.exitCode = result.exitCode;
    return;
  }
  // The command has finished and its output is written. Exit now: a timer or socket left open after the output keeps the event
  // loop alive and would hold the shell after the command's result is known. The explicit exit does not cover a blocked
  // threadpool call: a pending FIFO open makes process.exit hang. Such a call must be made non-blocking, not left to the exit.
  process.exit(result.exitCode);
}

if (isDirectEntry(import.meta.url, process.argv[1])) {
  // runCli never rejects, so only an output flush can fail here. That failure is one catalogue-coded stderr line and exit 1.
  main().catch((error: unknown) => {
    process.stderr.write(diagnosticFor(error), () => {
      process.exit(1);
    });
  });
}
