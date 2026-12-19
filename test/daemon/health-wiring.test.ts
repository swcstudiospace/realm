// The daemon-side wiring of the health monitor (Realm 20 E11, E12): the heal seam runs through the session's own dispatcher, the
// drift sentinel reads the policy file as it is now against the policy the daemon loaded, the baseline degrades safely, and nothing
// the sentinel touches can change a container.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "../../src/contract/validate.js";
import { loadPolicyFile } from "../../src/core/policy.js";
import { startDaemonHealth } from "../../src/daemon/health-wiring.js";
import { SessionRegistry, type SessionEntry } from "../../src/daemon/sessions.js";
import type { HealReport } from "../../src/doctor/heal.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import { readDriftReport } from "../../src/health/drift-store.js";
import { createLogger } from "../../src/observe/logger.js";
import { createMetrics } from "../../src/observe/metrics.js";
import type { LibpodInspect } from "../../src/runtime/libpod-client.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { TOOLCHAINS, TOOLCHAINS_LABEL } from "../support/health-fixtures.js";

const SESSION = "pa1b2c3d4e5f6";
const IMAGE_DIGEST = `sha256:${"0".repeat(64)}`;
const IMAGE = `registry.example.com/realm/workload@${IMAGE_DIGEST}`;
const HEAL_POLICY = { health: { windowMs: 60_000, heal: { enabled: true, sustainedEvaluations: 2, maxAttemptsPerWindow: 2, cooldownMs: 5_000 } } };

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HEALED: HealReport = { attempts: 1, actions: [], remaining: [], healthy: true, preDiagnosis: [], notices: [] };

interface Wiring {
  readonly monitor: NonNullable<ReturnType<typeof startDaemonHealth>>;
  readonly stateDir: string;
  readonly policyPath: string;
  readonly state: { value: "active" | "unbound" };
  readonly dispatched: { raw: unknown; context: unknown }[];
  readonly outcome: { current: ToolOutcome };
  readonly libpodCalls: string[];
  readonly logs: Record<string, unknown>[];
  readonly clock: { nowMs: number };
  readonly metrics: ReturnType<typeof createMetrics>;
  readonly emitted: { name: string; payload: Readonly<Record<string, unknown>> }[];
  readonly inputs: Omit<Parameters<typeof startDaemonHealth>[0], "options">;
  writePolicy(policy: unknown): void;
  auditLines(): Record<string, unknown>[];
}

function wiring(t: TestContext, options: { readonly policy?: unknown; readonly loadToolchains?: () => Readonly<Record<string, string>> } = {}): Wiring {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-health-wiring-")));
  scratch.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const policyPath = join(base, "policy.json");
  const writePolicy = (policy: unknown): void => {
    writeFileSync(policyPath, JSON.stringify(policy));
  };
  writePolicy(options.policy ?? HEAL_POLICY);
  const state: Wiring["state"] = { value: "active" };
  const dispatched: Wiring["dispatched"] = [];
  const outcome: Wiring["outcome"] = { current: { outcome: "done", tool: "heal", value: HEALED } };
  const libpodCalls: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const clock = { nowMs: 1_000_000 };
  const emitted: Wiring["emitted"] = [];
  const entry = {
    sessionId: SESSION,
    pinned: { realPath: "/srv/work" },
    handle: {
      controller: { snapshot: () => ({ state: state.value }) },
      dispatcher: {
        call: (raw: unknown, context?: unknown): Promise<ToolOutcome> => {
          dispatched.push({ raw, context });
          return Promise.resolve(outcome.current);
        },
      },
    },
  } as unknown as SessionEntry;
  const registry = new SessionRegistry();
  registry.set(SESSION, entry);
  const inspect: LibpodInspect = {
    Id: "c1",
    ImageDigest: IMAGE_DIGEST,
    Config: { Labels: { "io.realm.toolchains": TOOLCHAINS_LABEL } },
    HostConfig: { Privileged: false },
  };
  const metrics = createMetrics({ now: () => new Date(clock.nowMs), monotonicMs: () => 0 });
  const inputs = {
    policy: loadPolicyFile(policyPath),
    config: { image: IMAGE },
    stateDir,
    metrics,
    logger: createLogger({
      sink: {
        write: (line: string) => {
          logs.push(JSON.parse(line) as Record<string, unknown>);
          return true;
        },
      },
      level: "debug",
      now: () => new Date(clock.nowMs),
    }),
    clock: () => new Date(clock.nowMs),
    registry,
    store: {
      load: (): SessionRecord => ({
        realmId: "realm-test",
        sessionId: SESSION,
        workspaceRoot: "/srv/work",
        state: "active",
        controlSocketPath: "/tmp/realm-test.sock",
        containerId: "c1",
      }),
    },
    libpod: {
      info: () => {
        libpodCalls.push("info");
        return Promise.resolve({ rootless: true, version: "5.7.1" });
      },
      inspectContainer: (id: string) => {
        libpodCalls.push(`inspectContainer:${id}`);
        return Promise.resolve(inspect);
      },
    },
    isStopping: () => false,
    events: {
      emit: (event: Parameters<EventEmitter["emit"]>[0]) => {
        emitted.push({ name: event.name, payload: event.payload });
      },
    },
  };
  const monitor = startDaemonHealth({
    ...inputs,
    options: {
      health: {
        intervalMs: 3_600_000,
        driftIntervalMs: 3_600_000,
        monotonicMs: () => clock.nowMs,
        loadToolchains: options.loadToolchains ?? ((): Readonly<Record<string, string>> => TOOLCHAINS),
      },
      policyPath,
      secretRoot: join(base, "secrets"),
      sandboxStateRoot: join(base, "sandboxes"),
      readOciConfig: () => "",
      readProcStatus: () => "",
    },
  });
  assert.ok(monitor, "the monitor starts when the option is given");
  t.after(() => {
    monitor.stop();
  });
  const auditLines = (): Record<string, unknown>[] => {
    const file = join(stateDir, "audit", `${SESSION}.jsonl`);
    if (!existsSync(file)) {
      return [];
    }
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { monitor, stateDir, policyPath, state, dispatched, outcome, libpodCalls, logs, clock, metrics, emitted, writePolicy, auditLines, inputs };
}

async function sustainedBurn(w: Wiring): Promise<void> {
  const scoped = w.monitor.metricsOf(SESSION);
  for (let count = 0; count < 10; count += 1) {
    scoped.recordTool("exec", "failed", 1);
  }
  for (let tick = 0; tick < 2; tick += 1) {
    w.clock.nowMs += 1_000;
    await w.monitor.evaluate();
  }
}

void test("a daemon started without the health option has no monitor and arms nothing", (t) => {
  const w = wiring(t);
  assert.equal(startDaemonHealth({ ...w.inputs, options: { policyPath: w.policyPath } }), undefined);
});

void test("a sustained burn heals through the session's own dispatcher with the heal tool, and the attempt is audited as a pair in the session's chain", async (t) => {
  const w = wiring(t);
  await sustainedBurn(w);
  assert.equal(w.dispatched.length, 1);
  assert.deepEqual(w.dispatched[0]?.raw, { heal: {} }, "the existing heal tool, no dry run, no new repair");
  const context = w.dispatched[0].context as { readonly correlationId?: string } | undefined;
  assert.match(context?.correlationId ?? "", /^[A-Za-z0-9_-]{1,64}$/);
  const lines = w.auditLines().filter((line) => line["tool"] === "health.heal");
  assert.deepEqual(lines.map((line) => [line["phase"], line["outcome"]]), [
    ["admission", "ok"],
    ["result", "ok"],
  ]);
  assert.equal(w.logs.find((line) => line["event"] === "health.heal_end")?.["healthy"], true);
});

void test("the heal report the dispatcher returns becomes the attempt's receipt: rounds, applied repairs and what remained", async (t) => {
  const w = wiring(t);
  w.outcome.current = {
    outcome: "done",
    tool: "heal",
    value: {
      ...HEALED,
      attempts: 2,
      healthy: false,
      remaining: ["agentos"],
      actions: [
        { check: "state-dir", action: "safe-0700-fixes", outcome: "applied" },
        { check: "agentos", action: "ensure-daemon", outcome: "unsupported" },
      ],
    },
  };
  await sustainedBurn(w);
  const healed = w.emitted.find((event) => event.name === "realm.health.heal");
  assert.equal(healed?.payload["rounds"], 2);
  assert.equal(healed?.payload["applied"], 1, "only the applied action counts");
  assert.deepEqual(healed?.payload["remaining"], ["agentos"]);
  assert.equal(healed?.payload["healthy"], false);
});

void test("a refused heal is audited with its catalogue code, and a heal that leaves the realm unhealthy is still a heal that ran", async (t) => {
  const refused = wiring(t);
  refused.outcome.current = { outcome: "refused", tool: "heal", code: "POLICY_DENIED", retryable: false };
  await sustainedBurn(refused);
  assert.deepEqual(
    refused.auditLines().filter((line) => line["tool"] === "health.heal").map((line) => line["outcome"]),
    ["ok", "POLICY_DENIED"],
  );
  const unhealthy = wiring(t);
  unhealthy.outcome.current = { outcome: "done", tool: "heal", value: { ...HEALED, healthy: false, remaining: ["podman"] } };
  await sustainedBurn(unhealthy);
  assert.equal(unhealthy.logs.find((line) => line["event"] === "health.heal_end")?.["healthy"], false);
  assert.equal(unhealthy.auditLines().filter((line) => line["tool"] === "health.heal").at(-1)?.["outcome"], "ok");
});

void test("a session that is no longer bound gets no heal, even through a sustained burn", async (t) => {
  const w = wiring(t);
  w.state.value = "unbound";
  await sustainedBurn(w);
  await sustainedBurn(w);
  assert.deepEqual(w.dispatched, []);
  assert.deepEqual(w.auditLines(), []);
});

void test("the policy digest is recorded at load: editing the policy file drifts the policy dimension, and restoring it clears it", async (t) => {
  const w = wiring(t);
  await w.monitor.observeDrift();
  // The minimal inspect carries none of the host evidence, so the hardening verifier names failures; the other three dimensions match.
  assert.deepEqual(w.monitor.summaryOf(SESSION).drift?.dimensions, ["hardening"]);
  w.writePolicy({ ...HEAL_POLICY, shellEnabled: true });
  await w.monitor.observeDrift();
  assert.deepEqual(w.monitor.summaryOf(SESSION).drift?.dimensions, ["policy", "hardening"]);
  const persisted = readDriftReport(w.stateDir, SESSION);
  assert.equal(persisted.status, "present");
  assert.deepEqual(persisted.report.dimensions.filter((entry) => entry.status === "drifted").map((entry) => entry.id), ["policy", "hardening"]);
  w.writePolicy(HEAL_POLICY);
  await w.monitor.observeDrift();
  assert.deepEqual(w.monitor.summaryOf(SESSION).drift?.dimensions, ["hardening"]);
  const tools = w.auditLines().map((line) => line["tool"]);
  assert.deepEqual(tools.filter((tool) => typeof tool === "string" && tool.endsWith(".policy")), ["drift.detected.policy", "drift.cleared.policy"]);
});

void test("an unreadable policy file is drift, not a pass", async (t) => {
  const w = wiring(t);
  writeFileSync(w.policyPath, "not json");
  await w.monitor.observeDrift();
  assert.ok(w.monitor.summaryOf(SESSION).drift?.dimensions.includes("policy"));
  assert.equal(w.logs.find((line) => line["event"] === "drift.policy_unreadable")?.["code"], "SCHEMA_INVALID");
});

void test("a toolchain baseline that cannot be read is logged once and drifts the toolchains dimension as unavailable", async (t) => {
  const w = wiring(t, {
    loadToolchains: () => {
      throw new Error("ENOENT: no such file");
    },
  });
  assert.equal(w.logs.filter((line) => line["event"] === "drift.baseline_unavailable").length, 1);
  await w.monitor.observeDrift();
  const reading = readDriftReport(w.stateDir, SESSION);
  const toolchains = reading.status === "present" ? reading.report.dimensions[1] : undefined;
  assert.equal(toolchains?.id, "toolchains");
  assert.equal(toolchains.status, "drifted");
  assert.equal(toolchains.expected, "unavailable");
});

void test("the sentinel only reads: across many observations the engine is asked for its info and the container's inspect, and nothing else", async (t) => {
  const w = wiring(t);
  for (let count = 0; count < 4; count += 1) {
    w.writePolicy(count % 2 === 0 ? HEAL_POLICY : { ...HEAL_POLICY, shellEnabled: true });
    await w.monitor.observeDrift();
  }
  assert.deepEqual([...new Set(w.libpodCalls)].sort(), ["info", "inspectContainer:c1"]);
  assert.deepEqual(w.dispatched, [], "no tool call of any kind is made for drift");
});
