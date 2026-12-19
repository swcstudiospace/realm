// The health monitor inside a running daemon (Realm 20 E11, E12): the verdict and the drift summary are additive members of the status
// reply, the metrics carry a row per session, the sentinel's report is persisted and audited, and a daemon started without the
// option has none of it. The monitor's two timers are replaced by recording fakes that the test fires by hand, so no test sleeps.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import { readDriftReport } from "../../src/health/drift-store.js";
import { isMetricsSnapshot } from "../../src/observe/metrics.js";
import { FakeExecutionService } from "../support/fake-execution.js";

const IMAGE_DIGEST = `sha256:${"0".repeat(64)}`;
const IMAGE = `registry.example.com/realm/workload@${IMAGE_DIGEST}`;
const CLOCK_ISO = "2026-10-21T09:30:00.000Z";
const EVALUATE_MS = 111_111;
const DRIFT_MS = 222_222;

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Armed {
  readonly callback: () => void;
  readonly ms: number;
  readonly handle: NodeJS.Timeout;
}

function fakeIntervals(t: TestContext): Armed[] {
  const armed: Armed[] = [];
  t.mock.method(globalThis, "setInterval", (callback: () => void, ms: number): NodeJS.Timeout => {
    const handle = setTimeout(() => undefined, 2 ** 31 - 1);
    armed.push({ callback, ms, handle });
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (): void => undefined);
  t.after(() => {
    for (const entry of armed) {
      clearTimeout(entry.handle);
    }
  });
  return armed;
}

interface Running {
  readonly daemon: StartedDaemon;
  readonly workspace: string;
  readonly stateDir: string;
  readonly sessionId: string;
}

async function startActive(t: TestContext, extra: Partial<StartDaemonOptions>): Promise<Running> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-health-monitor-")));
  scratch.push(base);
  const workspace = join(base, "ws");
  mkdirSync(workspace, { recursive: true });
  const policyPath = join(base, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ workspaceRoots: [workspace] }));
  const stateDir = join(base, "state");
  const daemon = await startDaemon({
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: workspace },
    policyPath,
    exec: new FakeExecutionService(),
    clock: () => new Date(CLOCK_ISO),
    // The fake sandbox answers the drift sentinel's toolchain probe with the version the baseline declares.
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "typescript=5.9.3\n", stderr: "", truncated: false }),
    libpod: {
      info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
      listContainersByLabel: () => Promise.resolve([]),
      inspectContainer: (id: string) =>
        Promise.resolve({
          Id: id,
          ImageDigest: IMAGE_DIGEST,
          Config: { Labels: { "io.realm.toolchains": "typescript=5.9.3" } },
          HostConfig: { Privileged: false },
        }),
      stopContainer: () => Promise.resolve(),
      removeContainer: () => Promise.resolve(),
    },
    probe: () => Promise.resolve({ ok: true, version: "5.0.0" }),
    secretRoot: join(base, "secrets"),
    sandboxStateRoot: join(base, "sandboxes"),
    ...extra,
  });
  t.after(async () => {
    try {
      await daemon.stop();
    } catch {
      // The test already took the daemon down.
    }
  });
  const reply = await sendRequest(daemon.socketPath, { id: "up", method: "up", params: { workspaceRoot: workspace } });
  assert.equal(reply.error, undefined);
  return { daemon, workspace, stateDir, sessionId: selectionOf(workspace).sessionId };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function statusOf(running: Running): Promise<Record<string, unknown>> {
  const reply: ControlReply = await sendRequest(running.daemon.socketPath, { id: "status", method: "status", params: { selection: selectionOf(running.workspace) } });
  assert.equal(reply.error, undefined);
  const result: unknown = reply.result;
  assert.ok(typeof result === "object" && result !== null);
  return result as Record<string, unknown>;
}

void test("a daemon started without the health option has no timers, and its status carries neither member", async (t) => {
  const armed = fakeIntervals(t);
  const running = await startActive(t, {});
  assert.equal(armed.filter((entry) => entry.ms === EVALUATE_MS || entry.ms === DRIFT_MS).length, 0);
  const status = await statusOf(running);
  assert.equal("health" in status, false);
  assert.equal("drift" in status, false);
});

void test("with the option the monitor arms two timers that do not hold the process open, and status gains the verdict once the first evaluation has judged the session, and the drift summary as soon as the session is observed", async (t) => {
  const armed = fakeIntervals(t);
  const running = await startActive(t, { health: { intervalMs: EVALUATE_MS, driftIntervalMs: DRIFT_MS, loadToolchains: () => ({ typescript: "5.9.3" }) } });
  const evaluate = armed.find((entry) => entry.ms === EVALUATE_MS);
  const observe = armed.find((entry) => entry.ms === DRIFT_MS);
  assert.ok(evaluate && observe, "both timers are armed at the configured cadences");
  assert.equal(evaluate.handle.hasRef(), false);
  assert.equal(observe.handle.hasRef(), false);

  await settle();
  const before = await statusOf(running);
  assert.equal("health" in before, false, "no verdict before the first evaluation");
  assert.equal("drift" in before, true, "the session that became active was observed at once, without waiting for the timer");

  evaluate.callback();
  observe.callback();
  await settle();
  const status = await statusOf(running);
  const health = status["health"] as Record<string, unknown>;
  assert.equal(health["verdict"], "healthy");
  assert.equal(health["burnRate"], 0);
  assert.equal(health["windowMs"], 3_600_000, "a policy with no health key judges by the defaults");
  // The image digest and the toolchain label match, the policy is the one that was loaded; only the host evidence the hardening
  // verifier needs is absent from this inspect, so it is the one dimension named.
  const drift = status["drift"] as Record<string, unknown>;
  assert.equal(drift["drifted"], true);
  assert.deepEqual(drift["dimensions"], ["hardening"]);
  assert.equal(drift["at"], CLOCK_ISO);
  assert.match(String(drift["digest"]), /^[0-9a-f]{64}$/);
  assert.equal(status["display"] !== undefined, true, "the existing status members are untouched");
});

void test("the metrics carry the session's verdict and drift rows, the report is persisted, and the drift is audited", async (t) => {
  const armed = fakeIntervals(t);
  const running = await startActive(t, { health: { intervalMs: EVALUATE_MS, driftIntervalMs: DRIFT_MS, loadToolchains: () => ({ typescript: "5.9.3" }) } });
  armed.find((entry) => entry.ms === EVALUATE_MS)?.callback();
  armed.find((entry) => entry.ms === DRIFT_MS)?.callback();
  await settle();
  const reply = await sendRequest(running.daemon.socketPath, { id: "metrics", method: "metrics", params: { selection: selectionOf(running.workspace) } });
  assert.equal(reply.error, undefined);
  assert.ok(isMetricsSnapshot(reply.result));
  const snapshot = reply.result as { readonly sessionHealth?: unknown; readonly sessionDrift?: unknown };
  assert.deepEqual(snapshot.sessionHealth, [{ sessionId: running.sessionId, verdict: "healthy", burnRate: 0, healAttempts: 0 }]);
  assert.deepEqual(snapshot.sessionDrift, [{ sessionId: running.sessionId, drifted: true, driftedDimensions: 1, detections: 1 }]);

  const reading = readDriftReport(running.stateDir, running.sessionId);
  assert.equal(reading.status, "present");
  assert.deepEqual(reading.report.dimensions.map((entry) => entry.status), ["ok", "ok", "ok", "drifted"]);

  const auditFile = join(running.stateDir, "audit", `${running.sessionId}.jsonl`);
  assert.ok(existsSync(auditFile));
  const tools = readFileSync(auditFile, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as Record<string, unknown>)["tool"]);
  assert.ok(tools.includes("drift.detected.hardening"), `audit tools: ${tools.join(",")}`);
});

void test("a status reply served while the monitor judges is counted in the session's own status latency, exactly as before", async (t) => {
  const armed = fakeIntervals(t);
  const running = await startActive(t, { health: { intervalMs: EVALUATE_MS, driftIntervalMs: DRIFT_MS, loadToolchains: () => ({ typescript: "5.9.3" }) } });
  await statusOf(running);
  await statusOf(running);
  armed.find((entry) => entry.ms === EVALUATE_MS)?.callback();
  await settle();
  const reply = await sendRequest(running.daemon.socketPath, { id: "metrics", method: "metrics", params: { selection: selectionOf(running.workspace) } });
  const snapshot = reply.result as { readonly statusLatency?: { readonly sessionId: string; readonly calls: number }[] };
  const row = snapshot.statusLatency?.find((entry) => entry.sessionId === running.sessionId);
  assert.ok(row && row.calls >= 2, "the registry still counts every status reply");
});
