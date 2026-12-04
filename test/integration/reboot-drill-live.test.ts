// Gated live reboot drill (Phase 63, drill automation).
//
// Per invocation (covered mode): realm up on the pre-existing p300b92003e77
// project, an MCP exec of `sleep` through `realm mcp` (startMcpSession,
// initializeMcp, waitUntilServed, callTool), a pre-kill workload check,
// SIGKILL of the session's holder daemon mid-exec, reboot sim (stop then
// start of the realm-root-* system units as root; the start runs in a
// finally, so the restart is guaranteed), re-up expecting the same session
// id, and a proving MCP exec of `echo`. The drill never runs `realm down`
// on the covered project and never removes it: the session stays active at
// the end, and the residue check asserts it is still there.
//
// The p300b92003e77 session reports active (record state "active", sandbox
// realm-p300b92003e77 present at the gateway, `realm status` active), so the
// drill covers it. Its runner record holds a dead pid from an earlier
// AGENTOS_CRASH_LOOP; the holder daemon is resolved per invocation by
// baseline diff plus a REALM_DRIVER_SOCKET match, so a concurrent daemon
// from another stack is never signalled.
//
// Workload guardrail (orchestrator, 2026-11-29): immediately pre-kill, the
// drill scans the request-log lines appended since the invocation began and
// requires zero tool.result lines for the exec and write tools. A
// tool.result is logged only when a tool call completes, and the drill's own
// sleep is still in flight, so any exec/write completion in the span is
// foreign live workload. A foreign line aborts the covered run before any
// signal (the holder is never touched) and the invocation runs synthetic
// instead: a scratch project below the workspace root that is brought down
// and removed, recorded as a deviation in its receipt. The synthetic
// cleanup is residue-proof: after down it deletes any gateway-level
// remainder by name with bounded retries (down leaves provisioning
// records), and only then asserts zero residue.
//
// Gate. The whole file skips, naming the first missing prerequisite, unless
// the production gate opens (REALM_LIVE_PRODUCTION=1, Podman 5.x, the image,
// the driver config, the driver socket, the rootless socket, the openshell
// CLI, the built CLI) and, in addition, REALM_LIVE_DRILL=1 (an operator
// opt-in the test never sets), REALM_DRILL_EVIDENCE_DIR names an existing
// absolute directory, the uid is 0 (only root cycles system units), and
// REALM_LIVE_RUN_AS_USER=realm. The drill runs as root, but every live leg
// (realm CLI, `realm mcp`, openshell and podman clients) spawns through
// `runuser -u realm --` with the operator's realm HOME and XDG_RUNTIME_DIR,
// so realm-owned state is never touched as root: root against realm state
// refuses SCHEMA_INVALID (the drill's own scenario roots are handed to the
// realm account with chown before the first realm command).
//
// Preconditions the test cannot check and the operator must provide: the
// same as production-driver.test.ts (gateway and compute driver running
// under the realm account, openshell gateway registration carried from the
// realm HOME), no other live sandbox on the shared stack, the drill's
// REALM_DRIVER_SOCKET naming the live compute driver, and one drill at a
// time. The drill's holder resolution never signals a daemon bound to a
// different driver socket.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requestLogPath } from "../../src/daemon/ensure.js";
import { sandboxNameOfSession } from "../../src/session/paths.js";
import {
  callTool,
  createScenarioEnvironment,
  describeResult,
  describeValue,
  field,
  initializeMcp,
  isDirectory,
  isSocket,
  listRealmSandboxes,
  listSandboxContainers,
  listSandboxesNamed,
  onPath,
  openshellCli,
  parseDaemonPids,
  pollUntil,
  probePodman,
  readLiveInputs,
  realmCli,
  realmCliWithWorkspace,
  removeSharedStateCreatedBy,
  restoreSharedPolicy,
  runCommand,
  startMcpSession,
  stateOfStatus,
  toolErrorOf,
  waitUntilServed,
  type LiveInputs,
  type McpSession,
  type ScenarioEnvironment,
} from "../support/production-live.js";
import { testTimeout } from "../support/timing.js";
import {
  DRILL_EVIDENCE_DIR_VARIABLE,
  REALM_UNITS_START_ORDER,
  REALM_UNITS_STOP_ORDER,
  rebootDrillSkipReason,
  type DrillMode,
  type DrillReceipt,
  type DrillUnitCycle,
  type PriorSessionObservation,
} from "../support/reboot-drill-live.js";

// The compiled CLI and the compiled daemon entry beside the compiled tests.
const CLI_PATH = fileURLToPath(new URL("../../src/cli/main.js", import.meta.url));
const DAEMON_ENTRY = fileURLToPath(new URL("../../src/daemon/main.js", import.meta.url));

// The covered session: its record, its sandbox and its status must all agree
// it is active before the drill relies on it.
const COVERED_SESSION = "p300b92003e77";
const COVERED_SANDBOX = "realm-p300b92003e77";

const probe = await probePodman();
const gate = rebootDrillSkipReason({
  env: process.env,
  podman: probe,
  isSocket,
  onPath: (name) => onPath(name, process.env["PATH"]),
  exists: existsSync,
  isDirectory,
  cliPath: CLI_PATH,
  uid: process.getuid?.(),
});
const live: LiveInputs | undefined = gate === false ? readLiveInputs(process.env, CLI_PATH) : undefined;
const evidenceDir = process.env[DRILL_EVIDENCE_DIR_VARIABLE] ?? "";

function inputs(): LiveInputs {
  if (live === undefined) {
    throw new Error("the reboot drill ran although its gate is closed");
  }
  if (live.driverStateDir === undefined || live.driverSocketPath === undefined) {
    throw new Error("the drill needs the live state root and REALM_DRIVER_SOCKET to resolve the session holder");
  }
  return live;
}

// The receipt is built up through the invocation, then written once.
type MutableReceipt = { -readonly [K in keyof DrillReceipt]: DrillReceipt[K] };

// ---- Bounds -----------------------------------------------------------------------------------------------------------

const UP_TIMEOUT_MS = 240_000;
const STATUS_TIMEOUT_MS = 30_000;
const ACTIVE_TIMEOUT_MS = 120_000;
const DOWN_TIMEOUT_MS = 120_000;
const DAEMON_GONE_TIMEOUT_MS = 60_000;
const UNIT_TIMEOUT_MS = 120_000;
const RESIDUE_TIMEOUT_MS = 90_000;
const EXEC_SETTLE_WAIT_MS = 5_000;
const INVOCATION_TIMEOUT_MS = 600_000;
// The re-up after the reboot sim retries a bounded number of times: the
// first attempt may land while the restarted stack is still settling
// (observed 2026-11-29: the startup adoption answered OPENSHELL_START_FAILED
// seconds after the units reported active, and the retry answered
// AGENTOS_STOP_FAILED, while a later up on the settled stack recovered the
// same session id active). Attempts after the first wait out the delete
// path's own settle window (observed 2026-11-29: the restarted gateway
// refused sandbox deletes for ~12 s before the same delete succeeded, so
// three immediate retries all landed inside the window). Every attempt still
// expects the same session id back, and exhaustion fails with every
// attempt's outcome.
const REUP_ATTEMPTS = 4;
const REUP_POLL_TIMEOUT_MS = 60_000;
// The wait before re-up attempts after the first: the delete path has no
// event the drill can await, so fake timers cannot drive it. Executor form:
// the repo pins ES2023, which has no Promise.withResolvers.
const REUP_RETRY_WAIT_MS = 15_000;
// The reboot sim is over when the restarted stack answers again: the
// gateway lists sandboxes. Only reachability is judged here; the re-up
// below judges the session.
const STACK_READY_TIMEOUT_MS = 90_000;
// Recent exec/write completions before an invocation starts count as live
// workload and decline the covered run up front.
const WORKLOAD_WINDOW_MS = 15 * 60_000;
// Tool names whose completion is live workload. Reads, lists and status
// polls are observational and never count, and the drill performs no write
// before the kill, so any exec/write completion in the checked span is
// foreign. The drill's own sleep is still in flight at the check.
const WORKLOAD_TOOLS: readonly string[] = Object.freeze(["exec", "write"]);
// The sandbox is Ready when the gateway lists it and Podman holds a
// container for it. The kill must land on a running sandbox, not a
// provisioning record (observed 2026-11-29: a synthetic sandbox stalled in
// Provisioning while the drill ran on).
const SANDBOX_READY_TIMEOUT_MS = 90_000;
// Project down never removes gateway-level provisioning records, so the
// synthetic cleanup deletes any remainder by name, bounded, before the
// residue check judges (observed 2026-11-29: down left the stalled
// provisioning record behind and residue failed the run).
const GATEWAY_DELETE_TIMEOUT_MS = 30_000;
const GATEWAY_DELETE_ATTEMPTS = 3;
const GATEWAY_DELETE_RETRY_WAIT_MS = 5_000;

// ---- Small helpers ----------------------------------------------------------------------------------------------------

function systemctl(args: readonly string[], timeoutMs: number) {
  return runCommand("systemctl", [...args], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    timeoutMs,
    cwd: tmpdir(),
  });
}

// Hands a root-created path to the realm account before the first realm
// command touches it: the scenario root holds the config the realm-run CLI
// and daemon read, and the synthetic project sits below the realm workspace.
// The covered project itself is the operator's and is never chowned here.
async function handToRealm(path: string): Promise<void> {
  const result = await runCommand("chown", ["-R", "realm:realm", path], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    timeoutMs: 30_000,
    cwd: tmpdir(),
  });
  assert.equal(result.exitCode, 0, `chown realm:realm ${path}: ${describeResult(result)}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidGone(pid: number): Promise<boolean> {
  const outcome = await pollUntil(
    () =>
      Promise.resolve(isPidAlive(pid) ? { done: false, detail: `pid ${String(pid)} still alive` } : { done: true }),
    { timeoutMs: DAEMON_GONE_TIMEOUT_MS, intervalMs: 1_000 },
  );
  return outcome.ok;
}

// Every daemon bound to the drill's driver socket: the entry match chosen by
// argv, then the REALM_DRIVER_SOCKET of its own environment. A daemon from
// another stack never matches, so it is never signalled.
async function holderPids(liveInputs: LiveInputs): Promise<readonly number[]> {
  const ps = await runCommand("ps", ["-eo", "pid=,args="], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    timeoutMs: 30_000,
    cwd: tmpdir(),
  });
  assert.equal(ps.exitCode, 0, `ps failed: ${describeResult(ps)}`);
  const holders: number[] = [];
  for (const pid of parseDaemonPids(ps.stdout, DAEMON_ENTRY, process.execPath)) {
    let socket: string | undefined;
    try {
      const environ = readFileSync(`/proc/${String(pid)}/environ`, "utf8");
      socket = environ
        .split("\0")
        .find((entry) => entry.startsWith("REALM_DRIVER_SOCKET="))
        ?.slice("REALM_DRIVER_SOCKET=".length);
    } catch {
      continue;
    }
    if (socket === liveInputs.driverSocketPath) {
      holders.push(pid);
    }
  }
  return holders;
}

async function pollProjectActive(
  liveInputs: LiveInputs,
  scenario: ScenarioEnvironment,
  project: string,
  options?: { readonly expectedSessionId?: string; readonly timeoutMs?: number },
): Promise<{ readonly sessionId: string }> {
  let sessionId = "";
  const expected = options?.expectedSessionId;
  const outcome = await pollUntil(
    async () => {
      const status = await realmCliWithWorkspace(liveInputs, scenario, ["status"], project, STATUS_TIMEOUT_MS);
      if (status.exitCode !== 0) {
        return { done: false, detail: `realm status: ${describeResult(status)}` };
      }
      if (stateOfStatus(status.stdout) !== "active") {
        return { done: false, detail: `realm status: ${describeResult(status)}` };
      }
      const parsed: unknown = JSON.parse(status.stdout);
      const id = field(parsed, "sessionId");
      if (typeof id !== "string" || id === "") {
        return { done: false, detail: `realm status carries no sessionId: ${describeResult(status)}` };
      }
      if (expected !== undefined && id !== expected) {
        return { done: false, detail: `realm status serves ${id}, expected ${expected}` };
      }
      sessionId = id;
      return { done: true };
    },
    { timeoutMs: options?.timeoutMs ?? ACTIVE_TIMEOUT_MS, intervalMs: 2_000 },
  );
  assert.ok(outcome.ok, `realm status never reported active: ${outcome.detail}`);
  return { sessionId };
}

// Whether a parsed request-log line is a completed exec/write tool call.
function isWorkloadLine(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  return (
    record["event"] === "tool.result" &&
    typeof record["tool"] === "string" &&
    WORKLOAD_TOOLS.includes(record["tool"]) &&
    typeof record["ts"] === "string"
  );
}

function describeWorkloadLine(parsed: unknown): string {
  const record = parsed as Record<string, unknown>;
  return `${String(record["ts"])} ${String(record["tool"])}`;
}

// The completed exec/write tool calls in the request log at or after
// fromBytes. Unparsable lines are ignored: the file sink may hold a partial
// line, and a torn line never carries a workload verdict.
function workloadSince(logPath: string, fromBytes: number): readonly string[] {
  if (!existsSync(logPath)) {
    return [];
  }
  const text = readFileSync(logPath, "utf8").slice(fromBytes);
  const found: string[] = [];
  for (const line of text.split("\n")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isWorkloadLine(parsed)) {
      found.push(describeWorkloadLine(parsed));
    }
  }
  return found;
}

// The completed exec/write tool calls in the last windowMs. Bounded: only
// the tail of the log is read.
function recentWorkload(logPath: string, windowMs: number): readonly string[] {
  if (!existsSync(logPath)) {
    return [];
  }
  const size = statSync(logPath).size;
  const tail = readFileSync(logPath, "utf8").slice(Math.max(0, size - 65_536));
  const since = Date.now() - windowMs;
  const found: string[] = [];
  for (const line of tail.split("\n")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isWorkloadLine(parsed) && Date.parse((parsed as Record<string, unknown>)["ts"] as string) >= since) {
      found.push(describeWorkloadLine(parsed));
    }
  }
  return found;
}

// The drill's own footprint only: its sandbox (containers and gateway entry)
// and its secret/sandbox-state directories. The pinned workspace is the
// operator's and is never judged here.
async function drillResidue(liveInputs: LiveInputs, sandbox: string): Promise<readonly string[]> {
  const problems: string[] = [];
  const sandboxes = await listSandboxesNamed(liveInputs, sandbox);
  if (!sandboxes.ok) {
    problems.push(sandboxes.detail);
  } else if (sandboxes.items.length > 0) {
    problems.push(`sandbox ${sandbox} remains`);
  }
  const containers = await listSandboxContainers(liveInputs, sandbox);
  if (!containers.ok) {
    problems.push(containers.detail);
  } else if (containers.items.length > 0) {
    problems.push(`${String(containers.items.length)} container(s) remain for ${sandbox}`);
  }
  for (const [label, root] of [
    ["secret root", liveInputs.secretRoot],
    ["sandbox state root", liveInputs.stateRoot],
  ] as const) {
    if (existsSync(join(root, sandbox))) {
      problems.push(`the ${label} still holds ${sandbox}`);
    }
  }
  return problems;
}

async function waitForDrillResidue(liveInputs: LiveInputs, sandbox: string): Promise<void> {
  const outcome = await pollUntil(
    async () => {
      const problems = await drillResidue(liveInputs, sandbox);
      return problems.length === 0 ? { done: true } : { done: false, detail: problems.join("; ") };
    },
    { timeoutMs: RESIDUE_TIMEOUT_MS, intervalMs: 2_000 },
  );
  assert.ok(outcome.ok, `residue after the drill cleanup: ${outcome.detail}`);
}

// The kill must land on a running sandbox: the gateway lists the sandbox
// and Podman holds at least one container for it. Bounded; a timeout fails
// with the reason, which the invocation receipt records as its error, so a
// provisioning stall never takes a blind kill.
async function awaitSandboxReady(liveInputs: LiveInputs, sandbox: string): Promise<void> {
  const outcome = await pollUntil(
    async () => {
      const sandboxes = await listSandboxesNamed(liveInputs, sandbox);
      if (!sandboxes.ok) {
        return { done: false, detail: sandboxes.detail };
      }
      if (sandboxes.items.length === 0) {
        return { done: false, detail: `the gateway does not list ${sandbox} yet` };
      }
      const containers = await listSandboxContainers(liveInputs, sandbox);
      if (!containers.ok) {
        return { done: false, detail: containers.detail };
      }
      return containers.items.length > 0
        ? { done: true }
        : { done: false, detail: `${sandbox} is listed but holds no container yet (still provisioning)` };
    },
    { timeoutMs: SANDBOX_READY_TIMEOUT_MS, intervalMs: 2_000 },
  );
  assert.ok(outcome.ok, `the sandbox never became Ready: ${outcome.detail}`);
}

// Project down never removes gateway-level provisioning records, so the
// synthetic cleanup deletes any remainder by name with bounded retries
// (provisioning records included) before the residue check judges. A
// delete exit is never judged here: the gateway listing decides, and the
// residue wait below reports what is still there.
async function deleteGatewayRemainder(liveInputs: LiveInputs, sandbox: string): Promise<void> {
  for (let attempt = 1; attempt <= GATEWAY_DELETE_ATTEMPTS; attempt += 1) {
    const sandboxes = await listSandboxesNamed(liveInputs, sandbox);
    if (sandboxes.ok && sandboxes.items.length === 0) {
      return;
    }
    await openshellCli(liveInputs, ["sandbox", "delete", sandbox], tmpdir(), GATEWAY_DELETE_TIMEOUT_MS);
    if (attempt < GATEWAY_DELETE_ATTEMPTS) {
      // Genuine platform delay: the gateway tears the sandbox down
      // asynchronously with no event the test can await, so fake timers
      // cannot drive it. Executor form: the repo pins ES2023, which has no
      // Promise.withResolvers.
      await new Promise((resolve) => setTimeout(resolve, GATEWAY_DELETE_RETRY_WAIT_MS));
    }
  }
}

// The p300b92003e77 confirmation: the runner record in the live state root,
// the liveness of the pid it names, the sandbox at the gateway, the holder
// daemon bound to the drill's driver socket, and `realm status` through a
// temporary scenario that is removed afterwards. The drill covers the
// session only when every source agrees it is active.
async function observePriorSession(liveInputs: LiveInputs): Promise<PriorSessionObservation> {
  const stateRoot = liveInputs.driverStateDir ?? "";
  const recordPath = join(stateRoot, `${COVERED_SESSION}.runner.json`);
  if (!existsSync(recordPath)) {
    return {
      record: "absent",
      recordState: "",
      runnerPidAlive: false,
      sandboxPresent: false,
      holderPid: null,
      statusActive: false,
    };
  }
  const parsed: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
  const recordState = field(parsed, "state");
  const pid = field(parsed, "pid");
  const runnerPidAlive = typeof pid === "number" && Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
  const sandboxes = await listRealmSandboxes(liveInputs);
  if (!sandboxes.ok) {
    assert.fail(`the drill cannot verify the shared stack: ${sandboxes.detail}`);
  }
  const holders = await holderPids(liveInputs);
  const scenario = createScenarioEnvironment(liveInputs, { image: liveInputs.image });
  await handToRealm(scenario.root);
  try {
    const status = await realmCliWithWorkspace(liveInputs, scenario, ["status"], liveInputs.workspaceRoot, STATUS_TIMEOUT_MS);
    const statusActive =
      status.exitCode === 0 &&
      stateOfStatus(status.stdout) === "active" &&
      field(JSON.parse(status.stdout) as unknown, "sessionId") === COVERED_SESSION;
    return {
      record: "present",
      recordState: typeof recordState === "string" ? recordState : "",
      runnerPidAlive,
      sandboxPresent: sandboxes.items.includes(COVERED_SANDBOX),
      holderPid: holders.length === 1 ? (holders[0] ?? null) : null,
      statusActive,
    };
  } finally {
    restoreSharedPolicy(scenario);
    removeSharedStateCreatedBy(scenario);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}

// Carries the covered run's decline to the synthetic fallback.
class DeviationError extends Error {}

// ---- One full drill invocation ------------------------------------------------------------------------------------------------

interface InvocationSetup {
  readonly mode: DrillMode;
  readonly deviation: string | null;
  readonly project: string;
  readonly scenario: ScenarioEnvironment;
  readonly logPath: string;
  readonly logStart: number;
}

async function invoke(n: number, prior: PriorSessionObservation): Promise<void> {
  const receipt: MutableReceipt = {
    version: 1,
    invocation: n,
    mode: "covered",
    deviation: null,
    sessionId: "",
    sandbox: "",
    priorSession: prior,
    midExecOutcome: "rejected",
    units: [],
    reupActive: false,
    proveExecExitCode: -1,
    ok: false,
  };
  let error: string | undefined;
  try {
    const setup = await beginInvocation(n, receipt);
    if (setup.mode === "covered") {
      try {
        await runCovered(setup, receipt);
      } catch (failure) {
        if (!(failure instanceof DeviationError)) {
          throw failure;
        }
        endSetup(setup);
        await runSynthetic(await beginSynthetic(n, receipt, failure.message), receipt);
      }
    } else {
      await runSynthetic(setup, receipt);
    }
    receipt.ok = true;
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
    throw failure;
  } finally {
    const receiptPath = join(evidenceDir, `drill-${String(n)}.json`);
    writeFileSync(
      receiptPath,
      `${JSON.stringify(error === undefined ? receipt : { ...receipt, error }, null, 2)}\n`,
      { mode: 0o600 },
    );
    // The evidence directory belongs to the realm account; the receipt is
    // written as root, so it is handed over with the invocation record.
    await handToRealm(receiptPath);
  }
}

function endSetup(setup: InvocationSetup): void {
  restoreSharedPolicy(setup.scenario);
  removeSharedStateCreatedBy(setup.scenario);
  rmSync(setup.scenario.root, { recursive: true, force: true });
}

// Starts an invocation on the covered project, unless recent exec/write
// completions decline it up front. The caller owns endSetup on the covered
// path; the synthetic path arrives with its own setup.
async function beginInvocation(n: number, receipt: MutableReceipt): Promise<InvocationSetup> {
  const liveInputs = inputs();
  const project = liveInputs.workspaceRoot;
  const scenario = createScenarioEnvironment(liveInputs, { image: liveInputs.image });
  await handToRealm(scenario.root);
  const logPath = requestLogPath(scenario.stateDir);
  const logStart = existsSync(logPath) ? statSync(logPath).size : 0;
  const recent = recentWorkload(logPath, WORKLOAD_WINDOW_MS);
  if (recent.length > 0) {
    const reason = `recent live workload declined the covered run: ${recent.join("; ")}`;
    endSetup({ mode: "covered", deviation: null, project, scenario, logPath, logStart });
    return beginSynthetic(n, receipt, reason);
  }
  return { mode: "covered", deviation: null, project, scenario, logPath, logStart };
}

async function beginSynthetic(n: number, receipt: MutableReceipt, reason: string): Promise<InvocationSetup> {
  const liveInputs = inputs();
  const project = join(liveInputs.workspaceRoot, `.drill-63-synth-i${String(n)}`);
  mkdirSync(project, { recursive: true });
  const scenario = createScenarioEnvironment(liveInputs, { image: liveInputs.image });
  await handToRealm(scenario.root);
  await handToRealm(project);
  const logPath = requestLogPath(scenario.stateDir);
  receipt.mode = "synthetic";
  receipt.deviation = reason;
  return {
    mode: "synthetic",
    deviation: reason,
    project,
    scenario,
    logPath,
    logStart: existsSync(logPath) ? statSync(logPath).size : 0,
  };
}

// The holder at kill time: the newcomer when `realm up` spawns one,
// otherwise the single pre-existing holder the up attached to.
async function resolveHolder(liveInputs: LiveInputs, before: readonly number[]): Promise<number> {
  const after = await holderPids(liveInputs);
  const newcomers = after.filter((pid) => !before.includes(pid));
  if (newcomers.length === 1) {
    return newcomers[0] ?? assert.fail("the newcomer holder pid is missing");
  }
  if (newcomers.length === 0 && after.length === 1) {
    return after[0] ?? assert.fail("the holder pid is missing");
  }
  assert.fail(`the drill cannot resolve one holder daemon: before ${before.join(",")}, after ${after.join(",")}`);
}

// Reboot sim: stop the units, then start them in dependency order. The start
// runs in a finally, so the restart is guaranteed even when a stop fails: a
// failed stop still ends with every unit started and judged.
async function cycleUnits(recordUnits: (units: readonly DrillUnitCycle[]) => void): Promise<void> {
  const units: DrillUnitCycle[] = [];
  const stopped: { readonly unit: string; readonly ok: boolean }[] = [];
  try {
    for (const unit of REALM_UNITS_STOP_ORDER) {
      const result = await systemctl(["stop", unit], UNIT_TIMEOUT_MS);
      stopped.push({ unit, ok: result.exitCode === 0 });
      assert.equal(result.exitCode, 0, `systemctl stop ${unit}: ${describeResult(result)}`);
    }
  } finally {
    for (const unit of REALM_UNITS_START_ORDER) {
      const result = await systemctl(["start", unit], UNIT_TIMEOUT_MS);
      const check = await systemctl(["is-active", unit], UNIT_TIMEOUT_MS);
      const activeUnit = check.exitCode === 0 && check.stdout.trim() === "active";
      units.push({
        unit,
        stoppedOk: stopped.find((s) => s.unit === unit)?.ok ?? false,
        restartedOk: result.exitCode === 0,
        activeAfterRestart: activeUnit,
      });
      recordUnits([...units]);
    }
  }
  assert.ok(
    units.every((u) => u.stoppedOk && u.restartedOk && u.activeAfterRestart),
    `every unit must cycle and report active: ${JSON.stringify(units)}`,
  );
}

// The reboot sim is over when the restarted stack answers again: the gateway
// lists sandboxes. Only reachability is judged here; the re-up below judges
// the session.
async function waitForStackServing(liveInputs: LiveInputs): Promise<void> {
  const outcome = await pollUntil(
    async () => {
      const sandboxes = await listRealmSandboxes(liveInputs);
      return sandboxes.ok ? { done: true } : { done: false, detail: sandboxes.detail };
    },
    { timeoutMs: STACK_READY_TIMEOUT_MS, intervalMs: 2_000 },
  );
  assert.ok(outcome.ok, `the restarted stack never answered: ${outcome.detail}`);
}

// Re-up until the expected session reports active, bounded. A failed attempt
// (a refused up, or a poll that never sees the expected id) is recorded and
// retried; exhaustion fails with every attempt's outcome attached.
async function reupUntilActive(
  liveInputs: LiveInputs,
  scenario: ScenarioEnvironment,
  project: string,
  expectedSessionId: string,
): Promise<void> {
  const attempts: string[] = [];
  for (let attempt = 1; attempt <= REUP_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      // Genuine platform delay: the restarted gateway refuses sandbox
      // deletes for seconds after it starts serving, with no event the
      // drill can await.
      await new Promise((resolve) => setTimeout(resolve, REUP_RETRY_WAIT_MS));
    }
    const reup = await realmCli(liveInputs, scenario, ["up", "--workspace", project], UP_TIMEOUT_MS);
    if (reup.exitCode !== 0) {
      attempts.push(`attempt ${String(attempt)}: realm up ${describeResult(reup)}`);
      continue;
    }
    try {
      await pollProjectActive(liveInputs, scenario, project, {
        expectedSessionId,
        timeoutMs: REUP_POLL_TIMEOUT_MS,
      });
      return;
    } catch (failure) {
      attempts.push(`attempt ${String(attempt)}: ${failure instanceof Error ? failure.message : String(failure)}`);
    }
  }
  assert.fail(`the re-up never recovered ${expectedSessionId} in ${String(REUP_ATTEMPTS)} attempts: ${attempts.join(" | ")}`);
}

async function awaitOrphanedExec(
  sleeped: Promise<unknown>,
  receipt: MutableReceipt,
): Promise<void> {
  try {
    const late = await sleeped;
    const refusal = toolErrorOf(late);
    assert.ok(refusal !== undefined, `the orphaned exec must not succeed: ${describeValue(late)}`);
    receipt.midExecOutcome = "error-result";
  } catch {
    receipt.midExecOutcome = "rejected";
  }
}

// Dispatches the in-flight sleep and requires it to still be pending after
// the settle wait. The wait is a genuine platform delay, not a race guess:
// node:test has no fake timers and the condition under test is elapsed
// sandbox time with a live holder.
function dispatchSleep(mcp: McpSession): { readonly sleeped: Promise<unknown>; readonly settledEarly: Promise<boolean> } {
  const sleeped = callTool(mcp, "exec", { argv: ["sleep", "120"] });
  // Promise.withResolvers needs lib ES2024; the repo pins ES2023, so the
  // executor form carries the explanation instead of the helper.
  const settledEarly = new Promise<boolean>((markSettled) => {
    void sleeped.then(
      () => {
        markSettled(true);
      },
      () => {
        markSettled(true);
      },
    );
    setTimeout(() => {
      markSettled(false);
    }, EXEC_SETTLE_WAIT_MS);
  });
  return { sleeped, settledEarly };
}

async function proveActive(
  liveInputs: LiveInputs,
  scenario: ScenarioEnvironment,
  project: string,
  marker: string,
  receipt: MutableReceipt,
): Promise<void> {
  const mcpProve = startMcpSession(liveInputs, scenario, { workspace: project });
  try {
    await initializeMcp(mcpProve);
    await waitUntilServed(mcpProve);
    const echoed = await callTool(mcpProve, "exec", { argv: ["echo", marker] });
    assert.equal(field(echoed, "exitCode"), 0, `prove exec: ${describeValue(echoed)}`);
    const stdout = field(echoed, "stdout");
    assert.ok(typeof stdout === "string" && stdout.includes(marker), `prove exec must print the marker: ${describeValue(echoed)}`);
    receipt.proveExecExitCode = 0;
  } finally {
    try {
      mcpProve.kill();
    } catch {
      // Best effort: the prove session may already be gone.
    }
  }
}

// The covered run: up, exec sleep, workload-gated kill, reboot, re-up of the
// same session, prove. A foreign completion in the span raises
// DeviationError before any signal.
async function runCovered(setup: InvocationSetup, receipt: MutableReceipt): Promise<void> {
  const liveInputs = inputs();
  const { project, scenario, logPath, logStart } = setup;
  let mcp: McpSession | undefined;
  try {
    // No other live sandbox may hold the shared stack besides the covered one.
    const sandboxes = await listRealmSandboxes(liveInputs);
    if (!sandboxes.ok) {
      assert.fail(`the drill cannot verify the shared stack: ${sandboxes.detail}`);
    }
    assert.ok(
      sandboxes.items.length === 1 && sandboxes.items[0] === COVERED_SANDBOX,
      `the shared stack must hold only the covered sandbox: ${sandboxes.items.join(", ")}`,
    );

    const before = await holderPids(liveInputs);
    const up = await realmCli(liveInputs, scenario, ["up", "--workspace", project], UP_TIMEOUT_MS);
    assert.equal(up.exitCode, 0, `realm up: ${describeResult(up)}`);
    const holder = await resolveHolder(liveInputs, before);
    assert.ok(holder > 0, "the holder daemon pid must be positive");

    const active = await pollProjectActive(liveInputs, scenario, project);
    assert.equal(active.sessionId, COVERED_SESSION, "the up must serve the covered session");
    receipt.sessionId = active.sessionId;
    const sandbox = sandboxNameOfSession(active.sessionId);
    assert.equal(sandbox, COVERED_SANDBOX, "the covered session must keep its sandbox");
    receipt.sandbox = sandbox;

    // The kill lands on a running sandbox, never a provisioning record.
    await awaitSandboxReady(liveInputs, sandbox);

    mcp = startMcpSession(liveInputs, scenario, { workspace: project });
    await initializeMcp(mcp);
    await waitUntilServed(mcp);

    const { sleeped, settledEarly } = dispatchSleep(mcp);
    assert.equal(await settledEarly, false, "the sleep exec must still be in flight before the holder kill");

    // Workload guardrail: any exec/write completion since the invocation
    // began is foreign (the drill's own sleep is still pending) and declines
    // the covered run before any signal.
    const foreign = workloadSince(logPath, logStart);
    if (foreign.length > 0) {
      throw new DeviationError(`live workload during the covered run: ${foreign.join("; ")}`);
    }

    process.kill(holder, "SIGKILL");
    assert.ok(await waitForPidGone(holder), `the holder daemon ${String(holder)} did not exit`);
    await awaitOrphanedExec(sleeped, receipt);
    mcp.kill();
    mcp = undefined;

    await cycleUnits((units) => {
      receipt.units = units;
    });

    await waitForStackServing(liveInputs);

    // Re-up covers the same session: the id must come back, not a new one,
    // with bounded retries across the post-restart settle window.
    await reupUntilActive(liveInputs, scenario, project, COVERED_SESSION);
    receipt.reupActive = true;

    await proveActive(liveInputs, scenario, project, `drill-63-i${String(receipt.invocation)}-prove`, receipt);
  } finally {
    try {
      mcp?.kill();
    } catch {
      // Best effort: the session may already be gone with its holder.
    }
    try {
      // The covered session stays up: no down, no removal. The end state
      // asserts it is still the active covered session, then the scenario
      // footprint is removed.
      const end = await pollProjectActive(liveInputs, scenario, project);
      assert.equal(end.sessionId, COVERED_SESSION, "the drill must leave the covered session active");
    } finally {
      restoreSharedPolicy(scenario);
      removeSharedStateCreatedBy(scenario);
      rmSync(scenario.root, { recursive: true, force: true });
    }
  }
}


// The synthetic run: the same kill/reboot/re-up cycle on a scratch project
// that is brought down and removed, leaving no residue. The cleanup deletes
// any gateway-level remainder by name (down leaves provisioning records),
// then the residue check judges.
async function runSynthetic(setup: InvocationSetup, receipt: MutableReceipt): Promise<void> {
  const liveInputs = inputs();
  const { project, scenario } = setup;
  let mcp: McpSession | undefined;
  try {
    const before = await holderPids(liveInputs);
    const up = await realmCli(liveInputs, scenario, ["up", "--workspace", project], UP_TIMEOUT_MS);
    assert.equal(up.exitCode, 0, `realm up: ${describeResult(up)}`);
    const holder = await resolveHolder(liveInputs, before);
    assert.ok(holder > 0, "the holder daemon pid must be positive");

    const active = await pollProjectActive(liveInputs, scenario, project);
    assert.notEqual(active.sessionId, COVERED_SESSION, "the synthetic run must not touch the covered session");
    receipt.sessionId = active.sessionId;
    receipt.sandbox = sandboxNameOfSession(active.sessionId);

    // The kill lands on a running sandbox, never a provisioning record.
    await awaitSandboxReady(liveInputs, receipt.sandbox);

    mcp = startMcpSession(liveInputs, scenario, { workspace: project });
    await initializeMcp(mcp);
    await waitUntilServed(mcp);

    const { sleeped, settledEarly } = dispatchSleep(mcp);
    assert.equal(await settledEarly, false, "the sleep exec must still be in flight before the holder kill");

    process.kill(holder, "SIGKILL");
    assert.ok(await waitForPidGone(holder), `the holder daemon ${String(holder)} did not exit`);
    await awaitOrphanedExec(sleeped, receipt);
    mcp.kill();
    mcp = undefined;

    await cycleUnits((units) => {
      receipt.units = units;
    });

    // Re-up recovers the same session id, with bounded retries across the
    // post-restart settle window: the first attempt may land while adopted
    // sessions are still stopping (observed 2026-11-29: AGENTOS_STOP_FAILED
    // on the first post-reboot up, while the covered path's retry on the
    // settled stack recovered). The covered run shares the helper.
    await reupUntilActive(liveInputs, scenario, project, active.sessionId);
    receipt.reupActive = true;

    await proveActive(liveInputs, scenario, project, `drill-63-synth-i${String(receipt.invocation)}-prove`, receipt);
  } finally {
    try {
      mcp?.kill();
    } catch {
      // Best effort: the session may already be gone with its holder.
    }
    await realmCliWithWorkspace(liveInputs, scenario, ["down"], project, DOWN_TIMEOUT_MS);
    if (receipt.sandbox !== "") {
      // Down never removes gateway-level provisioning records: delete any
      // remainder by name, with bounded retries, before judging residue.
      // Down semantics are unchanged; this is drill cleanup only.
      await deleteGatewayRemainder(liveInputs, receipt.sandbox);
    }
    rmSync(project, { recursive: true, force: true });
    restoreSharedPolicy(scenario);
    removeSharedStateCreatedBy(scenario);
    rmSync(scenario.root, { recursive: true, force: true });
    if (receipt.sandbox !== "") {
      await waitForDrillResidue(liveInputs, receipt.sandbox);
    }
  }
}

void test("reboot drill: two full invocations with versioned receipts", { skip: gate, ...testTimeout(1_200_000) }, async (t) => {
  const prior = await observePriorSession(inputs());
  for (const n of [1, 2] as const) {
    await t.test(`invocation ${String(n)}`, { ...testTimeout(INVOCATION_TIMEOUT_MS) }, async () => {
      await invoke(n, prior);
    });
  }
});
