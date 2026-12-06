import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { IDENTITY_DENIED } from "../../src/lifecycle/refresh-classify.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import {
  answerOfConnectError,
  createOpenShellAgentOsDriver,
  GATEWAY_STATUS_TIMEOUT_MS,
  type OpenShellAgentOsDriverOptions,
} from "../../src/runtime/agentos-driver.js";
import { AgentOsSupervisor } from "../../src/runtime/agentos.js";
import type { RunnerChild } from "../../src/runtime/agentos-workload.js";
import { buildSandboxNamesArgv, OPENSHELL_BINARY, realmSandboxName, type OpenShellRunner } from "../../src/runtime/openshell.js";
import { boundedWait } from "../support/timing.js";

const SESSION = "sess-driver";
const RUNNER = "/usr/local/lib/realm/agentos-runner.js";
const PROBE = "/usr/local/lib/realm/agentos-probe.js";
const TIMEOUT_MS = 2500;
const PROBE_INTERVAL_MS = 5;
// A socket path with nothing bound to it, for tests that do not exercise the driver probe.
const ABSENT_DRIVER_SOCKET = "/nonexistent-realm-driver/driver.sock";

// The runner child's argv for one session: the pinned exec form that runs the runner in that session's sandbox (D-92).
function runnerExecFor(sessionId: string): string[] {
  return [
    OPENSHELL_BINARY,
    "sandbox",
    "exec",
    "--name",
    `realm-${sessionId}`,
    "--workdir",
    "/workspace",
    "--no-tty",
    "--no-login-shell",
    "--",
    "node",
    RUNNER,
  ];
}
const SANDBOX = realmSandboxName(SESSION);
// The pinned sandbox-list argv the listing signal reads. Healthy paths never run it.
const LIST_ARGV = buildSandboxNamesArgv();
function isListCall(argv: readonly string[]): boolean {
  return argv.length === LIST_ARGV.length && argv.every((token, index) => token === LIST_ARGV[index]);
}

// One scripted OpenShell answer: an exit code, "reject" for a runner that
// rejects, or an exit code with stderr and stdout for the denial-class and listing probes.
type Answer = number | "reject" | { readonly exitCode: number; readonly stderr?: string; readonly stdout?: string };

interface Answers {
  // Answers for each probe, in order. The last one repeats. Default [0].
  readonly probes?: readonly Answer[];
  // Answers for each sandbox-list call, in order. The last one repeats. Default: an empty listing.
  readonly lists?: readonly Answer[];
  // Makes every spawned runner child exit as soon as it is spawned.
  readonly childExitsOnSpawn?: boolean;
  // Makes every spawned runner child's terminate report CLEANUP_FAILED, as a child whose group cannot be signalled does.
  readonly terminateCleanupFails?: boolean;
  readonly startTimeoutMs?: number;
  // The compute driver socket the driver probe connects to. Default: a path that does not exist.
  readonly driverSocketPath?: string;
  // Builds the driver with no driverSocketPath at all, so no socket is configured.
  readonly noDriverSocket?: boolean;
  // Holds every probe until the test releases it, so a stop can overtake a start that is waiting for its runner.
  readonly probeGate?: Promise<void>;
  // Builds the driver with no stateDir, so no runner record can be written: the start must be refused before any spawn.
  readonly noStateDir?: boolean;
  // The directory the runner records go to. Default: a fresh directory of the harness, removed when the file's tests end.
  readonly stateDir?: string;
}

interface Recorded {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly captureOutput: boolean;
}

// A runner child the test controls. exit() ends it as the OS would; terminate() records the kill in the step log.
interface FakeChild extends RunnerChild {
  exit(): void;
}

interface Harness {
  readonly options: OpenShellAgentOsDriverOptions;
  // Every step in order: spawn, probe, terminate.
  readonly steps: string[];
  readonly calls: Recorded[];
  readonly spawns: string[][];
  readonly children: FakeChild[];
  // The directory the runner records of this harness are written to.
  readonly stateDir: string;
}

// Takes the scripted answer for the nth call. The last answer repeats once the script runs out.
function entry<T>(script: readonly T[], n: number): T {
  const value = script[Math.min(n, script.length - 1)];
  assert.ok(value !== undefined, "a scripted answer is required");
  return value;
}

// The process groups the fake runner children stand for. Each child is a real sleeping process that leads its own group, as the
// production spawn makes the runner, so the record the driver writes names a live leader. Every group is killed when this
// file's tests end, so no process outlives them.
const stubGroups = new Map<number, Promise<void>>();
// The state directories of the harnesses that made their own.
const stateDirs: string[] = [];
// Kills every stand-in group, then awaits each process's real exit event, within a bound, so a stand-in that does not exit fails
// the file instead of hanging it. The harnesses are not given a test context, so this file-level hook is their t.after.
after(async () => {
  for (const pid of stubGroups.keys()) {
    killGroup(pid);
  }
  for (const exited of stubGroups.values()) {
    await boundedWait(exited, "a runner stand-in exits", 5000);
  }
  for (const dir of stateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

function fakeChild(steps: string[], cleanupFails: boolean): FakeChild {
  const proc: ChildProcess = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pid = proc.pid;
  const reaped = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      resolve();
    });
    proc.once("error", () => {
      resolve();
    });
  });
  if (pid !== undefined) {
    stubGroups.set(pid, reaped);
  }
  let exited = false;
  let markExited: () => void = () => undefined;
  const gone = new Promise<void>((resolve) => {
    markExited = () => {
      resolve();
    };
  });
  const end = (): void => {
    exited = true;
    markExited();
  };
  proc.once("exit", end);
  return {
    pid,
    exit: () => {
      if (pid !== undefined) {
        killGroup(pid);
      }
      end();
    },
    hasExited: () => exited,
    exited: gone,
    terminate: () => {
      steps.push("terminate");
      if (pid !== undefined) {
        killGroup(pid);
      }
      end();
      return Promise.resolve(cleanupFails ? new RealmError("CLEANUP_FAILED") : undefined);
    },
  };
}

// A promise the test releases by hand.
function gate(): { readonly open: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => {
    release = () => {
      resolve();
    };
  });
  return { open, release };
}

function harness(answers: Answers = {}): Harness {
  const steps: string[] = [];
  const stateDir = answers.stateDir ?? mkdtempSync(join(tmpdir(), "realm-driver-state-"));
  if (answers.stateDir === undefined) {
    stateDirs.push(stateDir);
  }
  const calls: Recorded[] = [];
  const spawns: string[][] = [];
  const children: FakeChild[] = [];
  const probes = answers.probes ?? [0];
  let probeCount = 0;
  const lists = answers.lists ?? [{ exitCode: 0, stdout: "" }];
  let listCount = 0;
  const runner: OpenShellRunner = (argv, options) => {
    calls.push({ argv: [...argv], timeoutMs: options.timeoutMs, captureOutput: options.captureOutput === true });
    steps.push("probe");
    // The sandbox listing is answered from its own script, so list answers never consume probe answers and vice versa.
    const listed = isListCall(argv);
    const scripted = listed ? entry(lists, listCount) : entry(probes, probeCount);
    if (listed) {
      listCount += 1;
    } else {
      probeCount += 1;
    }
    if (scripted === "reject") {
      return Promise.reject(new Error("runner failed"));
    }
    const scriptedExit = typeof scripted === "number" ? scripted : scripted.exitCode;
    const scriptedStderr = typeof scripted === "number" ? "" : (scripted.stderr ?? "");
    const scriptedStdout = typeof scripted === "number" ? "" : (scripted.stdout ?? "");
    if (answers.probeGate !== undefined) {
      return answers.probeGate.then(() => ({ exitCode: scriptedExit, stderr: scriptedStderr, stdout: scriptedStdout }));
    }
    return Promise.resolve({ exitCode: scriptedExit, stderr: scriptedStderr, stdout: scriptedStdout });
  };
  const spawnRunner = (argv: readonly string[]): FakeChild => {
    steps.push("spawn");
    spawns.push([...argv]);
    const child = fakeChild(steps, answers.terminateCleanupFails === true);
    if (answers.childExitsOnSpawn === true) {
      child.exit();
    }
    children.push(child);
    return child;
  };
  const options: OpenShellAgentOsDriverOptions = {
    runner,
    spawnRunner,
    runnerPath: RUNNER,
    probePath: PROBE,
    startTimeoutMs: answers.startTimeoutMs ?? TIMEOUT_MS,
    callTimeoutMs: TIMEOUT_MS,
    ...(answers.noDriverSocket === true ? {} : { driverSocketPath: answers.driverSocketPath ?? ABSENT_DRIVER_SOCKET }),
    probeIntervalMs: PROBE_INTERVAL_MS,
    ...(answers.noStateDir === true ? {} : { stateDir }),
  };
  return { options, steps, calls, spawns, children, stateDir };
}

// The driver as the caller of one session sees it: every call names SESSION.
function driverOf(h: Harness) {
  const driver = createOpenShellAgentOsDriver(h.options);
  const gatewayHoldsSandbox = driver.gatewayHoldsSandbox?.bind(driver);
  assert.ok(gatewayHoldsSandbox !== undefined, "the production driver answers the sandbox listing signal");
  return {
    start: () => driver.start(SESSION),
    alive: () => driver.alive(SESSION),
    stop: () => driver.stop(SESSION),
    runnerExited: () => driver.runnerExited(SESSION),
    gatewayAnswers: () => driver.gatewayAnswers(),
    driverAnswers: () => driver.driverAnswers(),
    gatewayHoldsSandbox: (sandbox: string) => gatewayHoldsSandbox(sandbox),
  };
}

function childAt(h: Harness, index: number): FakeChild {
  const child = h.children[index];
  assert.ok(child !== undefined, `expected runner child ${String(index)}`);
  return child;
}

async function assertCode(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

function refusedWith(code: ErrorCode): (error: unknown) => boolean {
  return (error: unknown) => error instanceof RealmError && error.code === code;
}

void test("start spawns the session's runner child with its exact exec argv, and the first probe follows it", async () => {
  const h = harness();
  await driverOf(h).start();
  assert.deepEqual(h.spawns, [runnerExecFor(SESSION)]);
  assert.deepEqual(h.steps, ["spawn", "probe"]);
  assert.equal(h.calls.some((call) => call.argv[2] === "create"), false, "start creates no sandbox");
});

void test("the readiness probe is retried until it exits 0", async () => {
  const h = harness({ probes: [1, 1, 0] });
  await driverOf(h).start();
  assert.deepEqual(h.steps, ["spawn", "probe", "probe", "probe"]);
});

void test("a probe that never passes gives OPENSHELL_START_FAILED at the deadline and kills the runner child", async () => {
  // A start budget wide enough that a stalled event loop on a loaded host is very unlikely to expire it before the second probe.
  const h = harness({ probes: [1], startTimeoutMs: 400 });
  await assertCode(driverOf(h).start(), "OPENSHELL_START_FAILED");
  assert.ok(h.steps.filter((step) => step === "probe").length >= 2, "the probe is retried until the deadline");
  assert.equal(childAt(h, 0).hasExited(), true);
  assert.equal(h.steps.at(-1), "terminate");
});

void test("a probe refused with the identity-denial class fails the start at once with OPENSHELL_START_FAILED carrying IDENTITY_DENIED", async () => {
  for (const stderr of [
    "gateway error: unknown_identity for sandbox realm-sess-driver",
    "sandbox-removed: realm-sess-driver is no longer known",
  ]) {
    const h = harness({ probes: [{ exitCode: 1, stderr }] });
    await assert.rejects(
      driverOf(h).start(),
      (error: unknown) =>
        error instanceof RealmError &&
        error.code === "OPENSHELL_START_FAILED" &&
        (error.causeCode as string | undefined) === IDENTITY_DENIED,
    );
    assert.deepEqual(h.steps, ["spawn", "probe", "terminate"], "a denied probe fails the first probe without retrying");
    assert.equal(h.calls[0]?.captureOutput, true, "the denial class is read from captured probe stderr");
  }
});

void test("a probe miss without the denial class keeps OPENSHELL_START_FAILED with no denial cause", async () => {
  const rejected = harness({ probes: ["reject"], startTimeoutMs: 50 });
  await assert.rejects(
    driverOf(rejected).start(),
    (error: unknown) => error instanceof RealmError && error.code === "OPENSHELL_START_FAILED" && error.causeCode === undefined,
  );
  const failed = harness({ probes: [{ exitCode: 1, stderr: "connection refused" }], startTimeoutMs: 50 });
  await assert.rejects(
    driverOf(failed).start(),
    (error: unknown) => error instanceof RealmError && error.code === "OPENSHELL_START_FAILED" && error.causeCode === undefined,
  );
});

void test("a runner child that exits before its probe passes fails the start", async () => {
  const h = harness({ probes: [1], childExitsOnSpawn: true });
  await assertCode(driverOf(h).start(), "OPENSHELL_START_FAILED");
  assert.deepEqual(h.steps, ["spawn", "terminate"]);
});

void test("a runner child that cannot be spawned gives OPENSHELL_START_FAILED and no probe", async () => {
  const h = harness({});
  const driver = createOpenShellAgentOsDriver({
    ...h.options,
    spawnRunner: () => {
      throw new Error("spawn failed");
    },
  });
  await assertCode(driver.start(SESSION), "OPENSHELL_START_FAILED");
  assert.deepEqual(h.steps, []);
});

void test("runnerExited is false while the child runs and true once it exits while the sandbox is up", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  assert.equal(driver.runnerExited(), false);
  childAt(h, 0).exit();
  assert.equal(driver.runnerExited(), true);
});

void test("a stop does not read as a runner exit, even though the stop kills the child", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  await driver.stop();
  assert.equal(driver.runnerExited(), false);
});

void test("stop kills the runner child and runs no OpenShell command: SessionExecution deletes the sandbox", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  const callsBeforeStop = h.calls.length;
  await driver.stop();
  assert.deepEqual(h.steps, ["spawn", "probe", "terminate"]);
  assert.equal(h.calls.length, callsBeforeStop, "stop issues no OpenShell call");
});

void test("a second stop kills nothing more", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  await driver.stop();
  await driver.stop();
  assert.deepEqual(h.steps, ["spawn", "probe", "terminate"]);
});

void test("a stop whose runner child cannot be cleaned up rejects with AGENTOS_STOP_FAILED, carrying CLEANUP_FAILED as its cause", async () => {
  const h = harness({ terminateCleanupFails: true });
  const driver = driverOf(h);
  await driver.start();
  await assert.rejects(
    driver.stop(),
    (error: unknown) =>
      error instanceof RealmError && error.code === "AGENTOS_STOP_FAILED" && error.causeCode === "CLEANUP_FAILED",
  );
});

void test("the supervisor's stop carries the driver's CLEANUP_FAILED cause to its caller", async () => {
  const h = harness({ terminateCleanupFails: true });
  const driver = createOpenShellAgentOsDriver(h.options);
  await driver.start(SESSION);
  const supervisor = new AgentOsSupervisor({
    driver,
    sessionId: SESSION,
    callTimeoutMs: TIMEOUT_MS,
    random: () => 1,
    sleep: () => Promise.resolve(),
    now: () => 0,
  });
  await assert.rejects(
    supervisor.stop(),
    (error: unknown) =>
      error instanceof RealmError && error.code === "AGENTOS_STOP_FAILED" && error.causeCode === "CLEANUP_FAILED",
  );
});

void test("a start whose previous runner cannot be terminated rejects with OPENSHELL_START_FAILED, carrying CLEANUP_FAILED as its cause, and spawns no second runner", async () => {
  const h = harness({ terminateCleanupFails: true });
  const driver = driverOf(h);
  await driver.start();
  await assert.rejects(
    driver.start(),
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "OPENSHELL_START_FAILED" &&
      error.causeCode === "CLEANUP_FAILED",
  );
  assert.equal(h.spawns.length, 1, "no second runner is spawned while the first may still be alive");
});

void test("a stop during start waits for the start it overtakes, and the start is not reported as up (N2)", async () => {
  const probe = gate();
  const h = harness({ probeGate: probe.open });
  const driver = driverOf(h);
  const started = driver.start();
  // The start reaches its readiness probe, which the gate holds.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const stopped = driver.stop();
  let stopSettled = false;
  void stopped.then(
    () => {
      stopSettled = true;
    },
    () => {
      stopSettled = true;
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopSettled, false, "the stop waits for the start it overtakes");
  probe.release();
  await assertCode(started, "OPENSHELL_START_FAILED");
  await stopped;
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(h.steps, ["spawn", "probe", "terminate"]);
});

void test("a start called while another start is in flight joins it: one runner child exists (N3)", async () => {
  const probe = gate();
  const h = harness({ probeGate: probe.open });
  const driver = driverOf(h);
  const first = driver.start();
  const second = driver.start();
  probe.release();
  await Promise.all([first, second]);
  assert.deepEqual(h.steps, ["spawn", "probe"]);
  assert.deepEqual(h.spawns, [runnerExecFor(SESSION)]);
});

void test("two starts called during a stop leave one runner child (F6)", async () => {
  const h = harness();
  const driver = driverOf(h);
  const first = driver.start();
  const stopped = driver.stop();
  const second = driver.start();
  const third = driver.start();
  await assertCode(first, "OPENSHELL_START_FAILED");
  await stopped;
  await Promise.all([second, third]);
  assert.equal(h.spawns.length, 1, "the two starts during the stop share one runner spawn");
  assert.equal(h.children.length, 1, "exactly one runner child is held");
  assert.equal(childAt(h, 0).hasExited(), false, "the one child is the held runner, not terminated");
});

void test("two sessions run two runners, each named for its own sandbox, and stopping one leaves the other running", async () => {
  const h = harness();
  const driver = createOpenShellAgentOsDriver(h.options);
  await driver.start("sess-a");
  await driver.start("sess-b");
  assert.deepEqual(h.spawns, [runnerExecFor("sess-a"), runnerExecFor("sess-b")]);
  await driver.stop("sess-a");
  assert.equal(driver.runnerExited("sess-b"), false);
  assert.equal(childAt(h, 0).hasExited(), true, "the stopped session's runner child is terminated");
  assert.equal(childAt(h, 1).hasExited(), false, "the other session's runner child is not terminated");
});

void test("alive reports exit 0 as alive, and any other exit or a rejected probe as not alive", async () => {
  const h = harness({ probes: [0, 1, "reject"] });
  const driver = driverOf(h);
  assert.equal(await driver.alive(), true);
  assert.equal(await driver.alive(), false);
  assert.equal(await driver.alive(), false);
});

void test("OBS-04: gatewayAnswers runs `openshell status` with the 10 s bound and reads only the exit code", async () => {
  const h = harness({ probes: [0, 1, "reject"] });
  const driver = driverOf(h);
  assert.equal(GATEWAY_STATUS_TIMEOUT_MS, 10_000);
  assert.equal(await driver.gatewayAnswers(), true, "exit 0 is a gateway that answers");
  assert.equal(await driver.gatewayAnswers(), false, "a non-zero exit is a gateway that does not answer");
  assert.equal(await driver.gatewayAnswers(), false, "a rejected run is a gateway that does not answer");
  assert.equal(h.calls.length, 3);
  for (const call of h.calls) {
    assert.deepEqual(call.argv, [OPENSHELL_BINARY, "status"]);
    assert.equal(call.timeoutMs, GATEWAY_STATUS_TIMEOUT_MS);
  }
  assert.equal(h.spawns.length, 0, "the gateway check starts no runner child");
});

void test("OBS-04: an `openshell status` that never exits is bounded by GATEWAY_STATUS_TIMEOUT_MS and reads as a gateway that does not answer", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });
  const h = harness({ probeGate: gate().open });
  let settled = false;
  const answer = driverOf(h)
    .gatewayAnswers()
    .then((answers) => {
      settled = true;
      return answers;
    });
  t.mock.timers.tick(GATEWAY_STATUS_TIMEOUT_MS - 1);
  await nextTurn();
  assert.equal(settled, false, "the hung status must not end before the bound");
  t.mock.timers.tick(1);
  assert.equal(await answer, false);
});

void test("a session id outside the safe set is refused with SCHEMA_INVALID by each runner call, before any runner call", async () => {
  const h = harness();
  const driver = createOpenShellAgentOsDriver(h.options);
  await assertCode(driver.start("../escape"), "SCHEMA_INVALID");
  await assertCode(driver.alive("../escape"), "SCHEMA_INVALID");
  assert.throws(() => driver.runnerExited("../escape"), refusedWith("SCHEMA_INVALID"));
  assert.equal(h.calls.length, 0);
});

void test("a non-positive or non-finite call timeout is refused with RangeError", () => {
  const { options } = harness();
  for (const callTimeoutMs of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
    assert.throws(() => createOpenShellAgentOsDriver({ ...options, callTimeoutMs }), RangeError);
  }
});

void test("the runner argv carries no privileged flag, no mount, and no host socket", async () => {
  const h = harness();
  await driverOf(h).start();
  const argv = h.spawns[0] ?? [];
  for (const forbidden of ["--privileged", "--cap-add", "-v", "--volume", "--mount"]) {
    assert.equal(argv.includes(forbidden), false, `the runner argv must not carry ${forbidden}`);
  }
  assert.equal(
    argv.some((token) => token.includes("podman.sock") || token.includes("docker.sock")),
    false,
  );
});

void test("OBS-04: driverAnswers is true only while a socket accepts a connection at the driver socket path, and runs no OpenShell command", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "realm-driver-probe-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "driver.sock");
  const h = harness({ driverSocketPath: socketPath });
  const driver = driverOf(h);
  assert.equal(await driver.driverAnswers(), false, "no socket at the path is a driver that does not answer");
  const server = createServer();
  t.after(() => {
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  assert.equal(await driver.driverAnswers(), true, "a socket that accepts a connection is a driver that answers");
  assert.equal(h.calls.length, 0, "the driver probe runs no OpenShell command");
});

void test("OBS-04: driverAnswers is false for a path that is not a listening socket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "realm-driver-probe-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const plain = join(dir, "not-a-socket");
  writeFileSync(plain, "");
  assert.equal(await driverOf(harness({ driverSocketPath: plain })).driverAnswers(), false, "a regular file is not a driver");
});

void test("OBS-04: driverAnswers is null when no socket path is configured, and runs no connection or OpenShell command", async () => {
  const h = harness({ noDriverSocket: true });
  assert.equal(await driverOf(h).driverAnswers(), null, "no configured socket is a driver that is not probed, not one that does not answer");
  assert.equal(h.calls.length, 0, "the driver probe runs no OpenShell command");
});

void test("OBS-04: driverAnswers is null for a relative socket path, which is never probed even when it names a listening socket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "realm-driver-probe-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "driver.sock");
  const server = createServer();
  t.after(() => {
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  const relativePath = relative(process.cwd(), socketPath);
  assert.equal(isAbsolute(relativePath), false, "the path under test is relative");
  assert.equal(await driverOf(harness({ driverSocketPath: relativePath })).driverAnswers(), null, "a relative path is not probed");
});

void test("OBS-04: a permission error from the driver socket is no answer, while a refused or absent socket is false", () => {
  assert.equal(answerOfConnectError("EACCES"), null, "a permission error is not evidence that the driver is gone");
  assert.equal(answerOfConnectError("EPERM"), null, "a permission error is not evidence that the driver is gone");
  assert.equal(answerOfConnectError("ECONNREFUSED"), false);
  assert.equal(answerOfConnectError("ENOENT"), false);
  assert.equal(answerOfConnectError(undefined), false, "an error with no code is a failed probe");
});

// The start ticks of a process, read from /proc here and not through the driver's parser: field 22, counted after the last ")".
function startTicksFromProc(pid: number): number {
  const text = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return Number(fields[19]);
}

void test("a spawn writes a runner record whose pgid and start ticks match the live process", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  const pid = childAt(h, 0).pid;
  assert.ok(pid !== undefined, "the runner child has a pid");
  const record = JSON.parse(readFileSync(join(h.stateDir, `${SESSION}.runner.json`), "utf8")) as {
    schema: number;
    pid: number;
    pgid: number;
    startTicks: number;
  };
  assert.equal(record.schema, 1);
  assert.equal(record.pid, pid);
  assert.equal(record.pgid, pid, "the runner leads its own process group");
  assert.equal(record.startTicks, startTicksFromProc(pid));
  await driver.stop();
});

void test("a failed record write kills the runner and fails the spawn", async () => {
  // The state directory is a regular file, so the record cannot be written into it.
  const blockerDir = mkdtempSync(join(tmpdir(), "realm-driver-block-"));
  stateDirs.push(blockerDir);
  const blocker = join(blockerDir, "not-a-directory");
  writeFileSync(blocker, "x");
  const h = harness({ stateDir: blocker });
  await assertCode(driverOf(h).start(), "OPENSHELL_START_FAILED");
  assert.deepEqual(h.steps, ["spawn", "terminate"], "the runner is stopped and no probe runs");
  assert.equal(childAt(h, 0).hasExited(), true);
});

void test("a runner is never spawned without a state directory", async () => {
  const h = harness({ noStateDir: true });
  await assertCode(driverOf(h).start(), "OPENSHELL_START_FAILED");
  assert.deepEqual(h.spawns, [], "no runner child is spawned");
  assert.deepEqual(h.steps, []);
});

void test("gatewayHoldsSandbox is true when the gateway lists the session's sandbox", async () => {
  const h = harness({ lists: [{ exitCode: 0, stdout: `${SANDBOX}\nrealm-other\n` }] });
  assert.equal(await driverOf(h).gatewayHoldsSandbox(SANDBOX), true);
  const listCalls = h.calls.filter((call) => isListCall(call.argv));
  assert.equal(listCalls.length, 1, "the signal reads the gateway's sandbox list once");
  const listCall = listCalls[0];
  assert.ok(listCall !== undefined);
  assert.deepEqual(listCall.argv, [OPENSHELL_BINARY, "sandbox", "list", "--names"], "the signal runs the pinned names listing");
  assert.equal(listCall.timeoutMs, TIMEOUT_MS, "the listing is bounded by the call timeout");
  assert.equal(listCall.captureOutput, true, "the listing captures its output");
  assert.equal(h.spawns.length, 0, "the listing starts no runner child");
});

void test("gatewayHoldsSandbox is false when the listing answers without the sandbox", async () => {
  const h = harness({ lists: [{ exitCode: 0, stdout: "realm-other\n" }] });
  assert.equal(await driverOf(h).gatewayHoldsSandbox(SANDBOX), false);
});

void test("gatewayHoldsSandbox is null when the listing cannot be read, and never throws", async () => {
  const refused = harness({ lists: [{ exitCode: 1, stdout: `${SANDBOX}\n` }] });
  assert.equal(await driverOf(refused).gatewayHoldsSandbox(SANDBOX), null, "a non-zero exit is unreadable even when it names the sandbox");
  const rejected = harness({ lists: ["reject"] });
  assert.equal(await driverOf(rejected).gatewayHoldsSandbox(SANDBOX), null, "a rejected listing is unreadable, never thrown");
});

void test("gatewayHoldsSandbox is null when the listing never answers within the call timeout", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });
  const h = harness({ probeGate: gate().open });
  let settled = false;
  const answer = driverOf(h)
    .gatewayHoldsSandbox(SANDBOX)
    .then((holds) => {
      settled = true;
      return holds;
    });
  t.mock.timers.tick(TIMEOUT_MS - 1);
  await nextTurn();
  assert.equal(settled, false, "the hung listing must not end before the bound");
  t.mock.timers.tick(1);
  assert.equal(await answer, null);
});

void test("healthy paths never read the sandbox listing", async () => {
  const h = harness();
  const driver = driverOf(h);
  await driver.start();
  assert.equal(await driver.alive(), true);
  await driver.stop();
  assert.equal(await driver.gatewayAnswers(), true);
  assert.equal(await driver.driverAnswers(), false, "the absent socket answers false with no OpenShell call");
  assert.deepEqual(
    h.calls.filter((call) => isListCall(call.argv)),
    [],
    "no healthy path runs the sandbox list: the listing is failure-path only",
  );
});
