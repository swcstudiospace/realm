// Daemon entry (RT-01, P6-D1, P6-D4). Reads the runtime config file, starts the daemon through
// startDaemon, and holds the process until a SIGTERM or SIGINT, or a control-channel down, completes
// teardown. A signal stops the daemon in process and sends no control message, so a signal and a control-channel down both
// reach the daemon's one stop path. This module parses no argv. It reads process.env once, in
// main. Only the uncaught-failure handler calls process.exit, after logging `daemon.failed`. Otherwise the exit code is set
// on process.exitCode and the event loop drains.

import { join } from "node:path";
import {
  AnchorError,
  createJsonRpc,
  DEVNET_GENESIS_HASH,
  loadAnchorKey,
  publishAnchor,
} from "../audit/anchor.js";
import {
  anchorKeypairExists,
  loadDaemonAnchorKey,
  pseudonymForSession,
} from "../audit/anchor-key.js";
import type { AnchorPublisher } from "../audit/checkpoint-chain.js";
import type { DoctorDigestEntry } from "../audit/anchor-digests.js";
import { readAuditHead } from "../audit/chain.js";
import { RealmError, stackFramesOf, type ErrorCode } from "../core/errors.js";
import { refuseInspectorSignal } from "../core/inspector-signal.js";
import { loadRuntimeConfig, runtimeRootsOf } from "../runtime/config.js";
import { defaultPolicyPath, isDirectEntry, podmanSocketPath, readHostRuntime, withRuntimeDirFallback } from "../runtime/host-paths.js";
import { createOpenShellAgentOsDriver } from "../runtime/agentos-driver.js";
import { productionRunnerChild } from "../runtime/agentos-workload.js";
import type { AgentOsDriver } from "../runtime/agentos.js";
import { productionOpenShellRunner } from "../runtime/session-execution.js";
import { productionLeaseMonotonic } from "../session/lease-monotonic.js";
import type { EnvironmentLike } from "../session/paths.js";
import { createLogger, parseLogLevel, type Logger } from "../observe/logger.js";
import { hostBinaryDigests, HOST_BINARY_HASH_TIMEOUT_MS } from "../doctor/checks-host.js";
import { runChecks, type CheckResult, type DoctorOptions } from "../doctor/checks.js";
import { createFileSink, type FileSinkOptions } from "../observe/log-file.js";
import { FAILURE_EVENT, daemonLogPath, requestLogPath } from "./ensure.js";
import { refuseWhenConfined } from "./confinement.js";
import { startDaemon, type StartDaemonOptions, type StartedDaemon } from "./daemon.js";
import type { StartupReport } from "./startup.js";
import { resolveSkillDirs } from "../knowledge/local.js";
import { resolveSubstrateConfig } from "../knowledge/substrate.js";

export type DaemonSignal = "SIGTERM" | "SIGINT";

const SIGNALS: readonly DaemonSignal[] = ["SIGTERM", "SIGINT"];

// startDaemon derives the state directory from runtimeInput; stateDir is carried alongside so the
// entry derives the policy path from the same value.
export type DaemonStartOptions = StartDaemonOptions & { readonly stateDir: string };

export interface DaemonDeps {
  readonly env: EnvironmentLike;
  readonly readConfig?: (path: string) => unknown;
  readonly start?: (options: DaemonStartOptions) => Promise<StartedDaemon>;
  readonly writeStderr?: (line: string) => void;
  readonly onSignal?: (signal: DaemonSignal, handler: () => void) => () => void;
  // The file system the two log sinks write through. Tests inject one whose calls fail; production leaves it unset.
  readonly logFs?: FileSinkOptions["fs"];
  // The seccomp confinement guard (2026-12-10 live incident). Tests inject one; production reads /proc/self/status.
  readonly refuseConfined?: () => void;
  // Doctor seam for the Phase 93 cadence snapshot. Defaults to runChecks; tests inject scripted rows.
  readonly runChecks?: (options: DoctorOptions) => Promise<readonly CheckResult[]>;
}

interface StopWiring {
  readonly onSignal: (signal: DaemonSignal, handler: () => void) => () => void;
  readonly writeStderr: (line: string) => void;
}

// The AgentOS driver is always bound. Its sandbox image is config.image alone: the digest-pinned value the runtime
// config loader validates at load (readHostRuntime), which startDaemon receives as runtimeInput. Each session's sandbox
// is realm-<sessionId>, created from that image, and its runner runs there as the workload.
// The three roots come from that same config (runtimeRootsOf). A stale REALM_DRIVER_SECRET_ROOT,
// REALM_DRIVER_WORKSPACE_ROOT or REALM_DRIVER_STATE_ROOT is ignored.
// Start provisions the runner child and waits for its probe, so it gets the long budget; probe and delete get the short one.
const AGENTOS_START_TIMEOUT_MS = 180_000;
const AGENTOS_CALL_TIMEOUT_MS = 30_000;
// The bounded health re-attach (SessionHealth): up to three start attempts after a probe failure, waiting 10, 20 and 30 s before them. A
// driver restart restarts each adopted sandbox's container, which ends the AgentOS runner, and the re-attach starts it again.
const HEALTH_REATTACH = { attempts: 3, delayMs: 10_000 } as const;

// The startup reconcile backoff (SPE-51270): the waits before each retry of a flight that is
// driving a stranded session's create, so one flight makes six attempts over about seven and
// a half minutes. The class it retries is the transient start-failure class only.
const RECONCILE_DELAYS_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 240_000];

// The default anchor RPC endpoint: the devnet API the anchor CLI uses
// (src/cli/anchor.ts holds the same literal). REALM_ANCHOR_RPC_URL overrides it.
const DEFAULT_ANCHOR_RPC_URL = "https://api.devnet.solana.com";

// The Phase 93 publish cadence interval (5 minutes): each tick enqueues redacted
// digests on the Phase 92 queue through startAnchorCadence (seams.ts); publishing
// itself stays on each ledger's drain, so a tick never blocks a tool call.
export const ANCHOR_CADENCE_INTERVAL_MS = 300_000;
// The health monitor's cadences (Realm 20 E11, E12): the SLO evaluation every 30 seconds, and the drift sentinel every 5 minutes.
// Both are read-only until a sustained burn, which only the policy's health.heal.enabled lets heal (off by default).
const HEALTH_EVALUATE_INTERVAL_MS = 30_000;
const DRIFT_OBSERVE_INTERVAL_MS = 300_000;
// The disk-budget monitor's cadence (Realm 20, E15): each active session's workspace and checkpoint footprint is observed against its
// diskMb every minute. A session with no diskMb budget is not walked.
const BUDGET_OBSERVE_INTERVAL_MS = 60_000;

// The async anchor publisher of the tool-call checkpoint ledger (n2-3; Phase 92 keypair). The
// operator opts in with the anchor key file (REALM_ANCHOR_KEY_FILE, exactly as
// `realm anchor --publish` does) or by creating the daemon keypair with
// `realm anchor key --pubkey`. This entry is the edge that reads the environment. A key that
// fails to load disables publishing with one warning (the caller logs it): the daemon still
// runs, and anchor jobs stay pending. The daemon-keypair mode also supplies the ledger's
// pseudonym resolver, so its jobs are v3 records; a resolver failure yields undefined and the
// ledger skips job creation rather than publishing a sessionId-bearing record. Segment jobs
// are enqueued by the ledger whenever its head advances — a checkpoint_create call's audit
// pair advances the head like any other distilled tool — and publish on the ledger's worker
// with its bounded retry, never blocking tool calls.
// The daemon-keypair branch is also the Phase 93 cadence gate: runDaemon enables
// the cadence (through startDaemon's anchorCadence option) only when this
// function returned a pseudonymOf, i.e. only when loadDaemonAnchorKey succeeded.
// The REALM_ANCHOR_KEY_FILE branch has a publisher but no pseudonym resolver, so
// cadence enqueues nothing there (fail-closed) while audit jobs publish as before.
function productionAnchorPublisher(
  env: EnvironmentLike,
  stateDir: string,
  onDisabled: (code: ErrorCode) => void,
): { readonly publisher: AnchorPublisher; readonly pseudonymOf?: (sessionId: string) => string | undefined } | undefined {
  const keyFile = env["REALM_ANCHOR_KEY_FILE"];
  try {
    if (keyFile !== undefined) {
      const signer = loadAnchorKey({ keyFile, stateDir });
      const rpc = createJsonRpc({ url: env["REALM_ANCHOR_RPC_URL"] ?? DEFAULT_ANCHOR_RPC_URL });
      return { publisher: async (record) => publishAnchor({ rpc, signer, record, expectedGenesisHash: DEVNET_GENESIS_HASH }) };
    }
    if (!anchorKeypairExists(stateDir)) {
      return undefined;
    }
    const signer = loadDaemonAnchorKey(stateDir).signer;
    const rpc = createJsonRpc({ url: env["REALM_ANCHOR_RPC_URL"] ?? DEFAULT_ANCHOR_RPC_URL });
    return {
      publisher: async (record) => publishAnchor({ rpc, signer, record, expectedGenesisHash: DEVNET_GENESIS_HASH }),
      pseudonymOf: (sessionId) => {
        try {
          return pseudonymForSession(stateDir, sessionId);
        } catch {
          return undefined;
        }
      },
    };
  } catch (error: unknown) {
    onDisabled(error instanceof AnchorError ? error.code : "SCHEMA_INVALID");
    return undefined;
  }
}

// The one-shot startup snapshot of the host binaries' full digests (Phase 93
// feature 8), taken only in daemon-keypair mode. Bounded per binary by
// HOST_BINARY_HASH_TIMEOUT_MS; any failure, or no binary found, yields undefined
// and the cadence simply skips the binary-digests kind. The snapshot is not
// refreshed while the daemon runs: a binary swap is attested after a restart,
// which is also when doctor would re-read it.
async function productionBinaryDigests(env: EnvironmentLike, writeStderr: (line: string) => void) {
  try {
    const pairs = await hostBinaryDigests(env, { hashTimeoutMs: HOST_BINARY_HASH_TIMEOUT_MS });
    return pairs.length > 0 ? pairs : undefined;
  } catch (error: unknown) {
    entryLogger(writeStderr).warn("daemon.anchor-binaries-unavailable", { code: codeOf(error) });
    return undefined;
  }
}

// The one-shot startup snapshot of the doctor rows (Phase 93 feature 5),
// taken only in daemon-keypair mode and mirroring productionBinaryDigests
// above: runChecks runs once before the daemon serves, and the cadence tick
// enqueues the cached redacted rows through doctorChecksOf without rerunning
// probes per tick. Each probe step stays bounded by the doctor items' own
// probe and hash bounds inside runChecks. Any failure, or no rows, yields
// undefined and the cadence simply skips the doctor kind. The snapshot is
// not refreshed while the daemon runs: a doctor change is attested after a
// restart. Taken before the socket binds, the control-channel and agentos
// rows report the pre-serve state they truthfully saw.
async function productionDoctorChecks(
  options: DoctorOptions,
  runDoctorChecks: (options: DoctorOptions) => Promise<readonly CheckResult[]>,
  writeStderr: (line: string) => void,
) {
  try {
    const results = await runDoctorChecks(options);
    const checks: DoctorDigestEntry[] = results.map((result) => ({ id: result.id, status: result.status, detail: result.detail }));
    return checks.length > 0 ? checks : undefined;
  } catch (error: unknown) {
    entryLogger(writeStderr).warn("daemon.anchor-doctor-unavailable", { code: codeOf(error) });
    return undefined;
  }
}

function productionAgentOsDriver(env: EnvironmentLike, stateDir: string): AgentOsDriver {
  const driverSocket = env["REALM_DRIVER_SOCKET"];
  return createOpenShellAgentOsDriver({
    runner: productionOpenShellRunner(env),
    spawnRunner: productionRunnerChild(env),
    stateDir,
    startTimeoutMs: AGENTOS_START_TIMEOUT_MS,
    callTimeoutMs: AGENTOS_CALL_TIMEOUT_MS,
    // The compute driver's socket, as the daemon's environment names it. Unset, no socket is configured: driverAnswers is not
    // probed and the supervisor does not claim the driver is down. realm doctor reports the unset variable.
    ...(driverSocket === undefined ? {} : { driverSocketPath: driverSocket }),
  });
}

// Starts the daemon and resolves with its exit code once it has stopped: 0 after a clean teardown,
// 1 when start, the shutdown, or the listening server fails. Each failure writes one line carrying only a catalogue code.
export async function runDaemon(deps: DaemonDeps): Promise<number> {
  const start = deps.start ?? startDaemon;
  const writeStderr = deps.writeStderr ?? writeLine;
  let started: StartedDaemon;
  try {
    // A daemon under an inherited seccomp filter cannot guarantee its writes once the filter's external supervisor
    // exits; refuse before any state is read or served. The outer catch logs daemon.failed with the code and exits 1.
    (deps.refuseConfined ?? refuseWhenConfined)();
    const { runtimeInput, stateDir } = readHostRuntime(deps.env, deps.readConfig);
    const config = loadRuntimeConfig(runtimeInput);
    const roots = runtimeRootsOf(config);
    const libpodSocketPath = podmanSocketPath(deps.env);
    const allowRootfulPodman = deps.env["REALM_ALLOW_ROOTFUL_PODMAN"] === "1";
    // The knowledge tools' skill directories (Phase 96), resolved here at the entry edge from
    // REALM_SKILL_DIRS or the HOME defaults; the library and the dispatcher read no environment.
    const skillDirs = resolveSkillDirs(deps.env);
    // The substrate bridge endpoint (Phase 97), resolved here at the entry edge from
    // REALM_SUBSTRATE_MCP_URL/REALM_SUBSTRATE_TOKEN. The token travels only inside the
    // config to the client; it is never logged or audited. Unset: no bridge.
    const substrate = resolveSubstrateConfig(deps.env);
    const agentosDriver = productionAgentOsDriver(deps.env, stateDir);
    // Lines the file sinks refused or threw and that stderr received instead. The daemon reports the count as logLinesFallback.
    const fallbacks = { lines: 0 };
    const requests = requestLogger(writeStderr, deps.env["REALM_LOG_LEVEL"], requestLogPath(stateDir), fallbacks, deps.logFs);
    const entry = entryWriter(deps.writeStderr, stateDir, writeStderr, fallbacks, deps.logFs);
    // A close that fails is logged under its own name to stderr, the channel that does not depend on the file that failed to close.
    const closeRequestLog = (): void => {
      if (!requests.close()) {
        entryLogger(writeStderr).warn("requests.log-close", { category: "close" });
      }
    };
    const closeEntryLog = (): void => {
      if (!entry.close()) {
        entryLogger(writeStderr).warn("daemon.log-close", { category: "close" });
      }
    };
    const anchor = productionAnchorPublisher(deps.env, stateDir, (code) => {
      entryLogger(writeStderr).warn("daemon.anchor-disabled", { code });
    });
    // Phase 93 cadence gate: enabled only when the anchor carries a pseudonym
    // resolver, i.e. only in daemon-keypair mode (loadDaemonAnchorKey succeeded).
    // F-3: the binary and doctor startup snapshots run concurrently. Each
    // helper contains its own failures (undefined on failure), and both are
    // still awaited before start serves, so containment and the pre-serve
    // timing are unchanged — only the serial latency is gone.
    const [binaryDigests, doctorChecks] =
      anchor?.pseudonymOf === undefined
        ? ([undefined, undefined] as const)
        : await Promise.all([
            productionBinaryDigests(deps.env, writeStderr),
            productionDoctorChecks(
              { stateDir, policyPath: defaultPolicyPath(stateDir), env: deps.env, runtimeConfig: config },
              deps.runChecks ?? runChecks,
              writeStderr,
            ),
          ]);
    // The signals are watched before the start, so a signal that arrives while the daemon is starting stops it.
    const stops = watchSignals({ onSignal: deps.onSignal ?? registerSignal, writeStderr: entry.write });
    try {
      started = await start({
        onStoppable: (stop) => {
          stops.stoppable(stop);
        },
        stateDir,
        runtimeInput,
        policyPath: defaultPolicyPath(stateDir),
        env: deps.env,
        ...(anchor?.publisher === undefined ? {} : { anchorPublisher: anchor.publisher }),
        ...(anchor?.pseudonymOf === undefined ? {} : { anchorPseudonymOf: anchor.pseudonymOf }),
        ...(anchor?.pseudonymOf === undefined
          ? {}
          : {
              anchorCadence: {
                intervalMs: ANCHOR_CADENCE_INTERVAL_MS,
                pseudonymOf: anchor.pseudonymOf,
                ...(binaryDigests === undefined && doctorChecks === undefined
                  ? {}
                  : {
                      sources: {
                        ...(binaryDigests === undefined ? {} : { binaryDigestsOf: () => binaryDigests }),
                        ...(doctorChecks === undefined ? {} : { doctorChecksOf: () => doctorChecks }),
                      },
                    }),
              },
            }),
        ...(libpodSocketPath === undefined ? {} : { libpodSocketPath }),
        ...(allowRootfulPodman ? { allowRootfulPodman: true } : {}),
        ...(skillDirs.length === 0 ? {} : { skillDirs }),
        ...(substrate === undefined ? {} : { substrate }),
        agentosDriver,
        leaseMonotonic: productionLeaseMonotonic(),
        healthReattach: HEALTH_REATTACH,
        health: { intervalMs: HEALTH_EVALUATE_INTERVAL_MS, driftIntervalMs: DRIFT_OBSERVE_INTERVAL_MS },
        budgetMonitor: { intervalMs: BUDGET_OBSERVE_INTERVAL_MS },
        reconcile: { delaysMs: RECONCILE_DELAYS_MS },
        secretRoot: roots.secretRoot,
        sandboxStateRoot: roots.sandboxStateRoot,
        onStartup: (report) => {
          emitStartup(entry.write, report);
        },
        onAuditHead: (sessionId) => {
          emitAuditHead(stateDir, sessionId, entry.write);
        },
        logger: requests.logger,
        logLinesFallback: () => fallbacks.lines,
      });
    } catch (error: unknown) {
      closeRequestLog();
      stops.off();
      emitFailure(entry.write, codeOf(error), error);
      closeEntryLog();
      return 1;
    }
    try {
      stops.stoppable(() => started.stop());
      return await stops.outcome(started);
    } finally {
      closeRequestLog();
      closeEntryLog();
    }
  } catch (error: unknown) {
    emitFailure(writeStderr, codeOf(error), error);
    return 1;
  }
}

// The one startup record (CRASH-04): what the reap destroyed and adopted, what the orphan sweep removed, what the audit
// reconciliation appended, and whether the budgeted maintenance finished. The container ids are not secrets.
// When the reap itself failed, reapFailure names the code; the daemon then exits with that code on its own
// daemon.failed line.
const STARTUP_NAME_CAP = 10;

// The entry's own startup and failure lines go through the logger, so each is one JSON object with the same ts, level,
// event and code prefix and redaction as the request lines. Its sink is the caller's stderr write.
function entryLogger(writeStderr: (line: string) => void): Logger {
  return createLogger({
    sink: {
      write: (line) => {
        writeStderr(line);
        return true;
      },
    },
    level: "debug",
    now: () => new Date(),
  });
}

function emitStartup(writeStderr: (line: string) => void, report: StartupReport): void {
  entryLogger(writeStderr).info("daemon.startup", {
    containersRemoved: report.containersRemoved,
    containerIds: report.containerIds,
    removedCauses: report.removedCauses,
    removalCodes: report.removalCodes,
    recordsDeleted: report.recordsDeleted,
    recordsQuarantined: report.recordsQuarantined ?? 0,
    quarantinePruned: report.quarantinePruned ?? 0,
    adopted: report.adopted,
    adoptedContainerIds: report.adoptedContainerIds,
    tempFilesRemoved: report.tempFilesRemoved,
    unattributedTempFiles: report.unattributedTempFiles,
    unattributedRecords: report.unattributedRecords,
    registryEntriesRemoved: report.registryEntriesRemoved,
    auditLinesReconciled: report.auditLinesReconciled,
    maintenanceComplete: report.maintenanceComplete,
    unfinishedAuditFiles: report.unfinishedAuditFiles.slice(0, STARTUP_NAME_CAP),
    unfinishedAuditFileCount: report.unfinishedAuditFiles.length,
    unfinishedSweepRoots: report.unfinishedSweepRoots.slice(0, STARTUP_NAME_CAP),
    unfinishedSweepRootCount: report.unfinishedSweepRoots.length,
    auditListingTruncated: report.auditListingTruncated,
    ...(report.reapFailure === undefined ? {} : { code: report.reapFailure, reapFailure: report.reapFailure }),
    failures: report.failures,
    reconciled: report.reconciled,
    reconcileFailed: report.reconcileFailed,
    reconcileFailureCodes: report.reconcileFailureCodes,
    reconcileFailures: report.reconcileFailures,
  });
}

// The chain head of one session's audit file (OBS-02), logged when the session is created and when it is destroyed. It is read
// from the file tail only. A missing file, or one with no chained line, logs nothing. A file that exists but cannot be read logs
// audit.unreadable (warn). This is an entry record, so it goes to the entry logger (daemon.log in production).
function emitAuditHead(stateDir: string, sessionId: string, writeStderr: (line: string) => void): void {
  const outcome = readAuditHead(join(stateDir, "audit", `${sessionId}.jsonl`));
  if (outcome.state === "head") {
    entryLogger(writeStderr).info("audit.head", { sessionId, seq: outcome.head.seq, lineSha256: outcome.head.hash });
  } else if (outcome.state === "unreadable") {
    entryLogger(writeStderr).warn("audit.unreadable", { sessionId, reason: "unreadable" });
  }
}

// The entry records (D-1704) go to <stateDir>/daemon.log through the rotating file sink. A line the sink refuses goes to the
// stderr writer, so no line is dropped. An injected writer (tests) receives every line itself, and no file is opened.
function entryWriter(
  injected: ((line: string) => void) | undefined,
  stateDir: string,
  stderr: (line: string) => void,
  fallbacks: { lines: number },
  fs: FileSinkOptions["fs"],
): { readonly write: (line: string) => void; readonly close: () => boolean } {
  if (injected !== undefined) {
    return { write: injected, close: () => true };
  }
  const file = createFileSink({ path: daemonLogPath(stateDir), ...(fs === undefined ? {} : { fs }) });
  return {
    write: (line) => {
      try {
        if (file.write(line)) {
          return;
        }
      } catch {
        // The file sink refused the path. The stderr writer below still receives the line.
      }
      fallbacks.lines += 1;
      stderr(line);
    },
    close: () => file.close(),
  };
}

function requestLogger(
  writeStderr: (line: string) => void,
  rawLevel: string | undefined,
  logPath: string,
  fallbacks: { lines: number },
  fs: FileSinkOptions["fs"],
): { readonly logger: Logger; readonly close: () => boolean } {
  const parsed = parseLogLevel(rawLevel);
  const file = createFileSink({ path: logPath, ...(fs === undefined ? {} : { fs }) });
  const logger = createLogger({
    sink: {
      write: (line) => {
        try {
          if (file.write(line)) {
            return true;
          }
        } catch {
          // The file sink refused the path. stderr still receives the line.
        }
        fallbacks.lines += 1;
        writeStderr(line);
        return true;
      },
    },
    level: parsed.level,
    now: () => new Date(),
  });
  if (parsed.invalid) {
    logger.warn("daemon.log-level", { value: parsed.level });
  }
  return { logger, close: () => file.close() };
}

interface SignalWatch {
  // Names how to stop the daemon; the first one given is used. A signal that already arrived stops it at once.
  stoppable(stop: () => Promise<void>): void;
  // Resolves with the exit code once the daemon has stopped.
  outcome(started: StartedDaemon): Promise<number>;
  off(): void;
}

// A signal stops the daemon in process and settles with the outcome of that stop. A stop that arrives over the control channel
// completes done, and the process drains.
function watchSignals(wiring: StopWiring): SignalWatch {
  let stopDaemon: (() => Promise<void>) | undefined;
  let requested = false;
  let settle!: (code: number) => void;
  const settled = new Promise<number>((resolve) => {
    settle = resolve;
  });
  const shutdown = (stop: () => Promise<void>): void => {
    void stop().then(
      () => {
        settle(0);
      },
      (error: unknown) => {
        emitFailure(wiring.writeStderr, codeOf(error), error);
        settle(1);
      },
    );
  };
  const unregister = SIGNALS.map((signal) =>
    wiring.onSignal(signal, () => {
      if (requested) {
        return;
      }
      requested = true;
      if (stopDaemon !== undefined) {
        shutdown(stopDaemon);
      }
    }),
  );
  const off = (): void => {
    for (const unregisterOne of unregister) {
      unregisterOne();
    }
  };
  return {
    stoppable: (stop) => {
      if (stopDaemon !== undefined) {
        return;
      }
      stopDaemon = stop;
      if (requested) {
        shutdown(stop);
      }
    },
    outcome: async (started) => {
      void started.done.then(
        () => {
          // A signal-initiated shutdown reports its own outcome, so done alone never settles it.
          if (!requested) {
            settle(0);
          }
        },
        (error: unknown) => {
          // The listening server failed: its code is the stop reason, and the daemon exits nonzero.
          if (!requested) {
            emitFailure(wiring.writeStderr, codeOf(error), error);
            settle(1);
          }
        },
      );
      const code = await settled;
      off();
      return code;
    },
    off,
  };
}

export async function main(): Promise<void> {
  refuseInspectorSignal();
  installFailureHandlers(writeLine, exitProcess);
  const env = withRuntimeDirFallback({ ...process.env });
  process.exitCode = await runDaemon({ env });
}

type FailureEvent = "uncaughtException" | "unhandledRejection";
const FAILURE_EVENTS: readonly FailureEvent[] = ["uncaughtException", "unhandledRejection"];

// The uncaught-failure handlers (research 3.2). Each writes one daemon.failed line through the entry logger, sets the exit
// code and exits 1. register defaults to process.on, so a test passes a fake and installs no real process handler.
export function installFailureHandlers(
  writeStderr: (line: string) => void,
  exit: (code: number) => void,
  register: (event: FailureEvent, listener: (error: unknown) => void) => void = registerProcessFailure,
): void {
  for (const event of FAILURE_EVENTS) {
    register(event, (error: unknown) => {
      emitFailure(writeStderr, codeOf(error), error);
      process.exitCode = 1;
      exit(1);
    });
  }
}

function registerProcessFailure(event: FailureEvent, listener: (error: unknown) => void): void {
  process.on(event, listener);
}

function exitProcess(code: number): void {
  process.exit(code);
}

// A non-RealmError maps to INTERNAL_ERROR.
function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "INTERNAL_ERROR";
}

// The entry's failure line goes through the logger: one JSON object with ts, level, event and code, redacted like the
// request lines. The ensure parser reads it back by event and code (ensure.ts).
function emitFailure(writeStderr: (line: string) => void, code: ErrorCode, error?: unknown): void {
  // An unexpected error also names where it was thrown; a catalogue error says enough with its code.
  const frames = error instanceof RealmError ? [] : stackFramesOf(error);
  entryLogger(writeStderr).error(FAILURE_EVENT, { code, ...(frames.length === 0 ? {} : { frames }) });
}

function writeLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

function registerSignal(signal: DaemonSignal, handler: () => void): () => void {
  process.on(signal, handler);
  return () => {
    process.off(signal, handler);
  };
}

if (isDirectEntry(import.meta.url, process.argv[1])) {
  void main();
}
