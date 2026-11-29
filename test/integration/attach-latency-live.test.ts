// Cold/warm attach-latency harness (Phase 61, Stage 61).
//
// Cold means the daemon is down, the session has no sandbox and the account
// holds zero containers of the session's name; warm means the session is
// active. Both legs time the same operation (`realm up` to active) with
// n = 20 each, reporting median + p95, never a blended number. Live
// wall-clock numbers stay as recorded evidence: the file asserts only counts
// and preconditions, never a wall-clock threshold. The hermetic timing logic
// is unit-tested in test/doctor/latency-slo-check.test.ts and enforced in CI
// by scripts/check/attach-timing-gate.mjs.
//
// Gate. The file skips, naming the first missing prerequisite, unless
// REALM_LIVE_PRODUCTION=1 and the production prerequisites hold
// (productionSkipReason): the opt-in, Podman 5.x, the digest-pinned image,
// the driver config and socket, a rootless Podman socket, the openshell CLI
// and the built CLI. The test never sets any of them.
//
// Removal scope. One parent project directory under the pinned workspace root
// holds one subdirectory per cold iteration; each iteration downs its session
// and removes its subdirectory, and the parent is removed at the end. Shared
// state created in the driver's state root is removed and the operator policy
// restored, except the intentional latency/baseline.json artifact, which the
// attach-latency-slo doctor row reads. The daemon is SIGKILLed once per cold
// iteration (at most one daemon owned by the current uid, as in the crash
// scenario); the next `realm up` restarts it, adopting survivors. No other
// session is downed: a pre-existing live session keeps its container, and the
// run re-ups nothing it did not create.
//
// Diagnostics carry milliseconds, counts, states and catalogue codes: no
// path, no token, no header value.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LATENCY_BUDGET_MS,
  summarizeLatencies,
  type LatencyBaseline,
} from "../../src/doctor/latency-slo-check.js";
import {
  createScenarioEnvironment,
  describeResult,
  findDaemonPids,
  isDirectory,
  isSocket,
  listSandboxContainers,
  listSandboxesNamed,
  onPath,
  pollUntil,
  probePodman,
  productionSkipReason,
  readLiveInputs,
  realmCli,
  realmCliWithWorkspace,
  removeSharedStateCreatedBy,
  restoreSharedPolicy,
  sandboxNameFor,
  stateOfStatus,
  type LiveInputs,
  type ScenarioEnvironment,
} from "../support/production-live.js";
import { testTimeout } from "../support/timing.js";

const CLI_PATH = fileURLToPath(new URL("../../src/cli/main.js", import.meta.url));
const DAEMON_ENTRY = fileURLToPath(new URL("../../src/daemon/main.js", import.meta.url));

const gate = productionSkipReason({
  env: process.env,
  podman: await probePodman(),
  isSocket,
  onPath: (name) => onPath(name, process.env["PATH"]),
  exists: existsSync,
  isDirectory,
  cliPath: CLI_PATH,
});
const live: LiveInputs | undefined = gate === false ? readLiveInputs(process.env, CLI_PATH) : undefined;

const COLD_RUNS = 20;
const WARM_RUNS = 20;
const UP_TIMEOUT_MS = 300_000;
const STATUS_TIMEOUT_MS = 60_000;
const DOWN_TIMEOUT_MS = 180_000;
const DAEMON_GONE_TIMEOUT_MS = 60_000;
const DAEMON_GONE_INTERVAL_MS = 1_000;
const RESIDUE_TIMEOUT_MS = 120_000;
const RESIDUE_INTERVAL_MS = 2_000;

function realmVersionOf(): string {
  const manifestPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string") {
    return parsed.version;
  }
  throw new Error("the repository package.json carries no string version");
}

async function daemonPids(inputs: LiveInputs): Promise<readonly number[]> {
  const listing = await findDaemonPids(inputs, DAEMON_ENTRY);
  if (!listing.ok) {
    assert.fail(`the daemon pid listing must succeed: ${listing.detail}`);
  }
  return listing.pids;
}

// SIGKILLs every daemon of the current uid and waits until none runs. At most
// one daemon is expected; zero is already cold, more than one fails the run
// instead of killing an unknown set.
async function killDaemonForCold(inputs: LiveInputs): Promise<void> {
  const pids = await daemonPids(inputs);
  assert.ok(pids.length <= 1, `cold needs one daemon at most, found ${String(pids.length)}`);
  for (const pid of pids) {
    process.kill(pid, "SIGKILL");
  }
  const gone = await pollUntil(
    async () => {
      const remaining = await daemonPids(inputs);
      return remaining.length === 0 ? { done: true } : { done: false, detail: `${String(remaining.length)} daemon(s) still running` };
    },
    { timeoutMs: DAEMON_GONE_TIMEOUT_MS, intervalMs: DAEMON_GONE_INTERVAL_MS },
  );
  assert.ok(gone.ok, `the daemon must be gone for a cold run: ${gone.detail}`);
}

async function scopedContainers(inputs: LiveInputs, sandbox: string): Promise<number> {
  const containers = await listSandboxContainers(inputs, sandbox);
  if (!containers.ok) {
    assert.fail(`the container listing must succeed: ${containers.detail}`);
  }
  return containers.items.length;
}

async function scopedSandboxes(inputs: LiveInputs, sandbox: string): Promise<number> {
  const sandboxes = await listSandboxesNamed(inputs, sandbox);
  if (!sandboxes.ok) {
    assert.fail(`the sandbox listing must succeed: ${sandboxes.detail}`);
  }
  return sandboxes.items.length;
}

// Times `realm up` for project until status reports active. Returns the
// elapsed milliseconds from the up invocation to the observed active status.
async function upToActiveMs(inputs: LiveInputs, scenario: ScenarioEnvironment, project: string): Promise<number> {
  const startedAt = Date.now();
  const started = await realmCli(inputs, scenario, ["up", "--workspace", project], UP_TIMEOUT_MS);
  assert.equal(started.exitCode, 0, `realm up exits 0: ${describeResult(started)}`);
  const seen = await pollUntil(
    async () => {
      const status = await realmCliWithWorkspace(inputs, scenario, ["status"], project, STATUS_TIMEOUT_MS);
      if (status.exitCode !== 0) {
        return { done: false, detail: `realm status exits non-zero: ${describeResult(status)}` };
      }
      return stateOfStatus(status.stdout) === "active"
        ? { done: true }
        : { done: false, detail: `state is not active: ${describeResult(status)}` };
    },
    { timeoutMs: UP_TIMEOUT_MS, intervalMs: 2_000 },
  );
  assert.ok(seen.ok, `realm status must report active: ${seen.detail}`);
  return Date.now() - startedAt;
}

async function downProject(inputs: LiveInputs, scenario: ScenarioEnvironment, project: string, sandbox: string): Promise<void> {
  const stopped = await realmCliWithWorkspace(inputs, scenario, ["down"], project, DOWN_TIMEOUT_MS);
  assert.equal(stopped.exitCode, 0, `realm down exits 0: ${describeResult(stopped)}`);
  const clean = await pollUntil(
    async () => {
      const containers = await scopedContainers(inputs, sandbox);
      const sandboxes = await scopedSandboxes(inputs, sandbox);
      return containers === 0 && sandboxes === 0
        ? { done: true }
        : { done: false, detail: `${String(containers)} container(s), ${String(sandboxes)} sandbox(es) remain` };
    },
    { timeoutMs: RESIDUE_TIMEOUT_MS, intervalMs: RESIDUE_INTERVAL_MS },
  );
  assert.ok(clean.ok, `no residue for the iteration sandbox: ${clean.detail}`);
  rmSync(project, { recursive: true, force: true });
}

void test(
  "attach latency: n=20 cold and n=20 warm ups to active, median and p95 per leg",
  { skip: gate, ...testTimeout(3_600_000) },
  async (t: TestContext) => {
    if (live === undefined) {
      throw new Error("the latency harness ran although its gate is closed");
    }
    const inputs = live;
    const scenario = createScenarioEnvironment(inputs, { image: inputs.image });
    const parent = join(inputs.workspaceRoot, `live-lat61-${randomBytes(4).toString("hex")}`);
    mkdirSync(parent, { recursive: true });
    const recorded: { current: { readonly baseline: LatencyBaseline; readonly receipt: Record<string, unknown> } | undefined } = { current: undefined };
    t.after(() => {
      rmSync(parent, { recursive: true, force: true });
      restoreSharedPolicy(scenario);
      removeSharedStateCreatedBy(scenario);
      // The baseline is the intentional persistent artifact the
      // attach-latency-slo doctor row reads, so it is written after the
      // cleanup that removes every other created state entry.
      if (recorded.current !== undefined && inputs.driverStateDir !== undefined) {
        const latencyDir = join(inputs.driverStateDir, "latency");
        mkdirSync(latencyDir, { recursive: true });
        writeFileSync(join(latencyDir, "baseline.json"), `${JSON.stringify(recorded.current.baseline, null, 2)}\n`);
      }
    });

    const coldMs: number[] = [];
    for (let run = 0; run < COLD_RUNS; run += 1) {
      const project = join(parent, `cold-${String(run).padStart(2, "0")}`);
      mkdirSync(project, { recursive: true });
      const sandbox = sandboxNameFor(project);
      await killDaemonForCold(inputs);
      assert.equal(await scopedContainers(inputs, sandbox), 0, `cold run ${String(run)} starts with zero containers`);
      assert.equal(await scopedSandboxes(inputs, sandbox), 0, `cold run ${String(run)} starts with no sandbox`);
      coldMs.push(await upToActiveMs(inputs, scenario, project));
      await downProject(inputs, scenario, project, sandbox);
    }

    const warmProject = join(parent, "warm");
    mkdirSync(warmProject, { recursive: true });
    const warmSandbox = sandboxNameFor(warmProject);
    await upToActiveMs(inputs, scenario, warmProject);
    const warmMs: number[] = [];
    for (let run = 0; run < WARM_RUNS; run += 1) {
      const startedAt = Date.now();
      const redo = await realmCli(inputs, scenario, ["up", "--workspace", warmProject], UP_TIMEOUT_MS);
      assert.equal(redo.exitCode, 0, `warm run ${String(run)}: realm up exits 0: ${describeResult(redo)}`);
      warmMs.push(Date.now() - startedAt);
    }
    const closing = await realmCliWithWorkspace(inputs, scenario, ["status"], warmProject, STATUS_TIMEOUT_MS);
    assert.equal(stateOfStatus(closing.stdout), "active", `the warm session stays active: ${describeResult(closing)}`);
    await downProject(inputs, scenario, warmProject, warmSandbox);

    assert.equal(coldMs.length, COLD_RUNS);
    assert.equal(warmMs.length, WARM_RUNS);
    const cold = summarizeLatencies(coldMs);
    const warm = summarizeLatencies(warmMs);
    t.diagnostic(`cold n=${String(cold.count)} p50=${String(cold.p50Ms)}ms p95=${String(cold.p95Ms)}ms`);
    t.diagnostic(`warm n=${String(warm.count)} p50=${String(warm.p50Ms)}ms p95=${String(warm.p95Ms)}ms`);
    const podmanProbe = await probePodman();
    const baseline: LatencyBaseline = {
      version: 1,
      recordedAt: new Date().toISOString(),
      realmVersion: realmVersionOf(),
      cold,
      warm,
      budgetMs: { ...DEFAULT_LATENCY_BUDGET_MS },
    };
    const receipt: Record<string, unknown> = {
      ...baseline,
      gate: "REALM_LIVE_PRODUCTION",
      image: inputs.image,
      podman: podmanProbe.kind === "output" ? podmanProbe.stdout.trim() : "unavailable",
      coldSamplesMs: coldMs,
      warmSamplesMs: warmMs,
      note: "informative evidence only; no wall-clock threshold is asserted",
    };
    recorded.current = { baseline, receipt };
    const evidenceDir = join(homedir(), "realm-evidence", "stage61");
    mkdirSync(evidenceDir, { recursive: true });
    const stamp = baseline.recordedAt.replaceAll(":", "").replaceAll("-", "").replace(".", "-");
    writeFileSync(join(evidenceDir, `${stamp}-attach-latency.json`), `${JSON.stringify(receipt, null, 2)}\n`);
  },
);
