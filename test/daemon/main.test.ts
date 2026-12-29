// Daemon entry tests (RT-01, P6-D1, P6-D4). runDaemon is driven with fakes for start, the
// control-channel down, signals, and stderr. The config reader is the real readRuntimeConfigFile
// over files in a temporary directory. No daemon is started and no process signal is registered.

import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAuditFile } from "../../src/audit/chain.js";
import { appendAudit } from "../../src/audit/log.js";
import { makeRealmError } from "../../src/core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../../src/daemon/channel.js";
import {
  runDaemon,
  ANCHOR_CADENCE_INTERVAL_MS,
  installFailureHandlers,
  type DaemonDeps,
  type DaemonSignal,
  type DaemonStartOptions,
} from "../../src/daemon/main.js";
import { startDaemon, type StartedDaemon } from "../../src/daemon/daemon.js";
import { daemonLogPath, daemonStartFailureSince } from "../../src/daemon/ensure.js";
import { defaultPolicyPath } from "../../src/runtime/host-paths.js";
import { TEARDOWN_TIMEOUT_MS } from "../../src/lifecycle/bounds.js";
import { DAEMON_REPLY_ALLOWANCE_MS } from "../../src/daemon/sessions.js";
import { sessionIdOfWorkspace, type EnvironmentLike } from "../../src/session/paths.js";
import { bindRoot } from "../../src/fs/root.js";
import type { SessionContainers } from "../../src/runtime/session-execution.js";
import { SessionStore } from "../../src/session/store.js";
import { listWorkspaceEntryIds, workspaceRegistryDirOf, writeWorkspaceEntry } from "../../src/session/workspace-registry.js";
import { loadOrGenerateAnchorKey } from "../../src/audit/anchor-key.js";
import type { CheckResult } from "../../src/doctor/checks.js";

// Every entry line is one JSON object written through the logger: ts, level, event, then code. The timestamp is checked
// and dropped, so the rest of the line compares exactly.
function entryOf(line: string): Record<string, unknown> {
  const { ts, ...fields } = JSON.parse(line) as Record<string, unknown>;
  assert.equal(typeof ts === "string" && !Number.isNaN(Date.parse(ts)), true);
  return fields;
}


function failed(code: string): Record<string, unknown> {
  return { level: "error", event: "daemon.failed", code };
}

function startupOf(lines: readonly string[]): Record<string, unknown> {
  const value = entryOf(lines[0] ?? "");
  assert.equal(value["event"], "daemon.startup");
  return value;
}
const SOCKET_PATH = "/run/realm-test/control.sock";
const IMAGE = `registry.example/realm/workload@sha256:${"a".repeat(64)}`;

// runDaemon never reaches a session: a signal stops the started daemon in process, and no control message is sent for it.

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-daemon-main-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Writes the config under the XDG config home that the returned environment points at.
function writeConfig(dir: string, value: unknown): EnvironmentLike {
  mkdirSync(join(dir, "realm"), { recursive: true });
  writeFileSync(join(dir, "realm", "config.json"), JSON.stringify(value));
  return { XDG_CONFIG_HOME: dir };
}

function validConfig(dir: string): Record<string, unknown> {
  return {
    image: IMAGE,
    stateDir: join(dir, "state"),
    workspaceRoot: join(dir, "workspace"),
  };
}

function startedWith(done: Promise<void>): StartedDaemon {
  return {
    socketPath: SOCKET_PATH,
    done,
    stop: () => Promise.resolve(),
    session: () => undefined,
    committedCount: () => 0,
    isCommitted: () => false,
  };
}

interface Harness {
  readonly deps: DaemonDeps;
  readonly lines: string[];
  readonly handlers: Map<DaemonSignal, () => void>;
  readonly registered: Promise<void>;
}

function harness(env: EnvironmentLike, overrides: Partial<Omit<DaemonDeps, "env">> = {}): Harness {
  const lines: string[] = [];
  const handlers = new Map<DaemonSignal, () => void>();
  let markRegistered: () => void = () => undefined;
  const registered = new Promise<void>((resolve) => {
    markRegistered = () => {
      resolve();
    };
  });
  const deps: DaemonDeps = {
    env,
    writeStderr: (line: string) => {
      lines.push(line);
    },
    onSignal: (signal, handler) => {
      handlers.set(signal, handler);
      markRegistered();
      return () => {
        handlers.delete(signal);
      };
    },
    ...overrides,
  };
  return { deps, lines, handlers, registered };
}

// An unexpected error adds its stack frames to the line; the frames are not part of the compared shape.
function withoutFrames(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "frames"));
}

void test("a missing config returns 1 and reports SCHEMA_INVALID without starting", async (t) => {
  const dir = tempDir(t);
  let starts = 0;
  const h = harness(
    { XDG_CONFIG_HOME: dir },
    {
      start: () => {
        starts += 1;
        return Promise.reject(makeRealmError("SCHEMA_INVALID"));
      },
    },
  );

  assert.equal(await runDaemon(h.deps), 1);
  assert.equal(starts, 0);
  assert.deepEqual(h.lines.map(entryOf), [failed("SCHEMA_INVALID")]);
});

void test("a confined daemon returns 1 with one DAEMON_CONFINED failure line before any config is read or start called", async (t) => {
  const dir = tempDir(t);
  let starts = 0;
  let configReads = 0;
  const h = harness(writeConfig(dir, validConfig(dir)), {
    refuseConfined: () => {
      throw makeRealmError("DAEMON_CONFINED");
    },
    readConfig: () => {
      configReads += 1;
      return {};
    },
    start: () => {
      starts += 1;
      return Promise.reject(makeRealmError("SCHEMA_INVALID"));
    },
  });

  assert.equal(await runDaemon(h.deps), 1);
  assert.equal(starts, 0);
  assert.equal(configReads, 0);
  assert.deepEqual(h.lines.map(entryOf), [failed("DAEMON_CONFINED")]);
});

void test("D-28-02: a config that carries the retired andaUrl key returns 1 with one failure line that holds only the catalogue code", async (t) => {
  const dir = tempDir(t);
  const env = writeConfig(dir, { ...validConfig(dir), andaUrl: "http://127.0.0.1:7777/" });
  let starts = 0;
  const h = harness(env, {
    start: () => {
      starts += 1;
      return Promise.reject(makeRealmError("SCHEMA_INVALID"));
    },
  });

  assert.equal(await runDaemon(h.deps), 1);
  assert.equal(starts, 0);
  assert.deepEqual(h.lines.map(entryOf), [failed("SCHEMA_INVALID")]);
  assert.doesNotMatch(h.lines.join("\n"), /andaUrl|removed|127\.0\.0\.1/);
});

void test("a valid config starts once with the derived options and resolves 0 on teardown", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const env = writeConfig(dir, raw);
  const calls: DaemonStartOptions[] = [];
  const h = harness(env, {
    start: (options) => {
      calls.push(options);
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.stateDir, raw["stateDir"]);
  assert.equal(call.policyPath, defaultPolicyPath(String(raw["stateDir"])));
  assert.deepEqual(call.runtimeInput, raw);
  assert.equal(call.libpodSocketPath, undefined);
  assert.equal(call.secretRoot, join(String(raw["stateDir"]), "secrets"));
  assert.equal(call.sandboxStateRoot, join(String(raw["stateDir"]), "sandboxes"));
  assert.deepEqual(call.env, env);
  assert.deepEqual(h.lines, []);
});
void test("REALM_ALLOW_ROOTFUL_PODMAN=1 reaches the started daemon as allowRootfulPodman true; unset, it is absent", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const writeConfigEnv = writeConfig(dir, raw);
  const calls: DaemonStartOptions[] = [];
  const start = (options: DaemonStartOptions): Promise<StartedDaemon> => {
    calls.push(options);
    return Promise.resolve(startedWith(Promise.resolve()));
  };
  const optedIn = harness({ ...writeConfigEnv, REALM_ALLOW_ROOTFUL_PODMAN: "1" }, { start });
  assert.equal(await runDaemon(optedIn.deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.allowRootfulPodman, true);
  const defaulted = harness(writeConfigEnv, { start });
  assert.equal(await runDaemon(defaulted.deps), 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.allowRootfulPodman, undefined);
  assert.equal("allowRootfulPodman" in (calls[1] ?? {}), false);
});

void test("OBS-02: a request line is written to the bounded daemon log, not stderr", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  mkdirSync(String(raw["stateDir"]), { recursive: true });
  const h = harness(writeConfig(dir, raw), {
    start: (options) => {
      options.logger?.info("up.begin", { correlationId: "c1" });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  const text = readFileSync(join(String(raw["stateDir"]), "requests.log"), "utf8");
  assert.equal(text.includes("\"event\":\"up.begin\""), true);
  assert.equal(h.lines.some((line) => line.includes("up.begin")), false);
});

void test("OBS-02: a request line falls back to stderr when the log path is not a file", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const env = writeConfig(dir, raw);
  mkdirSync(String(raw["stateDir"]), { recursive: true });
  mkdirSync(join(String(raw["stateDir"]), "requests.log"));
  const h = harness(env, {
    start: (options) => {
      options.logger?.info("up.begin", { correlationId: "c1" });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.some((line) => line.includes("up.begin")), true);
});

void test("OBS-02: a request line the file sink refuses reaches stderr and is not counted as dropped", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const env = writeConfig(dir, raw);
  mkdirSync(String(raw["stateDir"]), { recursive: true });
  mkdirSync(join(String(raw["stateDir"]), "requests.log"));
  let dropped: number | undefined;
  const h = harness(env, {
    start: (options) => {
      options.logger?.info("up.begin", { correlationId: "c1" });
      dropped = options.logger?.droppedLines();
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.some((line) => line.includes("up.begin")), true);
  assert.equal(dropped, 0, "the stderr fallback delivers the line, so the sink does not report it as refused");
});

void test("P17-O4: an unrecognised REALM_LOG_LEVEL logs one daemon.log-level warn line", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  mkdirSync(String(raw["stateDir"]), { recursive: true });
  let starts = 0;
  const h = harness({ ...writeConfig(dir, raw), REALM_LOG_LEVEL: "verbose" }, {
    start: () => {
      starts += 1;
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(starts, 1);
  const warns = readFileSync(join(String(raw["stateDir"]), "requests.log"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(entryOf)
    .filter((entry) => entry["event"] === "daemon.log-level");
  assert.equal(warns.length, 1);
  assert.equal(warns[0]?.["level"], "warn");
});

void test("ruling 1: a request log that fails to close is named on stderr once, and the start still returns", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  mkdirSync(String(raw["stateDir"]), { recursive: true });
  // An empty log, so the first write opens the descriptor that close fails on, and the boundary probe does not run.
  writeFileSync(join(String(raw["stateDir"]), "requests.log"), "");
  const h = harness(writeConfig(dir, raw), {
    logFs: {
      close: () => {
        throw new Error("close failed");
      },
    },
    start: (options) => {
      options.logger?.info("up.end");
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.filter((line) => line.includes('"event":"requests.log-close"')).length, 1, "the failed close is named once");
});

void test("ruling 14: a request log line the file cannot take goes to stderr, and the start sees it counted in logLinesFallback", async (t) => {
  const dir = tempDir(t);
  let fallbacks: number | undefined;
  const h = harness(writeConfig(dir, validConfig(dir)), {
    logFs: {
      write: () => {
        throw new Error("disk full");
      },
    },
    start: (options) => {
      options.logger?.info("up.end");
      fallbacks = options.logLinesFallback?.();
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(fallbacks, 1, "the one line that went to stderr is counted");
  assert.ok(h.lines.some((line) => line.includes('"event":"up.end"')), "the line reached stderr");
});

void test("CRASH-04: the start's onStartup report is written as one stderr line with the container ids", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: ["c0ffee", "decaf1"],
        removedCauses: ["c0ffee pids-limit", "decaf1 no-record"],
        removalCodes: [],
        containersRemoved: 2,
        recordsDeleted: 1,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 0,
        adoptedContainerIds: [],
        tempFilesRemoved: 3,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 4,
        truncated: false,
        unfinishedSweepRoots: [],
        unfinishedAuditFiles: [],
        auditListingTruncated: false,
        maintenanceComplete: true,
        failureCodes: [],
        unattributedRecordCodes: [],
        failures: 0,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1);
  assert.deepEqual(startupOf(h.lines), {
    level: "info",
    event: "daemon.startup",
    containersRemoved: 2,
    containerIds: ["c0ffee", "decaf1"],
    removedCauses: ["c0ffee pids-limit", "decaf1 no-record"],
    removalCodes: [],
    recordsDeleted: 1,
    recordsQuarantined: 0,
        quarantinePruned: 0,
    adopted: 0,
    adoptedContainerIds: [],
    tempFilesRemoved: 3,
    unattributedTempFiles: 0,
    unattributedRecords: 0,
    registryEntriesRemoved: 0,
    auditLinesReconciled: 4,
    maintenanceComplete: true,
    unfinishedAuditFiles: [],
    unfinishedAuditFileCount: 0,
    unfinishedSweepRoots: [],
    unfinishedSweepRootCount: 0,
    auditListingTruncated: false,
    failures: 0,
    reconciled: 0,
    reconcileFailed: 0,
    reconcileFailureCodes: [],
    reconcileFailures: [],
  });
});

void test("CRASH-04: the startup line names the adopted count", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: [],
        removedCauses: [],
        removalCodes: [],
        containersRemoved: 0,
        recordsDeleted: 0,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 2,
        adoptedContainerIds: ["aa11bb", "cc22dd"],
        tempFilesRemoved: 0,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 0,
        truncated: false,
        unfinishedSweepRoots: [],
        unfinishedAuditFiles: [],
        auditListingTruncated: false,
        maintenanceComplete: true,
        failureCodes: [],
        unattributedRecordCodes: [],
        failures: 0,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1);
  const adopting = startupOf(h.lines);
  assert.equal(adopting["adopted"], 2);
  assert.deepEqual(adopting["adoptedContainerIds"], ["aa11bb", "cc22dd"]);
  assert.equal(adopting["containersRemoved"], 0);
  assert.equal(adopting["recordsDeleted"], 0);
});

void test("CRASH-04: the startup line has no id brackets when no container was removed, and names failures only when there are some", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: [],
        removedCauses: [],
        removalCodes: [],
        adoptedContainerIds: [],
        containersRemoved: 0,
        recordsDeleted: 0,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 0,
        tempFilesRemoved: 0,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 0,
        truncated: false,
        unfinishedSweepRoots: [],
        unfinishedAuditFiles: [],
        auditListingTruncated: false,
        maintenanceComplete: true,
        failureCodes: [],
        unattributedRecordCodes: [],
        failures: 2,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1);
  const quiet = startupOf(h.lines);
  assert.equal(quiet["containersRemoved"], 0);
  assert.equal(quiet["tempFilesRemoved"], 0);
  assert.equal(quiet["auditLinesReconciled"], 0);
  assert.equal(quiet["maintenanceComplete"], true);
  assert.equal(quiet["failures"], 2);
  assert.equal(quiet["reapFailure"], undefined);
});

void test("STARTUP budget: the startup line says maintenanceComplete=false and names the unfinished audit files and sweep roots", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: [],
        removedCauses: [],
        removalCodes: [],
        adoptedContainerIds: [],
        containersRemoved: 0,
        recordsDeleted: 0,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 0,
        tempFilesRemoved: 0,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 0,
        truncated: true,
        unfinishedSweepRoots: ["<workspace>", "<state>/sessions"],
        unfinishedAuditFiles: ["a.jsonl", "daemon.jsonl"],
        auditListingTruncated: false,
        maintenanceComplete: false,
        failureCodes: [],
        unattributedRecordCodes: [],
        failures: 0,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1);
  const unfinished = startupOf(h.lines);
  assert.equal(unfinished["maintenanceComplete"], false);
  assert.equal(unfinished["tempFilesRemoved"], 0);
  assert.equal(unfinished["auditLinesReconciled"], 0);
  assert.equal(unfinished["unfinishedAuditFileCount"], 2);
  assert.deepEqual(unfinished["unfinishedAuditFiles"], ["a.jsonl", "daemon.jsonl"]);
  assert.equal(unfinished["unfinishedSweepRootCount"], 2);
  assert.deepEqual(unfinished["unfinishedSweepRoots"], ["<workspace>", "<state>/sessions"]);
});

void test("CRASH-04: a failed reap's partial report is logged, then the start failure, and the exit code is 1", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: ["0123abcd"],
        removedCauses: [],
        removalCodes: [],
        adoptedContainerIds: [],
        containersRemoved: 1,
        recordsDeleted: 0,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 0,
        tempFilesRemoved: 0,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 0,
        truncated: false,
        unfinishedSweepRoots: [],
        unfinishedAuditFiles: [],
        auditListingTruncated: false,
        maintenanceComplete: false,
        failureCodes: [],
        unattributedRecordCodes: [],
        reapFailure: "REALM_STOPPING",
        failures: 1,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.reject(makeRealmError("REALM_STOPPING"));
    },
  });

  assert.equal(await runDaemon(h.deps), 1);
  assert.equal(h.lines.length, 2);
  const partial = startupOf(h.lines);
  assert.equal(partial["containersRemoved"], 1);
  assert.deepEqual(partial["containerIds"], ["0123abcd"]);
  assert.equal(partial["tempFilesRemoved"], 0);
  assert.equal(partial["auditLinesReconciled"], 0);
  assert.equal(partial["reapFailure"], "REALM_STOPPING");
  assert.equal(partial["code"], "REALM_STOPPING");
  assert.equal(partial["failures"], 1);
  assert.deepEqual(entryOf(h.lines[1] ?? ""), failed("REALM_STOPPING"));
});

void test("STARTUP budget: a long unfinished list is sampled at ten names, the count stays exact, and a truncated audit listing is named", async (t) => {
  const dir = tempDir(t);
  const names = Array.from({ length: 12 }, (_unused, index) => `s${String(index)}.jsonl`);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onStartup?.({
        containerIds: [],
        removedCauses: [],
        removalCodes: [],
        adoptedContainerIds: [],
        containersRemoved: 0,
        recordsDeleted: 0,
        recordsQuarantined: 0,
        quarantinePruned: 0,
        adopted: 0,
        tempFilesRemoved: 0,
        unattributedTempFiles: 0,
        unattributedRecords: 0,
        registryEntriesRemoved: 0,
        auditLinesReconciled: 0,
        truncated: false,
        unfinishedSweepRoots: [],
        unfinishedAuditFiles: names,
        auditListingTruncated: true,
        maintenanceComplete: false,
        failureCodes: [],
        unattributedRecordCodes: [],
        failures: 0,
        reconciled: 0,
        reconcileFailed: 0,
        reconcileFailureCodes: [],
        reconcileFailures: [],
      });
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1);
  const listed = startupOf(h.lines);
  assert.equal(listed["auditListingTruncated"], true);
  assert.equal(listed["unfinishedAuditFileCount"], 12);
  assert.deepEqual(listed["unfinishedAuditFiles"], names.slice(0, 10));
  assert.equal(listed["tempFilesRemoved"], 0);
  assert.equal(listed["auditLinesReconciled"], 0);
  assert.equal(listed["maintenanceComplete"], false);
});

void test("secretRoot and sandboxStateRoot in config.json are passed to the daemon start, and a stale root variable is ignored", async (t) => {
  const dir = tempDir(t);
  const secretRoot = join(dir, "secrets");
  const sandboxStateRoot = join(dir, "sandboxes");
  const raw = { ...validConfig(dir), secretRoot, sandboxStateRoot };
  const env = {
    ...writeConfig(dir, raw),
    REALM_DRIVER_SECRET_ROOT: join(dir, "stale-secrets"),
    REALM_DRIVER_WORKSPACE_ROOT: join(dir, "stale-workspace"),
    REALM_DRIVER_STATE_ROOT: join(dir, "stale-sandboxes"),
  };
  const calls: DaemonStartOptions[] = [];
  const h = harness(env, {
    start: (options) => {
      calls.push(options);
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  const started = calls[0];
  assert.ok(started);
  assert.equal(started.secretRoot, secretRoot);
  assert.equal(started.sandboxStateRoot, sandboxStateRoot);
});

void test("omitted secret and sandbox roots are derived under stateDir even when the environment variables are empty", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  for (const env of [writeConfig(dir, raw), { ...writeConfig(dir, raw), REALM_DRIVER_STATE_ROOT: "", REALM_DRIVER_SECRET_ROOT: "" }]) {
    const calls: DaemonStartOptions[] = [];
    const h = harness(env, {
      start: (options) => {
        calls.push(options);
        return Promise.resolve(startedWith(Promise.resolve()));
      },
    });
    assert.equal(await runDaemon(h.deps), 0);
    const started = calls[0];
    assert.ok(started);
    assert.equal(started.secretRoot, join(String(raw["stateDir"]), "secrets"));
    assert.equal(started.sandboxStateRoot, join(String(raw["stateDir"]), "sandboxes"));
  }
});

void test("a start rejecting with a RealmError returns 1 and writes its code", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: () => Promise.reject(makeRealmError("LOCK_CONFLICT")),
  });

  assert.equal(await runDaemon(h.deps), 1);
  assert.deepEqual(h.lines.map(entryOf), [failed("LOCK_CONFLICT")]);
});

void test("a start rejecting with a non-RealmError is reported as INTERNAL_ERROR without its message", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: () => Promise.reject(new Error("raw detail that must not print")),
  });

  assert.equal(await runDaemon(h.deps), 1);
  assert.deepEqual(h.lines.map((line) => withoutFrames(entryOf(line))), [failed("INTERNAL_ERROR")]);
  assert.ok(!h.lines.join("").includes("raw detail"));
});

void test("a signal stops the started daemon in process and resolves 0, with no socket line", async (t) => {
  const dir = tempDir(t);
  let finishTeardown: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    finishTeardown = () => {
      resolve();
    };
  });
  let stops = 0;
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: () =>
      Promise.resolve({
        ...startedWith(done),
        stop: () => {
          stops += 1;
          finishTeardown();
          return Promise.resolve();
        },
      }),
  });

  const run = runDaemon(h.deps);
  await h.registered;
  const handler = h.handlers.get("SIGTERM");
  assert.ok(handler !== undefined);
  handler();

  assert.equal(await run, 0);
  assert.equal(stops, 1);
  assert.equal(h.handlers.size, 0, "signal listeners are removed once the daemon stops");
  assert.deepEqual(h.lines, []);
});

void test("a stop that rejects during a signal shutdown returns 1 with its code", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: () =>
      Promise.resolve({
        ...startedWith(new Promise<void>(() => undefined)),
        stop: () => Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")),
      }),
  });

  const run = runDaemon(h.deps);
  await h.registered;
  const handler = h.handlers.get("SIGINT");
  assert.ok(handler !== undefined);
  handler();

  assert.equal(await run, 1);
  assert.deepEqual(h.lines.map(entryOf), [failed("AGENTOS_STOP_FAILED")]);
});

void test("the CLI down bound outlasts the daemon teardown bound", () => {
  assert.ok(
    CONTROL_TIMEOUT_MS.down >= TEARDOWN_TIMEOUT_MS + 2 * DAEMON_REPLY_ALLOWANCE_MS,
    "the CLI must not give up before the daemon finishes teardown",
  );
});

void test("OBS-02: an early startup failure is one logger JSON line, and the ensure parser reads its code", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const stateDir = String(raw["stateDir"]);
  mkdirSync(stateDir, { recursive: true });
  const logPath = daemonLogPath(stateDir);
  const lines: string[] = [];
  // The detached daemon inherits the startup log as stderr, so each entry line lands in the file the ensure parser reads.
  const deps: DaemonDeps = {
    env: writeConfig(dir, raw),
    writeStderr: (line: string) => {
      lines.push(line);
      appendFileSync(logPath, `${line}\n`);
    },
    start: () => Promise.reject(makeRealmError("POLICY_DENIED")),
  };

  assert.equal(await runDaemon(deps), 1);
  assert.equal(lines.length, 1);
  const [line] = lines;
  assert.ok(line !== undefined);
  const value = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual(Object.keys(value), ["ts", "level", "event", "code"]);
  assert.equal(Number.isNaN(Date.parse(String(value["ts"]))), false);
  assert.equal(value["level"], "error");
  assert.equal(value["event"], "daemon.failed");
  assert.equal(value["code"], "POLICY_DENIED");
  assert.equal(readFileSync(logPath, "utf8"), `${line}\n`);
  assert.equal(daemonStartFailureSince(stateDir, 0).code, "POLICY_DENIED");
});

void test("OBS-02: audit.head logs the chain head of a session's audit file when the session is created, not the daemon's", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const stateDir = String(raw["stateDir"]);
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const sessionId = sessionIdOfWorkspace(realpathSync(workspace));
  mkdirSync(join(stateDir, "audit"), { recursive: true });
  for (let index = 0; index < 3; index += 1) {
    appendAudit(stateDir, {
      sessionId,
      tool: "status",
      outcome: "ok",
      phase: "admission",
      correlationId: `head-${String(index)}`,
    });
  }
  const head = verifyAuditFile(join(stateDir, "audit", `${sessionId}.jsonl`)).head;
  assert.ok(head !== undefined);
  const h = harness(writeConfig(dir, raw), {
    start: (options) => {
      options.onAuditHead?.(sessionId);
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1, "one audit.head line for the session's create");
  assert.deepEqual(entryOf(h.lines[0] ?? ""), {
    level: "info",
    event: "audit.head",
    sessionId,
    seq: head.seq,
    lineSha256: head.hash,
  });
  assert.equal(existsSync(join(stateDir, "audit", "daemon.jsonl")), false, "the daemon has no audit file");
});

void test("OBS-02: audit.head logs nothing when the session's audit file is missing", async (t) => {
  const dir = tempDir(t);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => {
      options.onAuditHead?.("sess-absent");
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.deepEqual(h.lines, []);
});

void test("OBS-02: audit.unreadable is logged as a warn when the session's audit file cannot be read", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  const stateDir = String(raw["stateDir"]);
  mkdirSync(join(stateDir, "audit"), { recursive: true });
  // A symlink is refused by the no-follow open, so the file exists and cannot be read.
  symlinkSync(join(dir, "elsewhere.jsonl"), join(stateDir, "audit", "sess-link.jsonl"));
  const h = harness(writeConfig(dir, raw), {
    start: (options) => {
      options.onAuditHead?.("sess-link");
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });

  assert.equal(await runDaemon(h.deps), 0);
  assert.equal(h.lines.length, 1, "one audit.unreadable line for the session");
  assert.deepEqual(entryOf(h.lines[0] ?? ""), {
    level: "warn",
    event: "audit.unreadable",
    sessionId: "sess-link",
    reason: "unreadable",
  });
});

interface FailureRun {
  readonly lines: string[];
  readonly exits: number[];
  readonly listeners: Map<string, (error: unknown) => void>;
}

// Installs the failure handlers over a fake registry, so no process handler is registered and each exit is recorded.
function installFailureRun(): FailureRun {
  const run: FailureRun = { lines: [], exits: [], listeners: new Map<string, (error: unknown) => void>() };
  installFailureHandlers(
    (line) => {
      run.lines.push(line);
    },
    (code) => {
      run.exits.push(code);
    },
    (event, listener) => {
      run.listeners.set(event, listener);
    },
  );
  return run;
}

void test("uncaught: each failure event writes one daemon.failed line with its code, sets exit code 1, and exits once with 1", (t) => {
  const previous = process.exitCode;
  t.after(() => {
    process.exitCode = previous;
  });
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    for (const [error, code] of [
      [makeRealmError("LOCK_CONFLICT"), "LOCK_CONFLICT"],
      [new Error("not a catalogue error"), "INTERNAL_ERROR"],
    ] as const) {
      const run = installFailureRun();
      const listener = run.listeners.get(event);
      assert.ok(listener !== undefined, `${event} has a handler`);
      process.exitCode = 0;
      listener(error);
      assert.deepEqual(run.lines.map((line) => withoutFrames(entryOf(line))), [failed(code)]);
      assert.equal(process.exitCode, 1);
      assert.deepEqual(run.exits, [1]);
    }
  }
});

void test("a failed start writes daemon.failed to <stateDir>/daemon.log, not only to stderr (D-1704)", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(dir, "workspace"), { recursive: true });
  const deps: DaemonDeps = {
    env: writeConfig(dir, validConfig(dir)),
    start: () => Promise.reject(makeRealmError("AGENTOS_CRASH_LOOP")),
  };
  assert.equal(await runDaemon(deps), 1);
  const records = readFileSync(join(stateDir, "daemon.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(records.some((record) => record["event"] === "daemon.failed" && record["code"] === "AGENTOS_CRASH_LOOP"));
});

// The libpod double of a start with no container: every listing is empty, so the reap has no candidate to judge.
function noContainers(): SessionContainers {
  return {
    info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
    listContainersByLabel: () => Promise.resolve([]),
    inspectContainer: () => Promise.resolve(null),
    stopContainer: () => Promise.resolve(),
    removeContainer: () => Promise.resolve(),
  };
}

// MULTI-03 (plan 09 T2): a startup removes the registry entry and the record an earlier generation left, and the startup line
// reports both. The start is the real startDaemon; only its libpod seam is a double, with no container to reap.
void test("MULTI-03: a startup removes a leftover registry entry and record, and the startup line reports both", async (t) => {
  const dir = realpathSync(tempDir(t));
  const stateDir = join(dir, "state");
  const ws = join(dir, "workspace");
  mkdirSync(ws, { recursive: true });
  // The leftover's id is the workspace's own: a registry entry is valid only for the id derived from its realpath.
  const leftoverSession = sessionIdOfWorkspace(ws);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(defaultPolicyPath(stateDir), JSON.stringify({ mode: "advisory", workspaceRoots: [ws] }));
  // The leftover of an earlier generation: a record with no container, and the registry entry that names its workspace.
  new SessionStore(stateDir).save({
    realmId: "realm-leftover",
    sessionId: leftoverSession,
    workspaceRoot: ws,
    state: "unbound",
    controlSocketPath: join(dir, "control.sock"),
    containerId: null,
  }, null);
  writeWorkspaceEntry(stateDir, bindRoot(ws), leftoverSession);
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => startDaemon({ ...options, libpod: noContainers() }),
  });

  const run = runDaemon(h.deps);
  await h.registered;
  const handler = h.handlers.get("SIGTERM");
  assert.ok(handler !== undefined);
  handler();
  assert.equal(await run, 0);

  const startup = h.lines.map(entryOf).find((value) => value["event"] === "daemon.startup");
  assert.ok(startup !== undefined, "the startup line is written");
  assert.equal(startup["registryEntriesRemoved"], 1);
  assert.equal(startup["recordsDeleted"], 0);
  assert.equal(startup["recordsQuarantined"], 1);
  assert.equal(startup["unattributedTempFiles"], 0);
  assert.equal(startup["unattributedRecords"], 0);
  assert.equal(startup["containersRemoved"], 0, "an existing field keeps its name and value");
  assert.deepEqual(listWorkspaceEntryIds(stateDir), [], "the entry's file is gone");
  assert.equal(new SessionStore(stateDir).load(leftoverSession), null, "the record leaves the live store");
  assert.equal(
    existsSync(join(stateDir, "sessions", "quarantine", `${leftoverSession}.json`)),
    true,
    "the record is quarantined, not deleted (F2)",
  );
});

// MULTI-03 (plan 09 T2): a registry cleanup that fails is a reap failure. The report names the code, nothing is served, and the
// start fails with that same code.
void test("MULTI-03: a registry cleanup that fails is a reap failure: the report names its code and the start fails with it", async (t) => {
  const dir = realpathSync(tempDir(t));
  const stateDir = join(dir, "state");
  const ws = join(dir, "workspace");
  mkdirSync(ws, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(defaultPolicyPath(stateDir), JSON.stringify({ mode: "advisory", workspaceRoots: [ws] }));
  // The registry directory is a file, so listing it fails once the reap has run.
  writeFileSync(workspaceRegistryDirOf(stateDir), "not a directory");
  const h = harness(writeConfig(dir, validConfig(dir)), {
    start: (options) => startDaemon({ ...options, libpod: noContainers() }),
  });

  assert.equal(await runDaemon(h.deps), 1);
  const lines = h.lines.map(entryOf);
  const startup = lines.find((value) => value["event"] === "daemon.startup");
  assert.ok(startup !== undefined, "the startup line is written");
  assert.equal(startup["reapFailure"], "SCHEMA_INVALID");
  assert.equal(startup["code"], "SCHEMA_INVALID");
  assert.equal(startup["failures"], 1);
  assert.equal(startup["registryEntriesRemoved"], 0);
  assert.ok(
    lines.some((value) => value["event"] === "daemon.failed" && value["code"] === "SCHEMA_INVALID"),
    "the start fails with the same code",
  );
});

void test("Phase 93: a daemon keypair enables the anchor cadence with the startup binary snapshot", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  loadOrGenerateAnchorKey(String(raw["stateDir"]));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "podman"), "fake podman\n");
  chmodSync(join(binDir, "podman"), 0o755);
  writeFileSync(join(binDir, "openshell"), "fake openshell\n");
  chmodSync(join(binDir, "openshell"), 0o755);
  const calls: DaemonStartOptions[] = [];
  const h = harness(
    { ...writeConfig(dir, raw), PATH: binDir },
    {
      start: (options) => {
        calls.push(options);
        return Promise.resolve(startedWith(Promise.resolve()));
      },
      runChecks: () => Promise.resolve([]),
    },
  );
  assert.equal(await runDaemon(h.deps), 0);
  const cadence = calls[0]?.anchorCadence;
  assert.ok(cadence !== undefined, "loadDaemonAnchorKey succeeded, so the cadence is enabled");
  assert.equal(cadence.intervalMs, ANCHOR_CADENCE_INTERVAL_MS);
  assert.match(cadence.pseudonymOf?.("s3-cadence") ?? "", /^[0-9a-f]{16}$/);
  assert.deepEqual(cadence.sources?.binaryDigestsOf?.(), [
    { name: "openshell", sha256: createHash("sha256").update("fake openshell\n").digest("hex") },
    { name: "podman", sha256: createHash("sha256").update("fake podman\n").digest("hex") },
  ]);
});

void test("Phase 93: without a daemon keypair no cadence is enabled; with one but no binaries the source is absent", async (t) => {
  const noKeyDir = tempDir(t);
  const noKeyCalls: DaemonStartOptions[] = [];
  const noKey = harness(writeConfig(noKeyDir, validConfig(noKeyDir)), {
    start: (options) => {
      noKeyCalls.push(options);
      return Promise.resolve(startedWith(Promise.resolve()));
    },
  });
  assert.equal(await runDaemon(noKey.deps), 0);
  assert.equal(noKeyCalls[0]?.anchorCadence, undefined);

  const emptyDir = tempDir(t);
  const emptyRaw = validConfig(emptyDir);
  loadOrGenerateAnchorKey(String(emptyRaw["stateDir"]));
  const binDir = join(emptyDir, "bin");
  mkdirSync(binDir);
  const emptyCalls: DaemonStartOptions[] = [];
  const empty = harness(
    { ...writeConfig(emptyDir, emptyRaw), PATH: binDir },
    {
      start: (options) => {
        emptyCalls.push(options);
        return Promise.resolve(startedWith(Promise.resolve()));
      },
      runChecks: () => Promise.resolve([]),
    },
  );
  assert.equal(await runDaemon(empty.deps), 0);
  const cadence = emptyCalls[0]?.anchorCadence;
  assert.ok(cadence !== undefined, "the cadence runs; only the binary source is absent");
  assert.equal(cadence.intervalMs, ANCHOR_CADENCE_INTERVAL_MS);
  assert.equal(cadence.sources, undefined);
});

void test("Phase 93: a daemon keypair enables the anchor cadence with the startup doctor snapshot", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  loadOrGenerateAnchorKey(String(raw["stateDir"]));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "podman"), "fake podman\n");
  chmodSync(join(binDir, "podman"), 0o755);
  const seen: string[] = [];
  const calls: DaemonStartOptions[] = [];
  const rows: CheckResult[] = [
    { id: "policy-file", status: "pass", detail: "policy is valid", fix: null },
    { id: "podman", status: "warn", detail: "podman socket is not answering", fix: "Run systemctl --user start podman.socket." },
  ];
  const h = harness(
    { ...writeConfig(dir, raw), PATH: binDir },
    {
      runChecks: (options) => {
        seen.push(options.stateDir, options.policyPath ?? "");
        return Promise.resolve(rows);
      },
      start: (options) => {
        calls.push(options);
        return Promise.resolve(startedWith(Promise.resolve()));
      },
    },
  );
  assert.equal(await runDaemon(h.deps), 0);
  assert.deepEqual(seen, [String(raw["stateDir"]), defaultPolicyPath(String(raw["stateDir"]))]);
  const cadence = calls[0]?.anchorCadence;
  assert.ok(cadence !== undefined, "loadDaemonAnchorKey succeeded, so the cadence is enabled");
  assert.deepEqual(cadence.sources?.doctorChecksOf?.(), [
    { id: "policy-file", status: "pass", detail: "policy is valid" },
    { id: "podman", status: "warn", detail: "podman socket is not answering" },
  ]);
  assert.deepEqual(cadence.sources.binaryDigestsOf?.(), [
    { name: "podman", sha256: createHash("sha256").update("fake podman\n").digest("hex") },
  ]);
});

void test("Phase 93: a failing doctor snapshot is skipped, never fails the daemon, and leaks no raw text", async (t) => {
  const dir = tempDir(t);
  const raw = validConfig(dir);
  loadOrGenerateAnchorKey(String(raw["stateDir"]));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "podman"), "fake podman\n");
  chmodSync(join(binDir, "podman"), 0o755);
  const calls: DaemonStartOptions[] = [];
  const h = harness(
    { ...writeConfig(dir, raw), PATH: binDir },
    {
      runChecks: () => Promise.reject(new Error("boom raw runtime text")),
      start: (options) => {
        calls.push(options);
        return Promise.resolve(startedWith(Promise.resolve()));
      },
    },
  );
  assert.equal(await runDaemon(h.deps), 0);
  const cadence = calls[0]?.anchorCadence;
  assert.ok(cadence !== undefined, "the cadence still runs; only the doctor source is absent");
  assert.equal(cadence.sources?.doctorChecksOf, undefined);
  assert.deepEqual(cadence.sources?.binaryDigestsOf?.(), [
    { name: "podman", sha256: createHash("sha256").update("fake podman\n").digest("hex") },
  ]);
  const lines = h.lines.map(entryOf);
  assert.ok(lines.some((value) => value["event"] === "daemon.anchor-doctor-unavailable"));
  assert.doesNotMatch(h.lines.join("\n"), /boom|raw runtime/);
});
