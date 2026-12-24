// The host supervisor of one sandbox (phase 9.5, wave 2). The driver starts the supervisor binary with an exact argument array
// and an exact environment (runtime-channel.ts builds both), with its stdin held open as a pipe. The supervisor exits when that
// pipe closes, so the driver's exit ends every supervisor it started. Its stdout and stderr are appended to the sandbox's
// supervisor.log in its secret directory, opened at spawn, so a supervisor's exit leaves a record. Each spawn first writes one
// separator line naming its time and sandbox. The log is private like the others there, and it survives supervisor exits and respawns.
// It is bounded: a log over MAX_SUPERVISOR_LOG_BYTES is emptied at the next spawn or size check. The descriptor appends, so
// later output continues from the new start.

import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../../core/errors.js";
import { withTimeout } from "../../core/timeout.js";
import { logSupervisorExited, logSupervisorLogUnavailable, logSupervisorSpawned, logSupervisorSpawnFailed } from "./refusal.js";
import { supervisorArguments, supervisorEnvironment } from "./runtime-channel.js";
import { SUPERVISOR_LOG_NAME } from "./secret-store.js";

// How long a supervisor gets to exit after SIGTERM before it is killed.
const STOP_GRACE_MS = 5000;
// How long a supervisor gets to exit after SIGKILL before the stop gives up. SIGKILL cannot be caught, so this only covers kernel
// delivery and reaping.
const KILL_WAIT_MS = 5000;
// The mode of the supervisor's log: private, like the other files in a secret directory.
const SUPERVISOR_LOG_MODE = 0o600;
// The size the log is emptied above, and how often a running supervisor's log is checked.
const MAX_SUPERVISOR_LOG_BYTES = 10 * 1024 * 1024;
const LOG_CHECK_INTERVAL_MS = 60_000;

export interface SupervisorSpawn {
  // The absolute path of the supervisor executable.
  readonly binary: string;
  readonly args: readonly string[];
  // The whole environment of the supervisor. It is not merged with the driver's.
  readonly env: Readonly<Record<string, string>>;
  // The lowercase hex sha256 the supervisor file must have. When set, the file is hashed by path immediately before the spawn and a
  // mismatch refuses with SCHEMA_INVALID. The pin protects against drift and against an accidental or out-of-band replacement of
  // the file. It does not protect against a writer with the same uid: the file is hashed by path and spawned by path, so a swap
  // between the hash and the spawn is not detected.
  readonly expectedSha256?: string;
  // The sandbox the supervisor serves. Its log lines name it, and they name none when it is absent.
  readonly sandboxName?: string;
  // The file the supervisor's stdout and stderr are appended to. It is opened at spawn and never followed when it is a symbolic
  // link. When it cannot be opened the output is discarded and one line names the failure. Absent, the output is discarded.
  readonly logPath?: string;
}

// A started supervisor. stop ends it: SIGTERM, then SIGKILL after a bounded wait. Stopping an exited supervisor does nothing.
// exited resolves when the process exits, however it exits, and hasExited reports whether it already has. The driver uses both to
// refuse a sandbox whose supervisor exits before Ready, and to report a failed sandbox when it exits after.
export interface SupervisorHandle {
  readonly exited: Promise<void>;
  hasExited(): boolean;
  stop(): Promise<void>;
}

// The sha256 of a file as lowercase hex. A file that cannot be read refuses with SCHEMA_INVALID and names no path.
function sha256OfFile(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Refuses with SCHEMA_INVALID unless the file's sha256 equals the expected lowercase hex digest. The refusal names neither the
// digest nor the path.
export function assertSha256OfFile(path: string, expectedSha256: string): void {
  if (sha256OfFile(path) !== expectedSha256) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Opens the supervisor's log for its stdout and stderr: appended to, created at 0600, and never followed when it is a symbolic link.
// Each open first writes one separator line naming the spawn time and sandbox, so each attempt is distinguishable.
// Returns "ignore" when there is no log path or the log cannot be opened or written; the failure is logged on one line.
function openSupervisorLog(options: SupervisorSpawn): number | "ignore" {
  if (options.logPath === undefined) {
    return "ignore";
  }
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  let fd: number | undefined;
  try {
    fd = openSync(options.logPath, flags, SUPERVISOR_LOG_MODE);
    emptyIfOversize(fd);
    writeSync(fd, spawnSeparatorOf(options.sandboxName, new Date()));
    return fd;
  } catch (error: unknown) {
    if (fd !== undefined) {
      closeSync(fd);
    }
    logSupervisorLogUnavailable(options.sandboxName, systemCodeOf(error));
    return "ignore";
  }
}

function systemCodeOf(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown";
}

function emptyIfOversize(fd: number): void {
  if (fstatSync(fd).size > MAX_SUPERVISOR_LOG_BYTES) {
    ftruncateSync(fd, 0);
  }
}

// Empties the log at logPath when it has outgrown its bound. It never follows a symbolic link, and a log that cannot be
// opened is logged on one line.
function capSupervisorLog(logPath: string, sandboxName?: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(logPath, constants.O_WRONLY | constants.O_NOFOLLOW);
    emptyIfOversize(fd);
    return true;
  } catch (error: unknown) {
    logSupervisorLogUnavailable(sandboxName, systemCodeOf(error));
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// The one line a spawn writes to the log: the spawn time as an ISO timestamp, then the sandbox it serves when it is named.
function spawnSeparatorOf(sandboxName: string | undefined, at: Date): string {
  const sandbox = sandboxName === undefined ? "" : ` sandbox=${sandboxName}`;
  return `--- ${at.toISOString()} supervisor spawn${sandbox} ---\n`;
}

// Starts the supervisor. Resolves when the process has spawned, and refuses when it cannot be started or when its file no longer
// matches the expected digest. An error after start is not reported here: the process is already running and the driver stops it
// by signal.
export function spawnSupervisor(options: SupervisorSpawn): Promise<SupervisorHandle> {
  return new Promise<SupervisorHandle>((resolve, reject) => {
    if (options.expectedSha256 !== undefined) {
      try {
        assertSha256OfFile(options.binary, options.expectedSha256);
      } catch (error: unknown) {
        const failure = error instanceof RealmError ? error : makeRealmError("SCHEMA_INVALID");
        logSupervisorSpawnFailed(options.sandboxName, failure.code);
        reject(failure);
        return;
      }
    }
    const output = openSupervisorLog(options);
    let child: ChildProcess;
    try {
      child = spawn(options.binary, [...options.args], {
        env: { ...options.env },
        stdio: ["pipe", output, output],
        shell: false,
        windowsHide: true,
      });
    } finally {
      if (output !== "ignore") {
        closeSync(output);
      }
    }
    let exitedNow = false;
    const { logPath } = options;
    let logCheck: NodeJS.Timeout | undefined;
    if (logPath !== undefined && output !== "ignore") {
      logCheck = setInterval(() => {
        // Drop the interval after the first open failure so a rotated-away log is logged once, not every tick.
        if (!capSupervisorLog(logPath, options.sandboxName)) {
          clearInterval(logCheck);
        }
      }, LOG_CHECK_INTERVAL_MS).unref();
    }
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", (code, signal) => {
        exitedNow = true;
        clearInterval(logCheck);
        logSupervisorExited(options.sandboxName, child.pid, code, signal);
        resolveExit();
      });
    });
    let spawnedNow = false;
    child.on("error", () => {
      if (!spawnedNow) {
        clearInterval(logCheck);
      }
      const failure = makeRealmError("OPENSHELL_START_FAILED");
      // An error after the spawn leaves the start resolved, so it is not a spawn failure and is not logged as one.
      if (!spawnedNow) {
        logSupervisorSpawnFailed(options.sandboxName, failure.code);
      }
      reject(failure);
    });
    child.once("spawn", () => {
      spawnedNow = true;
      logSupervisorSpawned(options.sandboxName, child.pid);
      resolve({
        exited,
        hasExited: () => exitedNow,
        stop: async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            return;
          }
          await endSupervisorProcess(child, exited);
        },
      });
    });
  });
}

// What one sandbox's host supervisor is started for: the sandbox it serves, its files, and the gateway it dials. create and the startup
// respawn both start it through launchSandboxSupervisor, so the argument array and the environment are built in one place.
export interface SandboxSupervisorLaunch {
  readonly binary: string;
  readonly gatewayEndpoint: string;
  readonly gatewayCaPath: string;
  readonly image: string;
  readonly sandboxId: string;
  readonly sandboxName: string;
  readonly secretDir: string;
  readonly sshSocketPath: string;
}

// Starts the sandbox's host supervisor through the runtime host's spawn, with the argument array and the environment the channel builds.
export function launchSandboxSupervisor(
  runtime: { spawnSupervisor(options: SupervisorSpawn): Promise<SupervisorHandle> },
  launch: SandboxSupervisorLaunch,
): Promise<SupervisorHandle> {
  return runtime.spawnSupervisor({
    binary: launch.binary,
    sandboxName: launch.sandboxName,
    logPath: join(launch.secretDir, SUPERVISOR_LOG_NAME),
    args: supervisorArguments({
      sandboxId: launch.sandboxId,
      sandboxName: launch.sandboxName,
      gatewayEndpoint: launch.gatewayEndpoint,
      secretDir: launch.secretDir,
      sshSocketPath: launch.sshSocketPath,
    }),
    env: supervisorEnvironment({
      sandboxId: launch.sandboxId,
      sandboxName: launch.sandboxName,
      gatewayEndpoint: launch.gatewayEndpoint,
      gatewayCaPath: launch.gatewayCaPath,
      image: launch.image,
    }),
  });
}

// Ends a supervisor process: SIGTERM, then SIGKILL when it has not exited within graceMs. Rejects with CLEANUP_FAILED when it still has
// not exited within killWaitMs after SIGKILL, so a stop that cannot finish fails instead of hanging the delete that awaits it.
export async function endSupervisorProcess(
  child: { kill(signal: NodeJS.Signals): boolean },
  exited: Promise<void>,
  bounds: { readonly graceMs: number; readonly killWaitMs: number } = { graceMs: STOP_GRACE_MS, killWaitMs: KILL_WAIT_MS },
): Promise<void> {
  child.kill("SIGTERM");
  const exitedInGrace = await settledWithin(exited, bounds.graceMs);
  if (!exitedInGrace) {
    child.kill("SIGKILL");
    await withTimeout(exited, bounds.killWaitMs, "CLEANUP_FAILED");
  }
}

// Resolves true when the promise settles within the given time, and false when the time runs out first.
function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
