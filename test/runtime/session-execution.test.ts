import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import { AgentOsSupervisor } from "../../src/runtime/agentos.js";
import { LifecycleController } from "../../src/lifecycle/controller.js";
import { bindWorkspaceUnderPolicy } from "../../src/fs/root.js";
import { SessionStore } from "../../src/session/store.js";
import { createOpenShellAgentOsDriver, DEFAULT_AGENTOS_PROBE_PATH, DEFAULT_AGENTOS_RUNNER_PATH } from "../../src/runtime/agentos-driver.js";
import { IDENTITY_DENIED } from "../../src/lifecycle/refresh-classify.js";
import type { RunnerChild } from "../../src/runtime/agentos-workload.js";
import { renderNetworkPolicies } from "../../src/runtime/egress.js";
import { HARDENING_PROFILE, RUNTIME_ARGV, RUNTIME_BINARY, scratchVolumeNameOf, tmpfsOptionsOf } from "../../src/runtime/hardening.js";
import { LibpodClient } from "../../src/runtime/libpod-client.js";
import { sandboxBindingOf, type SandboxBinding } from "../../src/runtime/driver/sandbox-binding.js";
import { watchdogWorkload } from "../../src/runtime/exec-watchdog.js";
import {
  buildExecArgv,
  buildPolicyDocument,
  GATEWAY_SANDBOX_NAME_MAX_LENGTH,
  OPENSHELL_BINARY,
  OPENSHELL_MANAGED_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_VALUE,
  OPENSHELL_OUTPUT_LIMIT_BYTES,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
  OpenShellRunnerError,
  REALM_SANDBOX_NAME_PREFIX,
  realmSandboxName,
  sessionOfRealmSandbox,
  type OpenShellRunner,
  type OpenShellRunOutcome,
  writePolicyDocument,
} from "../../src/runtime/openshell.js";
import {
  AGENTOS_WORKLOAD_BINARY,
  HardeningFailedError,
  isIdentityDenial,
  runSandboxExec,
  SessionExecution,
  type SessionContainers,
  selectOpenShellEnvironment,
  spawnOpenShellRunner,
  verdictOf,
  type SessionExpectation,
} from "../../src/runtime/session-execution.js";
import { FakeAgentOsDriver } from "../support/fake-agentos.js";
import { FakeContainerStore, FakeLibpod } from "../support/fake-libpod.js";
import { FakeOpenShell } from "../support/fake-openshell.js";
import {
  CONFORMING_PROC_STATUS,
  procStatusOf,
  RUNTIME_KEYCTL_ALLOWED_OCI_CONFIG_TEXT,
  RUNTIME_OCI_CONFIG_TEXT,
} from "./hardening-fixtures.js";
import { OCI_CONFIG_PATH, ociReaderOf, STATIC_DIR } from "./seccomp-fixtures.js";
import { boundedWait, pollUntil, scaledMs } from "../support/timing.js";

const SESSION = "sess-01";
const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.example.com/realm/session@${DIGEST}`;
const WORKLOAD = ["/usr/bin/agent", "--serve"];
const EGRESS = [{ host: "api.example.com", port: 443 }];
// The D-80 flags no argv on the execution path may carry (RT-05). Each is compared as a whole argv element.
const FORBIDDEN_FLAGS = ["--env", "--provider", "--driver-config-json", "--forward", "--expose", "--template", "--auto-providers"];

// The status of a conforming init process: every capability set empty, a seccomp filter in force, no_new_privs set.
const ZERO_STATUS = CONFORMING_PROC_STATUS;

interface Fixture {
  readonly base: string;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly secretRoot: string;
  readonly sandboxStateRoot: string;
  readonly binding: SandboxBinding;
  readonly store: FakeContainerStore;
  readonly libpod: FakeLibpod;
  readonly openshell: FakeOpenShell;
  readonly driver: FakeAgentOsDriver;
  readonly supervisor: AgentOsSupervisor;
  readonly supervisorFor: (sessionId: string) => AgentOsSupervisor;
  readonly exec: SessionExecution;
  // The same libpod and runner with no AgentOS supervisor bound (the AGENTOS_NOT_CONFIGURED paths).
  readonly unbound: SessionExecution;
  // One entry per OpenShell run: the policy document's text when the run starts, or undefined when no
  // document exists yet.
  readonly policyAtRun: (string | undefined)[];
  readonly procStatus: { text: string };
  // The text the injected OCI config reader serves; null makes the file unreadable.
  readonly ociConfig: { text: string | null };
  readonly readOciConfig: (path: string) => string;
}

async function fixture(
  t: TestContext,
  options: {
    readonly rootless?: boolean;
    readonly supervisorCallTimeoutMs?: number;
    readonly egressAllowSource?: () => readonly { readonly host: string; readonly port: number }[];
  } = {},
): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-session-exec-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const workspaceRoot = join(base, "workspace");
  // The workspace is a real directory that the request names.
  mkdirSync(workspaceRoot, { recursive: true });
  const secretRoot = join(base, "secrets");
  const sandboxStateRoot = join(base, "sandboxes");
  const binding = sandboxBindingOf({ workspaceRoot, stateRoot: sandboxStateRoot, secretRoot }, realmSandboxName(SESSION));
  const socketPath = join(base, "podman.sock");
  const store = new FakeContainerStore();
  const libpod = new FakeLibpod({ store, rootless: options.rootless ?? true });
  await libpod.start(socketPath);
  t.after(() => libpod.stop());

  const openshell = new FakeOpenShell(store);
  const policyAtRun: (string | undefined)[] = [];
  const runner: OpenShellRunner = (argv, options) => {
    // Only a create names a policy, so the sandbox list the create makes first is not recorded here.
    if (argv.includes("--policy")) {
      const policy = argv[argv.indexOf("--policy") + 1];
      policyAtRun.push(policy !== undefined && existsSync(policy) ? readFileSync(policy, "utf8") : undefined);
    }
    return openshell.runner(argv, options);
  };
  const driver = new FakeAgentOsDriver(runner);
  // One supervisor per session over the one fake driver, as the daemon builds them. A session names its own supervisor.
  const supervisors = new Map<string, AgentOsSupervisor>();
  const supervisorFor = (sessionId: string): AgentOsSupervisor => {
    let made = supervisors.get(sessionId);
    if (made === undefined) {
      made = new AgentOsSupervisor({
        driver,
        sessionId,
        callTimeoutMs: options.supervisorCallTimeoutMs ?? 1000,
        random: () => 0,
        sleep: () => Promise.resolve(),
        now: () => 0,
      });
      supervisors.set(sessionId, made);
    }
    return made;
  };
  const supervisor = supervisorFor(SESSION);
  const libpodClient = new LibpodClient(socketPath);
  const procStatus = { text: ZERO_STATUS };
  const ociConfig: { text: string | null } = { text: RUNTIME_OCI_CONFIG_TEXT };
  // Serves the conforming OCI config for the container's config path. A null text is an unreadable file.
  const readOciConfig = (path: string): string => {
    if (ociConfig.text === null) {
      throw new Error("EACCES");
    }
    return ociReaderOf(ociConfig.text)(path);
  };
  const exec = new SessionExecution({
    libpod: libpodClient,
    runner,
    agentosFor: (sessionId) => supervisorFor(sessionId),
    config: { image: IMAGE, stateDir },
    secretRoot,
    sandboxStateRoot,
    egressAllow: EGRESS,
    ...(options.egressAllowSource === undefined ? {} : { egressAllowSource: options.egressAllowSource }),
    readProcStatus: () => procStatus.text,
    readOciConfig,
  });
  const unbound = new SessionExecution({
    libpod: libpodClient,
    runner,
    config: { image: IMAGE, stateDir },
    secretRoot,
    sandboxStateRoot,
    egressAllow: EGRESS,
  });
  return {
    base,
    stateDir,
    workspaceRoot,
    secretRoot,
    sandboxStateRoot,
    binding,
    store,
    libpod,
    openshell,
    driver,
    supervisor,
    supervisorFor,
    exec,
    unbound,
    policyAtRun,
    procStatus,
    ociConfig,
    readOciConfig,
  };
}

// The binding of the sandbox a session names, derived the way the driver derives it from the fixture's roots.
function sessionBinding(f: Fixture, sessionId: string): SandboxBinding {
  return sandboxBindingOf(
    { workspaceRoot: f.workspaceRoot, stateRoot: f.sandboxStateRoot, secretRoot: f.secretRoot },
    realmSandboxName(sessionId),
  );
}

// The scratch volume a sandbox mounts (R2): a read-write named volume at the scratch destination, named for the session that the
// sandbox directory carries. The directory is the sandbox's own, so its base name is the realm sandbox name. Podman reports a volume
// mount with its storage source, as the socket-path property requires.
function scratchMountOf(binding: SandboxBinding): Record<string, unknown> {
  const sessionId = sessionOfRealmSandbox(basename(binding.stateDir));
  if (sessionId === undefined) {
    throw new Error(`the sandbox state directory ${binding.stateDir} names no session`);
  }
  const name = scratchVolumeNameOf(sessionId);
  return {
    Type: "volume",
    Name: name,
    Source: `/var/lib/containers/storage/volumes/${name}/_data`,
    Destination: HARDENING_PROFILE.scratchDestination,
    RW: true,
    Options: ["rw", "noexec", "nosuid", "nodev"],
  };
}

// A libpod inspect object that conforms to every D-51 property, with the overrides merged into HostConfig. The mounts are the
// workspace root, the sandbox's own state and channel directories (the three binds the driver creates), and the session's scratch
// volume (R2). The init process is the sandbox runtime. The binding is the sandbox's own: the fixture's SESSION sandbox unless a test
// passes another session's.
function conformingInspect(
  f: Fixture,
  hostOverrides: Readonly<Record<string, unknown>> = {},
  binding: SandboxBinding = f.binding,
): Record<string, unknown> {
  return {
    ImageDigest: DIGEST,
    Path: RUNTIME_BINARY,
    Args: RUNTIME_ARGV.slice(1),
    State: { Running: true, Status: "running", Pid: 4242 },
    StaticDir: STATIC_DIR,
    OCIConfigPath: OCI_CONFIG_PATH,
    Config: { User: HARDENING_PROFILE.workloadUser },
    HostConfig: {
      Privileged: false,
      CapAdd: [],
      SecurityOpt: ["no-new-privileges"],
      ReadonlyRootfs: true,
      Tmpfs: Object.fromEntries(
        [...HARDENING_PROFILE.tmpfs, HARDENING_PROFILE.supervisorCaDestination].map((destination): [string, string] => [destination, tmpfsOptionsOf(destination).join(",")]),
      ),
      PidsLimit: HARDENING_PROFILE.pidsLimit,
      Memory: HARDENING_PROFILE.memoryBytes,
      MemorySwap: HARDENING_PROFILE.memoryBytes,
      NanoCpus: HARDENING_PROFILE.nanoCpus,
      NetworkMode: HARDENING_PROFILE.networkMode,
      Devices: [],
      PidMode: "private",
      IpcMode: "shareable",
      UTSMode: "private",
      CgroupMode: "private",
      UsernsMode: "keep-id:uid=1001,gid=1001",
      ...hostOverrides,
    },
    Mounts: [
      { Type: "bind", Source: f.workspaceRoot, Destination: "/workspace", RW: true },
      { Type: "bind", Source: binding.stateDir, Destination: "/realm-state", RW: false },
      { Type: "bind", Source: binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
      scratchMountOf(binding),
    ],
  };
}

// Scripts the next container inspect (the create-time verification reads it once).
function scriptInspect(f: Fixture, body: Record<string, unknown>): void {
  f.libpod.respondNext("inspectContainer", { status: 200, body: JSON.stringify(body) });
}

async function createSession(f: Fixture, key: string = SESSION): Promise<{ readonly containerId: string }> {
  scriptInspect(f, conformingInspect(f, {}, sessionBinding(f, key)));
  return f.exec.create({ idempotencyKey: key, workspaceRoot: f.workspaceRoot });
}

async function assertCode(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

// Asserts that work rejects with AGENTOS_STOP_FAILED, keeping causeCode as the cause of the failed step.
async function assertStopFailedWithCause(work: Promise<unknown>, causeCode: ErrorCode): Promise<void> {
  await assert.rejects(
    work,
    (error: unknown) => error instanceof RealmError && error.code === "AGENTOS_STOP_FAILED" && error.causeCode === causeCode,
  );
}

void test("CORE-06, RT-03: a second create with the same session reuses the labelled container and runs the OpenShell create once", async (t) => {
  const f = await fixture(t);
  const first = await createSession(f);
  const second = await createSession(f);
  assert.equal(second.containerId, first.containerId);
  assert.equal(f.openshell.callCount(), 1);
  assert.equal(f.store.list().length, 1);
});

void test("a session id whose sandbox name exceeds the gateway limit is refused with SCHEMA_INVALID before any libpod, OpenShell, or policy call", async (t) => {
  const f = await fixture(t);
  const tooLong = "a".repeat(GATEWAY_SANDBOX_NAME_MAX_LENGTH - REALM_SANDBOX_NAME_PREFIX.length + 1);
  assert.equal(tooLong.length, 14);
  await assertCode(f.exec.create({ idempotencyKey: tooLong, workspaceRoot: f.workspaceRoot }), "SCHEMA_INVALID");
  assert.equal(f.libpod.requests().length, 0, "no libpod request is made");
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(existsSync(join(f.stateDir, "runtime")), false, "no policy document is written");
});

void test("a 13-character session id and the daemon's session id pass the sandbox name length check and create", async (t) => {
  const f = await fixture(t);
  for (const key of ["a".repeat(13), "daemon"]) {
    const created = await createSession(f, key);
    assert.ok(created.containerId.length > 0);
  }
  assert.equal(f.openshell.callCount(), 2, "each create runs the OpenShell create");
});

void test("RT-01, RT-03: a failed hardening check destroys the container and throws OPENSHELL_START_FAILED naming the first failed property", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f, { Privileged: true, Memory: 1 }));
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof HardeningFailedError &&
      error.code === "OPENSHELL_START_FAILED" &&
      error.property === "privileged",
  );
  assert.equal(f.store.list().length, 0);
});

void test("RT-01, RT-03: an inspect that cannot be read fails closed, removes the container, and throws OPENSHELL_START_FAILED", async (t) => {
  const f = await fixture(t);
  f.libpod.respondNext("inspectContainer", { status: 500 });
  await assertCode(f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }), "OPENSHELL_START_FAILED");
  assert.equal(f.store.list().length, 0);
});

void test("RT-01, RT-03: an inspect that cannot be read refuses the start and keeps the libpod code as causeCode", async (t) => {
  const f = await fixture(t);
  f.libpod.respondNext("inspectContainer", { status: 500 });
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof RealmError && error.code === "OPENSHELL_START_FAILED" && error.causeCode === "PODMAN_REQUEST_FAILED",
  );
});

void test("RT-01, RT-03: a container that fails hardening and survives its removal refuses with the removal's code as causeCode", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f, { Privileged: true }));
  f.libpod.respondNext("removeContainer", { status: 500 });
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof HardeningFailedError && error.property === "privileged" && error.causeCode === "PODMAN_REQUEST_FAILED",
  );
});

void test("RT-01, D-51: a non-empty bounding set in the host's status fails cap-drop through create, and the container is removed", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f));
  f.procStatus.text = ZERO_STATUS.replace("CapBnd:\t0000000000000000", "CapBnd:\t0000000000000008");
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "cap-drop",
  );
  assert.equal(f.store.list().length, 0, "the container with a non-empty bounding set is removed");
});

void test("phase 9.6: a container whose OCI config denies the keyring syscalls verifies, and the reader is given the path under StaticDir", async (t) => {
  const f = await fixture(t);
  const paths: string[] = [];
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: (sessionId) => f.supervisorFor(sessionId),
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: (path) => {
      paths.push(path);
      return f.readOciConfig(path);
    },
  });
  scriptInspect(f, conformingInspect(f));
  await exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
  assert.deepEqual(paths, [OCI_CONFIG_PATH]);
  assert.equal(f.store.list().length, 1);
});

void test("phase 9.6: a container whose OCI config lets keyctl through fails seccomp-keyring through create, and the container is removed", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f));
  f.ociConfig.text = RUNTIME_KEYCTL_ALLOWED_OCI_CONFIG_TEXT;
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "seccomp-keyring",
  );
  assert.equal(f.store.list().length, 0, "the container whose config allows keyctl is removed");
});

void test("phase 9.6: an unreadable OCI config fails seccomp-keyring through create (fail closed), and the container is removed", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f));
  f.ociConfig.text = null;
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "seccomp-keyring",
  );
  assert.equal(f.store.list().length, 0, "the container whose config cannot be read is removed");
});

void test("RT-03, CORE-06: the policy document is written before the OpenShell create runs", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  assert.equal(f.policyAtRun.length, 1, "one OpenShell run, the create");
  assert.notEqual(f.policyAtRun[0], undefined, "the policy document exists when the create runs");
  const policy = join(f.stateDir, "runtime", `${SESSION}.policy.json`);
  assert.equal(readFileSync(policy, "utf8"), `${JSON.stringify(buildPolicyDocument(EGRESS, AGENTOS_WORKLOAD_BINARY), null, 2)}\n`);
});

void test("RT-05, RT-03: create writes the egress list and the workload binary into the policy the create runs against", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  const written = f.policyAtRun[0];
  assert.ok(written !== undefined, "the policy document exists when the create runs");
  assert.equal(written, `${JSON.stringify(buildPolicyDocument(EGRESS, AGENTOS_WORKLOAD_BINARY), null, 2)}\n`);
  const policy = JSON.parse(written) as { readonly network_policies: unknown };
  assert.deepEqual(
    policy.network_policies,
    renderNetworkPolicies(EGRESS, AGENTOS_WORKLOAD_BINARY, ["/usr/bin/git", "/usr/bin/curl", "/usr/bin/ssh"]),
  );
});

void test("E10: with an egress source a create renders the egress contract in force at create time, not the fixed list", async (t) => {
  const phase = { rules: [{ host: "phase-one.example.com", port: 443 }] };
  const f = await fixture(t, { egressAllowSource: () => phase.rules });
  phase.rules = [{ host: "phase-two.example.com", port: 8443 }];
  await createSession(f);
  assert.equal(
    readFileSync(join(f.stateDir, "runtime", `${SESSION}.policy.json`), "utf8"),
    `${JSON.stringify(buildPolicyDocument(phase.rules, AGENTOS_WORKLOAD_BINARY), null, 2)}\n`,
    "the sandbox carries the contract of the phase in force when it is created",
  );
});

void test("RT-03, CORE-06: a session create runs exactly one sandbox create, named realm-<sessionId>, with no workload command", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  const creates = f.openshell.calls().map((call) => call.argv).filter((argv) => argv[2] === "create");
  assert.equal(creates.length, 1, "exactly one sandbox create");
  const create = creates[0] ?? [];
  assert.equal(create[create.indexOf("--name") + 1], realmSandboxName(SESSION));
  assert.equal(create.includes("--"), false, "the create carries no workload command");
});

void test("RT-05, RT-03: a create for the daemon's session writes only that session's policy document, with the AgentOS workload binary", async (t) => {
  const f = await fixture(t);
  await createSession(f, "daemon");
  const runtimeDir = join(f.stateDir, "runtime");
  assert.deepEqual(readdirSync(runtimeDir), ["daemon.policy.json"]);
  assert.equal(
    readFileSync(join(runtimeDir, "daemon.policy.json"), "utf8"),
    `${JSON.stringify(buildPolicyDocument(EGRESS, AGENTOS_WORKLOAD_BINARY), null, 2)}\n`,
  );
});

void test("RT-04, D-18: a session start runs the AgentOS runner as an exec child in the session's sandbox, and starts only after its probe exits 0", async (t) => {
  const f = await fixture(t);
  const spawned: (readonly string[])[] = [];
  const child = sleepingRunner(t);
  // The runner records of this test go to a directory of its own, removed when the test ends.
  const runnerStateDir = mkdtempSync(join(tmpdir(), "realm-runner-state-"));
  t.after(() => {
    rmSync(runnerStateDir, { recursive: true, force: true });
  });
  const driver = createOpenShellAgentOsDriver({
    runner: f.openshell.runner,
    spawnRunner: (argv) => {
      spawned.push([...argv]);
      return child;
    },
    startTimeoutMs: 10_000,
    callTimeoutMs: 1000,
    driverSocketPath: "/nonexistent-realm-driver/driver.sock",
    stateDir: runnerStateDir,
    probeIntervalMs: 1,
  });
  const supervisor = new AgentOsSupervisor({ driver, sessionId: SESSION, callTimeoutMs: 10_000, random: () => 0, sleep: () => Promise.resolve(), now: () => 0 });
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: () => supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  const { containerId } = await createWith(f, exec);
  // The first probe finds the runner not yet up and the second finds it up, so the start must wait for the second.
  f.openshell.next({ output: { exitCode: 1 } }, { output: { exitCode: 0 } });
  await exec.start(containerId, realmSandboxName(SESSION));
  assert.deepEqual(spawned, [buildExecArgv(SESSION, ["node", DEFAULT_AGENTOS_RUNNER_PATH])]);
  const probes = f.openshell.calls().map((call) => call.argv).filter((argv) => argv[2] === "exec");
  const probeArgv = buildExecArgv(SESSION, ["node", DEFAULT_AGENTOS_PROBE_PATH]);
  assert.deepEqual(probes, [probeArgv, probeArgv]);
});

void test("RT-05: an invalid egress allowlist throws SCHEMA_INVALID at construction, before any OpenShell run, container, policy write or libpod request", async (t) => {
  const f = await fixture(t);
  const invalid: readonly unknown[] = [
    [{ host: "*.example.com", port: 443 }],
    [{ host: "localhost", port: 443 }],
    "api.example.com:443",
  ];
  for (const egressAllow of invalid) {
    assert.throws(
      () =>
        new SessionExecution({
          libpod: new LibpodClient(join(f.base, "podman.sock")),
          runner: f.openshell.runner,
          agentosFor: () => f.supervisor,
          config: { image: IMAGE, stateDir: f.stateDir },
          sandboxStateRoot: f.sandboxStateRoot,
          egressAllow,
        }),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  }
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(f.store.list().length, 0, "no container is created");
  assert.equal(existsSync(join(f.stateDir, "runtime")), false, "no policy document is written");
  assert.equal(f.libpod.requests().length, 0, "the libpod client receives no request");
});

void test("RT-05, D-80: no argv the execution path spawns, for create or exec, carries a forbidden flag", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  f.openshell.next({ output: { exitCode: 0 } });
  await runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1000);
  const spawned = f.openshell.calls();
  assert.deepEqual(spawned.map((call) => call.argv[2]), ["create", "exec"]);
  for (const call of spawned) {
    for (const flag of FORBIDDEN_FLAGS) {
      assert.equal(call.argv.includes(flag), false, `${flag} is absent from the ${String(call.argv[2])} argv`);
    }
  }
});

void test("RT-03, RT-04: start refuses a container that is not running and starts AgentOS only through the supervisor", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.store.setRunning(containerId, false);
  await assertCode(f.exec.start(containerId, realmSandboxName(SESSION)), "OPENSHELL_START_FAILED");
  assert.deepEqual(f.driver.calls(), ["create"], "the refused start made no AgentOS call beyond the create");

  f.store.setRunning(containerId, true);
  await f.exec.start(containerId, realmSandboxName(SESSION));
  assert.equal(f.driver.callCount("start"), 1);
  assert.equal(f.openshell.callCount(), 1);
});

void test("RT-01, RT-04: probe is healthy only when the container runs and AgentOS reports alive", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy", "AgentOS was never started");
  await f.exec.start(containerId, realmSandboxName(SESSION));
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "healthy");
  f.store.setRunning(containerId, false);
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy", "a stopped container is never healthy");
  assert.equal(await f.exec.probe("missing-container", realmSandboxName(SESSION)), "unhealthy");
});

void test("RT-01, RT-04: a probe whose inspect cannot be read rejects with the libpod code instead of reporting unhealthy", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.start(containerId, realmSandboxName(SESSION));
  f.libpod.respondNext("inspectContainer", { status: 500 });
  await assertCode(f.exec.probe(containerId, realmSandboxName(SESSION)), "PODMAN_REQUEST_FAILED");
});

void test("RT-04, D-59: a runner that exits while the session is active makes probe fail with AGENTOS_CRASH_LOOP, and the runner is not restarted", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.start(containerId, realmSandboxName(SESSION));
  f.driver.exitRunner();
  await assertCode(f.exec.probe(containerId, realmSandboxName(SESSION)), "AGENTOS_CRASH_LOOP");
  assert.equal(f.driver.callCount("start"), 1, "the supervisor does not restart the runner");
});

void test("OBS-04: a runner that exits while the OpenShell gateway does not answer makes probe fail with OPENSHELL_GATEWAY_LOST, and the runner is not restarted", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.start(containerId, realmSandboxName(SESSION));
  f.driver.exitRunner();
  f.driver.gatewayDown();
  await assertCode(f.exec.probe(containerId, realmSandboxName(SESSION)), "OPENSHELL_GATEWAY_LOST");
  assert.equal(f.driver.callCount("start"), 1, "the supervisor does not restart the runner");
});
void test("probe of a container libpod no longer reports stays unhealthy when the gateway still lists the sandbox", async (t) => {
  const f = await fixture(t);
  const sandbox = realmSandboxName(SESSION);
  const { containerId } = await createSession(f);
  // The container is gone out of band (the gateway-delete shape): libpod no
  // longer reports it, but the gateway still holds the sandbox identity, so
  // the probe keeps today's unhealthy result.
  f.store.remove(containerId);
  assert.equal(await f.exec.probe(containerId, sandbox), "unhealthy");
  // The supervisor was never consulted: the create is the only AgentOS call.
  assert.deepEqual(f.driver.calls(), ["create"]);
});

void test("probe of a container libpod no longer reports throws the identity-denial class when the gateway no longer lists the sandbox", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  // A sandbox the gateway never held: the listing answers without the name.
  const sandbox = realmSandboxName("sess-99");
  await assert.rejects(
    f.exec.probe("missing-container", sandbox),
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "REALM_NOT_ACTIVE" &&
      (error.causeCode as string | undefined) === IDENTITY_DENIED,
  );
  assert.deepEqual(f.driver.calls(), ["create"]);
});

// A probe-only SessionExecution over the fixture's libpod server whose gateway
// list leg is scripted: list runs resolve from answer, and any other run is a
// test failure. listCalls records every list run, pinning the failure-path-only
// rule: healthy ticks run none.
function scriptedProbeExec(
  f: Fixture,
  listCalls: { readonly argv: readonly string[] }[],
  answer: () => Promise<OpenShellRunOutcome>,
  gatewayIdentityTimeoutMs = 10_000,
): SessionExecution {
  const runner: OpenShellRunner = (argv) => {
    if (argv[2] === "list") {
      listCalls.push({ argv: [...argv] });
      return answer();
    }
    throw new Error(`unexpected OpenShell run outside the list leg: ${argv.join(" ")}`);
  };
  return new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner,
    agentosFor: (sessionId) => f.supervisorFor(sessionId),
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    gatewayIdentityTimeoutMs,
  });
}

// Asserts the probe rejects with the identity-denial class: REALM_NOT_ACTIVE
// with the shared denial cause, which the controller records through
// enterError for the refresh dispatch.
async function assertIdentityDenied(work: Promise<unknown>): Promise<void> {
  await assert.rejects(
    work,
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "REALM_NOT_ACTIVE" &&
      (error.causeCode as string | undefined) === IDENTITY_DENIED,
  );
}

void test("probe of a gone container throws the identity-denial class when the listing rejects", async (t) => {
  const f = await fixture(t);
  const listCalls: { readonly argv: readonly string[] }[] = [];
  const exec = scriptedProbeExec(f, listCalls, () => Promise.reject(new Error("spawn openshell ENOENT")));
  await assertIdentityDenied(exec.probe("missing-container", realmSandboxName("sess-99")));
  assert.deepEqual(
    listCalls.map((call) => call.argv),
    [[OPENSHELL_BINARY, "sandbox", "list", "--names"]],
  );
});

void test("probe of a gone container throws the identity-denial class when the listing exits non-zero", async (t) => {
  const f = await fixture(t);
  const listCalls: { readonly argv: readonly string[] }[] = [];
  const exec = scriptedProbeExec(f, listCalls, () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "lost" }));
  await assertIdentityDenied(exec.probe("missing-container", realmSandboxName("sess-99")));
  assert.equal(listCalls.length, 1);
});

void test("probe of a gone container bounds the listing: a hang reads as a denied identity", async (t) => {
  const f = await fixture(t);
  const listCalls: { readonly argv: readonly string[] }[] = [];
  const exec = scriptedProbeExec(
    f,
    listCalls,
    () => new Promise<OpenShellRunOutcome>(() => undefined),
    50,
  );
  await assertIdentityDenied(exec.probe("missing-container", realmSandboxName("sess-99")));
  assert.equal(listCalls.length, 1);
});

void test("a healthy probe runs no gateway list call", async (t) => {
  const f = await fixture(t);
  const listCalls: { readonly argv: readonly string[] }[] = [];
  const exec = scriptedProbeExec(f, listCalls, () =>
    Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
  );
  // A present, running container whose runner answers alive.
  f.store.add({ id: "probe-container", labels: {}, running: true });
  writePolicyDocument(f.stateDir, "sess-healthy", EGRESS, "/usr/bin/agent");
  await f.supervisorFor("sess-healthy").start();
  assert.equal(await exec.probe("probe-container", realmSandboxName("sess-healthy")), "healthy");
  assert.deepEqual(listCalls, [], "a healthy tick runs no gateway call");
});

void test("a stopped-but-present container stays unhealthy with no gateway list call", async (t) => {
  const f = await fixture(t);
  const listCalls: { readonly argv: readonly string[] }[] = [];
  const exec = scriptedProbeExec(f, listCalls, () =>
    Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
  );
  f.store.add({ id: "probe-container", labels: {}, running: true });
  f.store.setRunning("probe-container", false);
  assert.equal(await exec.probe("probe-container", realmSandboxName("sess-healthy")), "unhealthy");
  assert.deepEqual(listCalls, [], "only a container libpod no longer reports is asked of the gateway");
});

void test("RT-01, RT-03: a reused container whose inspect does not conform is verified on the reuse path, removed, and refused", async (t) => {
  const f = await fixture(t);
  await createSession(f);
  scriptInspect(f, conformingInspect(f, { Privileged: true }));
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof HardeningFailedError && error.code === "OPENSHELL_START_FAILED" && error.property === "privileged",
  );
  assert.equal(f.store.list().length, 0, "the non-conforming reused container is removed");
  assert.equal(
    f.openshell.calls().filter((call) => call.argv[2] === "create").length,
    1,
    "the reuse path runs no second OpenShell create",
  );
});

void test("RT-01, D-51: a state directory mounted read-write fails the mounts property through create, and the container is removed", async (t) => {
  const f = await fixture(t);
  const inspect = conformingInspect(f);
  inspect.Mounts = [
    { Type: "bind", Source: f.workspaceRoot, Destination: "/workspace", RW: true },
    { Type: "bind", Source: f.binding.stateDir, Destination: "/realm-state", RW: true },
    { Type: "bind", Source: f.binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
    scratchMountOf(f.binding),
  ];
  scriptInspect(f, inspect);
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "mounts",
  );
  assert.equal(f.store.list().length, 0, "the container with a read-write state mount is removed");
});

void test("C2: a container mounted at the realm state root instead of the sandbox's own state directory fails the mounts property, and is removed", async (t) => {
  const f = await fixture(t);
  const inspect = conformingInspect(f);
  inspect.Mounts = [
    { Type: "bind", Source: f.workspaceRoot, Destination: "/workspace", RW: true },
    { Type: "bind", Source: f.stateDir, Destination: "/realm-state", RW: false },
    { Type: "bind", Source: f.binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
    scratchMountOf(f.binding),
  ];
  scriptInspect(f, inspect);
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "mounts",
  );
  assert.equal(f.store.list().length, 0, "the container with the realm state root mounted is removed");
});

void test("C2: a container with no channel mount fails the mounts property, and is removed", async (t) => {
  const f = await fixture(t);
  const inspect = conformingInspect(f);
  inspect.Mounts = [
    { Type: "bind", Source: f.workspaceRoot, Destination: "/workspace", RW: true },
    { Type: "bind", Source: f.binding.stateDir, Destination: "/realm-state", RW: false },
    scratchMountOf(f.binding),
  ];
  scriptInspect(f, inspect);
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) => error instanceof HardeningFailedError && error.property === "mounts",
  );
  assert.equal(f.store.list().length, 0, "the container with no channel mount is removed");
});

// Zero libpod calls: an unstarted LibpodClient socket throws a non-SCHEMA_INVALID error, which assertCode rejects.
void test("C2: a create with no secret root, or a relative one, is refused with SCHEMA_INVALID before any libpod or OpenShell call", async (t) => {
  const f = await fixture(t);
  const libpod = new LibpodClient(join(f.base, "podman.sock"));
  for (const secretRoot of [undefined, "relative/secrets"]) {
    const exec = new SessionExecution({
      libpod,
      runner: f.openshell.runner,
      agentosFor: (sessionId) => f.supervisorFor(sessionId),
      config: { image: IMAGE, stateDir: f.stateDir },
      egressAllow: EGRESS,
      sandboxStateRoot: f.sandboxStateRoot,
      ...(secretRoot === undefined ? {} : { secretRoot }),
    });
    await assertCode(exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }), "SCHEMA_INVALID");
  }
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(f.store.list().length, 0, "no container is created");
  assert.equal(existsSync(join(f.stateDir, "runtime")), false, "no policy document is written");
});

void test("C2: a create whose requested workspaceRoot is relative is refused with SCHEMA_INVALID before any libpod or OpenShell call", async (t) => {
  const f = await fixture(t);
  for (const workspaceRoot of ["relative/workspace"]) {
    await assertCode(f.exec.create({ idempotencyKey: SESSION, workspaceRoot }), "SCHEMA_INVALID");
  }
  assert.equal(f.libpod.requests().length, 0, "no libpod request is made");
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(f.store.list().length, 0, "no container is created");
  assert.equal(existsSync(join(f.stateDir, "runtime")), false, "no policy document is written");
});

void test("C2: a create with no sandbox state root, or a relative one, is refused with SCHEMA_INVALID before any libpod, OpenShell, or policy-file call", async (t) => {
  const f = await fixture(t);
  const libpod = new LibpodClient(join(f.base, "podman.sock"));
  for (const sandboxStateRoot of [undefined, "relative/sandboxes"]) {
    const exec = new SessionExecution({
      libpod,
      runner: f.openshell.runner,
      agentosFor: (sessionId) => f.supervisorFor(sessionId),
      config: { image: IMAGE, stateDir: f.stateDir },
      secretRoot: f.secretRoot,
      egressAllow: EGRESS,
      ...(sandboxStateRoot === undefined ? {} : { sandboxStateRoot }),
    });
    await assertCode(exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }), "SCHEMA_INVALID");
  }
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(existsSync(join(f.stateDir, "runtime")), false, "no policy document is written");
});

void test("C2: the session's sandbox binding names the driver's per-sandbox state directory, so a container mounted there verifies", async (t) => {
  const f = await fixture(t);
  const driver = sandboxBindingOf(
    { workspaceRoot: f.workspaceRoot, stateRoot: f.sandboxStateRoot, secretRoot: f.secretRoot },
    realmSandboxName(SESSION),
  );
  scriptInspect(f, conformingInspect(f, {}, driver));
  await f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
  assert.equal(f.store.list().length, 1, "the container mounted at the driver's state directory is kept");
});

void test("C2: a create whose workspaceRoot differs from another session's pinned directory is not refused by the session, and binds the request's root", async (t) => {
  const f = await fixture(t);
  const requestRoot = join(f.base, "other-project");
  mkdirSync(requestRoot);
  // The session binds the request's root, so the inspect must mount that directory. The fixture's pinned directory is not the request's root.
  const binding = sandboxBindingOf(
    { workspaceRoot: requestRoot, stateRoot: f.sandboxStateRoot, secretRoot: f.secretRoot },
    realmSandboxName(SESSION),
  );
  scriptInspect(f, {
    ...conformingInspect(f, {}, binding),
    Mounts: [
      { Type: "bind", Source: requestRoot, Destination: "/workspace", RW: true },
      { Type: "bind", Source: binding.stateDir, Destination: "/realm-state", RW: false },
      { Type: "bind", Source: binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
      scratchMountOf(binding),
    ],
  });
  await f.exec.create({ idempotencyKey: SESSION, workspaceRoot: requestRoot });
  assert.equal(f.store.list().length, 1, "the container mounted at the request's root is kept");
});

void test("C2: a create whose requested workspace does not exist is refused with POLICY_DENIED before any libpod call", async (t) => {
  const f = await fixture(t);
  await assertCode(f.exec.create({ idempotencyKey: SESSION, workspaceRoot: join(f.base, "missing") }), "POLICY_DENIED");
  assert.equal(f.libpod.requests().length, 0, "no libpod request is made");
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
});

void test("C2: a create whose workspaceRoot is the realpath of the pinned directory is accepted and verifies a container mounted at it", async (t) => {
  const f = await fixture(t);
  scriptInspect(f, conformingInspect(f, {}, sessionBinding(f, SESSION)));
  await f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
  assert.equal(f.store.list().length, 1, "the conforming container is kept");
});

void test("C2: a container mounted at a directory other than the request's root fails the mounts property through create with OPENSHELL_START_FAILED, and is removed", async (t) => {
  const f = await fixture(t);
  const mountedRoot = join(f.base, "other-mount");
  mkdirSync(mountedRoot);
  const binding = sessionBinding(f, SESSION);
  scriptInspect(f, {
    ...conformingInspect(f, {}, binding),
    Mounts: [
      { Type: "bind", Source: mountedRoot, Destination: "/workspace", RW: true },
      { Type: "bind", Source: binding.stateDir, Destination: "/realm-state", RW: false },
      { Type: "bind", Source: binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
      scratchMountOf(binding),
    ],
  });
  await assert.rejects(
    f.exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof HardeningFailedError && error.code === "OPENSHELL_START_FAILED" && error.property === "mounts",
  );
  assert.equal(f.store.list().length, 0, "the container mounted at another directory is removed");
});

void test("RT-01, D-51: a libpod that reports rootless false fails the rootless property through create, and the container is removed", async (t) => {
  const f = await fixture(t, { rootless: false });
  await assert.rejects(
    createSession(f),
    (error: unknown) =>
      error instanceof HardeningFailedError && error.code === "OPENSHELL_START_FAILED" && error.property === "rootless",
  );
  assert.equal(f.store.list().length, 0, "the container of a rootless-false engine is removed");
});
void test("RT-01: with the REALM_ALLOW_ROOTFUL_PODMAN opt-in, a libpod that reports rootless false still creates and the container is kept", async (t) => {
  const f = await fixture(t, { rootless: false });
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: () => f.supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
    allowRootfulPodman: true,
  });
  const { containerId } = await createWith(f, exec);
  assert.equal(typeof containerId, "string");
  assert.equal(f.store.list().length, 1, "the container of a rootless-false engine is kept under the opt-in");
  assert.equal(f.store.get(containerId)?.running, true);
});

void test("RT-03: stop stops the container, destroy removes it, and a repeated stop or destroy leaves the store unchanged", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId)?.running, false);
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId)?.running, false, "a repeated stop keeps the container stopped");
  await f.exec.destroy(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId), undefined);
  const removals = routeCount(f, "removeContainer");
  await f.exec.destroy(containerId, realmSandboxName(SESSION));
  assert.equal(routeCount(f, "removeContainer"), removals + 1, "a repeated destroy still sends its remove request");
  assert.equal(f.store.list().length, 0, "a repeated destroy leaves the store empty");
  const stops = routeCount(f, "stopContainer");
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  assert.equal(routeCount(f, "stopContainer"), stops, "a stop of a removed container sends no stop request");
});

void test("F2: a stop or destroy that names no realm sandbox, absent or not realm-prefixed, is refused with AGENTOS_STOP_FAILED, and no libpod, OpenShell, or AgentOS call is made", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  const libpodRequests = f.libpod.requests().length;
  const openshellRuns = f.openshell.callCount();
  // The absent case passes no name on purpose, so the untyped caller the guard exists for is what runs here.
  const unnamed = undefined as unknown as string;
  for (const sandbox of [unnamed, "other-sandbox"]) {
    await assertCode(f.exec.stop(containerId, sandbox), "AGENTOS_STOP_FAILED");
    await assertCode(f.exec.destroy(containerId, sandbox), "AGENTOS_STOP_FAILED");
  }
  assert.equal(f.libpod.requests().length, libpodRequests, "no libpod request is sent");
  assert.equal(f.openshell.callCount(), openshellRuns, "no OpenShell run starts");
  assert.deepEqual(f.driver.calls(), ["create"], "no AgentOS call is made beyond the create before the loop");
  assert.equal(f.store.get(containerId)?.running, true, "the container is left running");
});

void test("F5: an AgentOS step that timed out with no code and a container step that failed with a libpod code reports that libpod code", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = new SessionExecution({
    libpod: armed.libpod,
    runner: f.openshell.runner,
    agentosFor: () => f.supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    stopDeadlineMs: 20,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  const { containerId } = await createWith(f, exec);
  // The AgentOS stop never settles, so its step times out with no cause code. The container step then fails with a libpod code.
  f.supervisor.stop = () => new Promise<void>(() => undefined);
  armed.arm("stopContainer");
  await assertStopFailedWithCause(exec.stop(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
});

void test("RT-03, RT-01: a stop whose AgentOS stop throws still stops the container, then reports AGENTOS_STOP_FAILED", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.supervisor.stop = () => Promise.reject(new Error("scripted supervisor socket gone"));
  await assertCode(f.exec.stop(containerId, realmSandboxName(SESSION)), "AGENTOS_STOP_FAILED");
  assert.equal(f.store.get(containerId)?.running, false, "the container is stopped although the AgentOS stop failed");
});

void test("RT-03, RT-01: a failed AgentOS stop keeps the supervisor's catalogue code as the causeCode of AGENTOS_STOP_FAILED", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.supervisor.stop = () => Promise.reject(new RealmError("AGENTOS_CRASH_LOOP"));
  await assert.rejects(
    f.exec.stop(containerId, realmSandboxName(SESSION)),
    (error: unknown) =>
      error instanceof RealmError && error.code === "AGENTOS_STOP_FAILED" && error.causeCode === "AGENTOS_CRASH_LOOP",
  );
});

void test("RT-03, RT-01: a failed AgentOS stop that carries its own cause keeps that cause, not the primary AGENTOS_STOP_FAILED, as the causeCode", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.supervisor.stop = () => Promise.reject(makeRealmError("AGENTOS_STOP_FAILED", "OPENSHELL_GATEWAY_LOST"));
  await assertStopFailedWithCause(f.exec.stop(containerId, realmSandboxName(SESSION)), "OPENSHELL_GATEWAY_LOST");
});

void test("RT-03, RT-04, RT-01: destroy stops AgentOS while the container still exists, and removes the container even when that stop throws", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.start(containerId, realmSandboxName(SESSION));
  const seen: boolean[] = [];
  const stopAgentOs = f.supervisor.stop.bind(f.supervisor);
  f.supervisor.stop = async () => {
    seen.push(f.store.get(containerId) !== undefined);
    await stopAgentOs();
  };
  await f.exec.destroy(containerId, realmSandboxName(SESSION));
  assert.equal(f.driver.callCount("stop"), 1, "destroy stops the AgentOS driver");
  assert.deepEqual(seen, [true], "AgentOS stops while the container still exists");
  assert.equal(f.store.get(containerId), undefined, "the container is removed after AgentOS stops");

  const second = await createSession(f, "sess-02");
  f.supervisorFor("sess-02").stop = () => Promise.reject(new Error("scripted supervisor socket gone"));
  await assertCode(f.exec.destroy(second.containerId, realmSandboxName("sess-02")), "AGENTOS_STOP_FAILED");
  assert.equal(f.store.get(second.containerId), undefined, "the container is removed even though the AgentOS stop failed");
});

void test("RT-04, D-47: without an AgentOS supervisor, create, start, and probe each refuse with AGENTOS_NOT_CONFIGURED before any libpod request, OpenShell run, or policy write", async (t) => {
  const f = await fixture(t);
  await assertCode(f.unbound.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }), "AGENTOS_NOT_CONFIGURED");
  await assertCode(f.unbound.start("sandbox-container", realmSandboxName(SESSION)), "AGENTOS_NOT_CONFIGURED");
  await assertCode(f.unbound.probe("sandbox-container", realmSandboxName(SESSION)), "AGENTOS_NOT_CONFIGURED");
  assert.deepEqual(f.libpod.requests(), [], "no libpod request is sent");
  assert.equal(f.openshell.callCount(), 0, "no OpenShell run starts");
  assert.equal(existsSync(f.stateDir), false, "no policy document is written");
  assert.equal(f.store.list().length, 0, "no container is created");
});

void test("RT-03, D-47: without an AgentOS supervisor, stop stops the container and resolves, and destroy removes it, with no AgentOS call", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.unbound.stop(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId)?.running, false, "the container is stopped");
  await f.unbound.destroy(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId), undefined, "the container is removed");
  assert.deepEqual(f.driver.calls(), ["create"], "the only AgentOS call is the create that ran before the unbound stop");
});

function routeCount(f: Fixture, route: string): number {
  return f.libpod.requests().filter((request) => request.route === route).length;
}

void test("AUD-02, D-67: the OpenShell environment names only PATH, HOME and XDG_RUNTIME_DIR from the supplied source", () => {
  assert.deepEqual(
    selectOpenShellEnvironment({
      PATH: "/usr/bin:/bin",
      HOME: "/home/realm",
      XDG_RUNTIME_DIR: undefined,
      REALM_SECRET_TOKEN: "must-not-pass",
    }),
    { PATH: "/usr/bin:/bin", HOME: "/home/realm" },
  );
});

void test("RT-03: the OpenShell runner starts argv[0] without a shell and gives the child only the supplied environment", async () => {
  const runner = spawnOpenShellRunner({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", MARKER: "minimal" });
  // node's coverage mode (npm run test:coverage) forwards NODE_V8_COVERAGE into every child process, so that one
  // variable is not part of what the runner supplied; every other variable must be exactly MARKER and PATH.
  const outcome = await runner(
    [
      process.execPath,
      "-e",
      "process.exit(Object.keys(process.env).filter((key) => key !== 'NODE_V8_COVERAGE').sort().join(',') === 'MARKER,PATH' ? 0 : 3)",
    ],
    { timeoutMs: 10_000 },
  );
  assert.equal(outcome.exitCode, 0);
});

void test("RT-03: the OpenShell runner kills the process and the helpers it forked when timeoutMs expires, then rejects", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-runner-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const pidFile = join(dir, "pids");
  const runner = spawnOpenShellRunner({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", PID_FILE: pidFile });
  // The child forks a helper that stays in the child's process group, then both wait forever. The child
  // writes both pids on one newline-terminated line, so a reader never sees a partial write.
  const script = [
    "const fs = require('node:fs');",
    "const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "fs.writeFileSync(process.env.PID_FILE, process.pid + ' ' + helper.pid + '\\n');",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  // Attached at once, so a rejection before the pids are read is never unhandled.
  const outcome = runner([process.execPath, "-e", script], { timeoutMs: scaledMs(2000) }).then(
    () => "resolved",
    (error: unknown) => error,
  );
  const [childText, helperText] = (await waitForFile(pidFile, 5000)).trim().split(" ");
  assert.ok((await outcome) instanceof Error, "a runner that misses its budget must reject");
  assert.equal(await waitUntilGone(Number(childText), 3000), true, "the child must be killed at timeoutMs");
  assert.equal(await waitUntilGone(Number(helperText), 3000), true, "a helper the child forked must be killed with it");
});

void test("RT-03: the OpenShell runner rejects a binary that cannot start, and the rejection does not echo the path", async () => {
  const runner = spawnOpenShellRunner({ PATH: "/usr/bin:/bin" });
  const missing = "/nonexistent/realm-openshell-binary";
  const error = await runner([missing, "sandbox"], { timeoutMs: 5000 }).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof Error);
  assert.equal(error.message.includes(missing), false);
});

void test("RT-03: when the OpenShell runner cannot signal the child's process group, it rejects as failed, not as a clean timeout", async (t) => {
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
  const bound = scaledMs(200);
  const error = await nodeRunner()([process.execPath, "-e", `setTimeout(() => {}, ${String(Math.max(10_000, bound * 50))})`], { timeoutMs: bound }).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof OpenShellRunnerError);
  assert.equal(error.kind, "failed");
});

// The production runner with the minimal environment, for children that are plain node scripts.
function nodeRunner(): OpenShellRunner {
  return spawnOpenShellRunner({ PATH: process.env["PATH"] ?? "/usr/bin:/bin" });
}

void test("TOOL-03: exec spawns the pinned exec argv with output capture on and returns the runner outcome as it is", async (t) => {
  const f = await fixture(t);
  f.openshell.next({ output: { exitCode: 0, stdout: "hello", stderr: "warn", truncated: false } });
  const outcome = await runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500);
  assert.deepEqual(outcome, { exitCode: 0, stdout: "hello", stderr: "warn", truncated: false });
  const [call] = f.openshell.calls();
  assert.deepEqual(call?.argv, buildExecArgv(SESSION, watchdogWorkload(WORKLOAD, 1500)));
  const exec = call.argv.slice(call.argv.indexOf("--") + 1);
  assert.deepEqual([exec[0], exec[1], exec[3], exec[4]], ["/usr/bin/bash", "-c", "realm-exec-wd", "2"]);
  assert.deepEqual(exec.slice(5), ["/usr/bin/agent", "--serve"]);
  assert.equal(call.captureOutput, true);
  assert.equal(call.timeoutMs, 1500);
  assert.equal(f.store.list().length, 0, "exec creates no container");
});

void test("TOOL-03: a non-zero remote exit code is a successful call carrying exitCode, not an error", async (t) => {
  const f = await fixture(t);
  f.openshell.next({ output: { exitCode: 7, stdout: "partial", stderr: "", truncated: false } });
  const outcome = await runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500);
  assert.equal(outcome.exitCode, 7);
  assert.equal(outcome.stdout, "partial");
});

void test("TOOL-03: a non-zero exec whose stderr carries the identity-denial class maps to REALM_NOT_ACTIVE with IDENTITY_DENIED as its cause", async (t) => {
  for (const stderr of [
    "gateway error: unknown_identity for sandbox realm-sess-01",
    "sandbox-removed: realm-sess-01 is no longer known",
  ]) {
    const f = await fixture(t);
    f.openshell.next({ output: { exitCode: 1, stdout: "", stderr, truncated: false } });
    await assert.rejects(
      runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500),
      (error: unknown) =>
        error instanceof RealmError &&
        error.code === "REALM_NOT_ACTIVE" &&
        (error.causeCode as string | undefined) === IDENTITY_DENIED &&
        !error.message.includes("unknown_identity") &&
        !error.message.includes("sandbox-removed"),
    );
  }
});

void test("TOOL-03: a non-zero exec without the denial class stays a successful call, and an exit 0 that mentions the class stays a success", async (t) => {
  const failed = await fixture(t);
  failed.openshell.next({ output: { exitCode: 7, stdout: "partial", stderr: "boom: something failed", truncated: false } });
  const carried = await runSandboxExec(failed.openshell.runner, SESSION, WORKLOAD, 1500);
  assert.equal(carried.exitCode, 7);
  assert.equal(carried.stdout, "partial");
  const clean = await fixture(t);
  clean.openshell.next({
    output: { exitCode: 0, stdout: "unknown_identity is not a word this workload fears", stderr: "", truncated: false },
  });
  const outcome = await runSandboxExec(clean.openshell.runner, SESSION, WORKLOAD, 1500);
  assert.equal(outcome.exitCode, 0);
});

void test("isIdentityDenial matches only the gateway/sandbox denial signatures", () => {
  assert.equal(isIdentityDenial("unknown_identity"), true);
  assert.equal(isIdentityDenial("sandbox-removed"), true);
  assert.equal(isIdentityDenial("gateway error: unknown_identity for sandbox realm-x"), true);
  assert.equal(isIdentityDenial(undefined), false);
  assert.equal(isIdentityDenial(""), false);
  assert.equal(isIdentityDenial("unknown identity"), false);
  assert.equal(isIdentityDenial("sandbox removed"), false);
  assert.equal(isIdentityDenial("connection refused"), false);
});

void test("TOOL-03: a runner rejection during exec maps to REALM_NOT_ACTIVE, and the error carries no child text", async (t) => {
  const f = await fixture(t);
  f.openshell.next("reject-failed");
  await assertCode(runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500), "REALM_NOT_ACTIVE");
  f.openshell.next("reject");
  await assert.rejects(
    runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500),
    (error: unknown) => error instanceof RealmError && error.code === "REALM_NOT_ACTIVE" && !error.message.includes("ENOENT"),
  );
});

void test("TOOL-03: a deadline expiry during exec maps to TOOL_TIMEOUT", async (t) => {
  const f = await fixture(t);
  f.openshell.next("reject-timed-out");
  await assertCode(runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 1500), "TOOL_TIMEOUT");
});

void test("TOOL-03: exec refuses a non-positive timeout before any OpenShell run starts", async (t) => {
  const f = await fixture(t);
  await assertCode(runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, 0), "SCHEMA_INVALID");
  await assertCode(runSandboxExec(f.openshell.runner, SESSION, WORKLOAD, -5), "SCHEMA_INVALID");
  assert.equal(f.openshell.callCount(), 0);
});

// A runner that records its argv and, when it runs, moves a fake monotonic clock and then settles as the step says.
function clockedExec(elapsedMs: number, settle: "resolve" | "timed-out" | "failed", exitCode = 0): {
  readonly runner: OpenShellRunner;
  readonly now: () => number;
  readonly runs: string[][];
} {
  let clock = 1000;
  const runs: string[][] = [];
  const runner: OpenShellRunner = (argv) => {
    runs.push([...argv]);
    clock += elapsedMs;
    return settle === "resolve" ? Promise.resolve({ exitCode, stdout: "", stderr: "", truncated: false }) : Promise.reject(new OpenShellRunnerError(settle));
  };
  return { runner, now: () => clock, runs };
}

void test("EXEC-02: the shell-form workload is wrapped, with its shell elements verbatim after the duration", async () => {
  const exec = clockedExec(10, "resolve");
  await runSandboxExec(exec.runner, SESSION, ["/bin/sh", "-c", "echo hi; sleep 1"], 28000, exec.now);
  assert.deepEqual(exec.runs, [[...buildExecArgv(SESSION, watchdogWorkload(["/bin/sh", "-c", "echo hi; sleep 1"], 28000))]]);
  assert.deepEqual(exec.runs[0]?.slice(-5), ["realm-exec-wd", "28.5", "/bin/sh", "-c", "echo hi; sleep 1"]);
});

void test("EXEC-03, D-39-04: a run that resolves at the deadline is TOOL_TIMEOUT whatever its exit code", async () => {
  for (const exitCode of [0, 124, 137]) {
    const exec = clockedExec(28000, "resolve", exitCode);
    await assertCode(runSandboxExec(exec.runner, SESSION, WORKLOAD, 28000, exec.now), "TOOL_TIMEOUT");
  }
});

void test("EXEC-03, D-39-04: a run that resolves one millisecond before the deadline keeps its exit code, 124 and 137 included", async () => {
  for (const exitCode of [0, 7, 124, 137]) {
    const exec = clockedExec(27999, "resolve", exitCode);
    const outcome = await runSandboxExec(exec.runner, SESSION, WORKLOAD, 28000, exec.now);
    assert.equal(outcome.exitCode, exitCode);
  }
});

void test("EXEC-03: a rejected timed-out run is TOOL_TIMEOUT and a rejected failed run is REALM_NOT_ACTIVE, as before the watchdog", async () => {
  await assertCode(runSandboxExec(clockedExec(28000, "timed-out").runner, SESSION, WORKLOAD, 28000), "TOOL_TIMEOUT");
  await assertCode(runSandboxExec(clockedExec(5, "failed").runner, SESSION, WORKLOAD, 28000), "REALM_NOT_ACTIVE");
});

void test("TOOL-03: captured output is bounded at 262144 bytes per stream, and truncated is set when a stream is cut", async () => {
  const outcome = await nodeRunner()(
    [process.execPath, "-e", "process.stdout.write(Buffer.alloc(300000, 97)); process.stderr.write('bbbbb');"],
    { timeoutMs: 10_000, captureOutput: true },
  );
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdout, "a".repeat(OPENSHELL_OUTPUT_LIMIT_BYTES));
  assert.equal(outcome.stderr, "bbbbb");
  assert.equal(outcome.truncated, true);
});

void test("TOOL-03: captured output below the bound is returned whole with truncated false, and a non-zero exit is an outcome", async () => {
  const outcome = await nodeRunner()(
    [process.execPath, "-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);"],
    { timeoutMs: 10_000, captureOutput: true },
  );
  assert.deepEqual(outcome, { exitCode: 3, stdout: "out", stderr: "err", truncated: false });
});

void test("TOOL-03: without captureOutput the runner outcome carries the exit code only, so the create path keeps its output out", async () => {
  const outcome = await nodeRunner()([process.execPath, "-e", "process.stdout.write('quiet');"], { timeoutMs: 10_000 });
  assert.deepEqual(outcome, { exitCode: 0 });
});

void test("TOOL-03: a capturing run that misses timeoutMs has its process and forked helper killed, and rejects as a timed-out OpenShellRunnerError", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-runner-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const pidFile = join(dir, "pids");
  const runner = spawnOpenShellRunner({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", PID_FILE: pidFile });
  const script = [
    "const fs = require('node:fs');",
    "const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "fs.writeFileSync(process.env.PID_FILE, process.pid + ' ' + helper.pid + '\\n');",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  // Attached at once, so a rejection before the pids are read is never unhandled.
  const outcome = runner([process.execPath, "-e", script], { timeoutMs: scaledMs(2000), captureOutput: true }).then(
    () => "resolved",
    (error: unknown) => error,
  );
  const [childText, helperText] = (await waitForFile(pidFile, 5000)).trim().split(" ");
  const error = await outcome;
  assert.ok(error instanceof OpenShellRunnerError, "a run that misses its budget rejects with OpenShellRunnerError");
  assert.equal(error.kind, "timed-out");
  assert.equal(await waitUntilGone(Number(childText), 3000), true, "the child must be killed at timeoutMs");
  assert.equal(await waitUntilGone(Number(helperText), 3000), true, "a helper the child forked must be killed with it");
});

// Real time on purpose: the child is an operating-system process, and no fake clock can advance
// it. These helpers poll the pid file and the process table until the runner's kill is observed.
async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  let text = "";
  try {
    await pollUntil(
      () => {
        if (!existsSync(path)) {
          return false;
        }
        text = readFileSync(path, "utf8");
        return text.endsWith("\n");
      },
      "the child to write its pids",
      { timeoutMs },
    );
  } catch {
    throw new Error("the child never wrote its pids");
  }
  return text;
}

// True once the process has exited. A killed process whose parent has not reaped it is a zombie, and
// kill(pid, 0) still succeeds for a zombie, so on Linux its state is read from /proc.
function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  return procState(pid) === "Z";
}

// The one-letter state field of /proc/<pid>/stat, or undefined where /proc is not available.
function procState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const afterName = stat.lastIndexOf(")") + 2;
    return stat.slice(afterName, afterName + 1);
  } catch {
    return undefined;
  }
}

async function waitUntilGone(pid: number, timeoutMs: number): Promise<boolean> {
  try {
    await pollUntil(() => hasExited(pid), `process ${String(pid)} to exit`, { timeoutMs });
    return true;
  } catch {
    return false;
  }
}

// The argv of every sandbox delete the session made through its OpenShell runner, in order.
function sandboxDeletes(f: Fixture): (readonly string[])[] {
  return f.openshell
    .calls()
    .map((call) => call.argv)
    .filter((argv) => argv[2] === "delete");
}

void test("B2: stop deletes the session's realm sandbox, and a repeated stop makes no second delete call", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("SPE-52840: two concurrent stops of one sandbox make one delete call and both resolve", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  const sandbox = realmSandboxName(SESSION);
  const results = await Promise.allSettled([f.exec.stop(containerId, sandbox), f.exec.stop(containerId, sandbox)]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled"]);
  assert.equal(sandboxDeletes(f).length, 1, "the second stop sees the recorded delete and makes no second call");
});

void test("B2: destroy deletes the session's realm sandbox the caller names, before the container goes", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  await f.exec.destroy(containerId, realmSandboxName(SESSION));
  assert.equal(f.store.get(containerId), undefined, "the container is removed");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("B2: a failed sandbox delete is reported as AGENTOS_STOP_FAILED, the container is still stopped, and the next stop retries the delete", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.openshell.next("exit-1");
  await assertCode(f.exec.stop(containerId, realmSandboxName(SESSION)), "AGENTOS_STOP_FAILED");
  assert.equal(f.store.get(containerId)?.running, false, "the container is stopped although the delete failed");
  await f.exec.stop(containerId, realmSandboxName(SESSION));
  assert.equal(sandboxDeletes(f).length, 2, "the next stop retries the delete");
});

void test("N5: a driver stop that outlives the stop budget is reported as AGENTOS_STOP_FAILED, never as success, and the container is still stopped", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  const budgeted = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: () => f.supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    stopDeadlineMs: 20,
  });
  // A driver stop that never settles: the stop budget is the only thing that ends the step.
  f.supervisor.stop = () => new Promise<void>(() => undefined);
  // The stop must reject with the catalogue reason. Resolving would report success while the sandbox delete is outstanding.
  await assert.rejects(
    budgeted.stop(containerId, realmSandboxName(SESSION)),
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "AGENTOS_STOP_FAILED" &&
      error.reason === makeRealmError("AGENTOS_STOP_FAILED").reason,
  );
  assert.equal(f.store.get(containerId)?.running, false, "the container is stopped although the budget ran out");
});

// A promise the test releases by hand, to hold an OpenShell create in flight.
function gate(): { readonly open: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => {
    release = () => {
      resolve();
    };
  });
  return { open, release };
}

// A libpod surface that delegates to the fixture's client. Once arm(step) is called, every later call to that step rejects
// with a libpod error, so one step fails after the create has recorded the sandbox name.
type ArmableStep = "inspectContainer" | "stopContainer" | "removeContainer";

function armableLibpod(f: Fixture): { readonly libpod: SessionContainers; readonly arm: (step: ArmableStep) => void } {
  const client = new LibpodClient(join(f.base, "podman.sock"));
  let armed: ArmableStep | undefined;
  const failIf = (step: ArmableStep): Promise<never> | undefined =>
    armed === step ? Promise.reject(makeRealmError("PODMAN_MACHINE_DOWN")) : undefined;
  const libpod: SessionContainers = {
    info: client.info.bind(client),
    listContainersByLabel: client.listContainersByLabel.bind(client),
    inspectContainer: (id) => failIf("inspectContainer") ?? client.inspectContainer(id),
    stopContainer: (id, timeoutMs) => failIf("stopContainer") ?? client.stopContainer(id, timeoutMs),
    removeContainer: (id, options) => failIf("removeContainer") ?? client.removeContainer(id, options),
  };
  return {
    libpod,
    arm: (step) => {
      armed = step;
    },
  };
}

// An AgentOS supervisor whose driver runs the sandbox create through the given runner, so a test that holds the runner holds
// the create too.
function supervisorThrough(runner: OpenShellRunner): AgentOsSupervisor {
  return new AgentOsSupervisor({
    driver: new FakeAgentOsDriver(runner),
    sessionId: SESSION,
    callTimeoutMs: 1000,
    random: () => 0,
    sleep: () => Promise.resolve(),
    now: () => 0,
  });
}

// A SessionExecution over the fixture's config, with the given libpod surface and runner. The runner runs the sandbox
// create (through the driver) and the sandbox delete.
function sessionExecWith(f: Fixture, libpod: SessionContainers, runner: OpenShellRunner = f.openshell.runner): SessionExecution {
  const supervisor = supervisorThrough(runner);
  return new SessionExecution({
    libpod,
    runner,
    agentosFor: () => supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
}

// Creates the session's container through the given instance, so that instance holds the sandbox name it will delete.
async function createWith(f: Fixture, exec: SessionExecution): Promise<{ readonly containerId: string }> {
  scriptInspect(f, conformingInspect(f));
  return exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
}

void test("B-1: a libpod error in stop does not skip the session sandbox delete, and the stop reports AGENTOS_STOP_FAILED with that libpod code", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = sessionExecWith(f, armed.libpod);
  const { containerId } = await createWith(f, exec);
  armed.arm("stopContainer");
  await assertStopFailedWithCause(exec.stop(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("B-1: a libpod error in destroy does not skip the session sandbox delete, and the destroy reports AGENTOS_STOP_FAILED with that libpod code", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = sessionExecWith(f, armed.libpod);
  const { containerId } = await createWith(f, exec);
  armed.arm("removeContainer");
  await assertStopFailedWithCause(exec.destroy(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("B-1: inspectContainer rejects in stop; the sandbox delete still runs, and the stop reports AGENTOS_STOP_FAILED with the libpod code", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = sessionExecWith(f, armed.libpod);
  const { containerId } = await createWith(f, exec);
  armed.arm("inspectContainer");
  await assertStopFailedWithCause(exec.stop(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("B-1: inspectContainer rejects in destroy; the sandbox delete still runs, and the stop reports AGENTOS_STOP_FAILED with the libpod code", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = sessionExecWith(f, armed.libpod);
  const { containerId } = await createWith(f, exec);
  armed.arm("inspectContainer");
  await assertStopFailedWithCause(exec.destroy(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("F5: a failed sandbox delete in the same stop as a failed libpod stop reports AGENTOS_STOP_FAILED, with the libpod code as its cause", async (t) => {
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = sessionExecWith(f, armed.libpod);
  const { containerId } = await createWith(f, exec);
  armed.arm("stopContainer");
  f.openshell.next("exit-1");
  await assertStopFailedWithCause(exec.stop(containerId, realmSandboxName(SESSION)), "PODMAN_MACHINE_DOWN");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]], "the delete was attempted");
});

void test("F4: a create whose OpenShell run succeeds and whose label lookup then fails deletes the sandbox it made, and refuses with the lookup's cause", async (t) => {
  const f = await fixture(t);
  const client = new LibpodClient(join(f.base, "podman.sock"));
  let lookups = 0;
  // The first two label lookups are the create's checks for an outdated and for an existing container. The third is the poll
  // after the OpenShell create, and it fails with a non-transient libpod error.
  const libpod: SessionContainers = {
    info: client.info.bind(client),
    inspectContainer: client.inspectContainer.bind(client),
    stopContainer: client.stopContainer.bind(client),
    removeContainer: client.removeContainer.bind(client),
    listContainersByLabel: (key, value) => {
      lookups += 1;
      return lookups <= 2 ? client.listContainersByLabel(key, value) : Promise.reject(makeRealmError("SCHEMA_INVALID"));
    },
  };
  const exec = sessionExecWith(f, libpod);
  await assert.rejects(
    exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot }),
    (error: unknown) =>
      error instanceof RealmError && error.code === "OPENSHELL_START_FAILED" && error.causeCode === "SCHEMA_INVALID",
  );
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("B-3: a stop whose wait for an in-flight create outlasts its deadline reports AGENTOS_STOP_FAILED with the catalogue reason, and still deletes the named sandbox", async (t) => {
  const f = await fixture(t);
  const name = realmSandboxName(SESSION);
  const hold = gate();
  const heldRunner: OpenShellRunner = (argv, options) =>
    argv[2] === "create" ? hold.open.then(() => f.openshell.runner(argv, options)) : f.openshell.runner(argv, options);
  const supervisor = supervisorThrough(heldRunner);
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: heldRunner,
    agentosFor: () => supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    stopDeadlineMs: 20,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  // The create registers before its first await, so the stop below already sees it in flight.
  const created = exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
  await assert.rejects(
    exec.stop(name, name),
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "AGENTOS_STOP_FAILED" &&
      error.reason === makeRealmError("AGENTOS_STOP_FAILED").reason,
  );
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", name]]);
  // Queued only after the stop: the stop's own inspect would otherwise consume it. The create's verification reads it after release.
  scriptInspect(f, conformingInspect(f));
  hold.release();
  await created.catch(() => undefined);
  // The late create deleted nothing before it finished: it deletes the sandbox it made and removes its container, then throws.
  assert.deepEqual(
    sandboxDeletes(f),
    [
      [OPENSHELL_BINARY, "sandbox", "delete", name],
      [OPENSHELL_BINARY, "sandbox", "delete", name],
    ],
    "the late sandbox is deleted once its create finishes",
  );
  assert.equal(f.store.list().filter((container) => container.running).length, 0, "the late container is removed");
  // The late sandbox is already gone, so the second stop succeeds with no third delete.
  await exec.stop(name, name);
  assert.equal(sandboxDeletes(f).length, 2, "the second stop makes no third delete");
});

void test("B-2: a destroy whose sandbox delete fails keeps the name owed, so a second destroy after the container is gone deletes the sandbox", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  f.openshell.next("exit-1");
  await assertCode(f.exec.destroy(containerId, realmSandboxName(SESSION)), "AGENTOS_STOP_FAILED");
  assert.equal(f.store.get(containerId), undefined, "the container is removed although the delete failed");
  await f.exec.destroy(containerId, realmSandboxName(SESSION));
  assert.deepEqual(sandboxDeletes(f), [
    [OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)],
    [OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)],
  ]);
});

void test("B-2: destroy of an already-removed container whose id is the realm sandbox name deletes the sandbox", async (t) => {
  const f = await fixture(t);
  const name = realmSandboxName(SESSION);
  await f.exec.destroy(name, name);
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", name]]);
});

void test("B-3: a stop during a session create waits for the create, deletes the sandbox it produced, and the create is not reported as active", async (t) => {
  const f = await fixture(t);
  const name = realmSandboxName(SESSION);
  const hold = gate();
  const heldRunner: OpenShellRunner = (argv, options) =>
    argv[2] === "create" ? hold.open.then(() => f.openshell.runner(argv, options)) : f.openshell.runner(argv, options);
  const exec = sessionExecWith(f, new LibpodClient(join(f.base, "podman.sock")), heldRunner);
  // The container the create produces is inspected by its own create, before the stop can act on it.
  scriptInspect(f, conformingInspect(f));
  const created = exec.create({ idempotencyKey: SESSION, workspaceRoot: f.workspaceRoot });
  // The stop names the sandbox, because the container id does not exist until the create returns.
  const stopped = exec.stop(name, name);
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
  assert.equal(stopSettled, false, "the stop waits for the create it names");
  hold.release();
  await assert.rejects(created, (error: unknown) => error instanceof RealmError && error.code === "OPENSHELL_START_FAILED");
  await stopped;
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", name]]);
  assert.equal(f.store.list().filter((container) => container.running).length, 0, "no container is left running");
});

void test("RT-04, D-28: the startup budget covers the runner start on the session path: a start that outruns it gives STARTUP_BUDGET_EXCEEDED and the session is in error", async (t) => {
  // The clock is frozen, so the controller's deadline checks never trip: the create phase (fake libpod server,
  // policy-file writes, verifier) cannot use up the startup budget however loaded the host is. The budget then
  // bounds only the hanging runner start, as a real timer that starts when the controller awaits it. The
  // supervisor's own call budget (15000 ms) is far longer than the controller's (2000 ms), so the controller,
  // not the supervisor, reports the expiry. t.mock restores the real clock when the test ends.
  t.mock.method(performance, "now", () => 1_000_000);
  const f = await fixture(t, { supervisorCallTimeoutMs: 15_000 });
  mkdirSync(f.workspaceRoot, { recursive: true });
  // The runner start hangs, so the controller's startup budget ends the wait.
  f.driver.script("start", "hang");
  scriptInspect(f, conformingInspect(f));
  const controller = new LifecycleController({
    sessionId: SESSION,
    policy: {
      mode: "advisory",
      workspaceRoots: [f.workspaceRoot],
      credentialAllow: [],
      egressAllow: [],
      shellEnabled: false,
      startupBudgetMs: 2000,
      toolQueueMs: 2000,
    },
    pinnedRoot: bindWorkspaceUnderPolicy([f.workspaceRoot], f.workspaceRoot),
    store: new SessionStore(f.stateDir),
    exec: f.exec,
    clock: () => new Date("2026-10-21T09:30:00.000Z"),
  });
  const snapshot = await controller.create(f.workspaceRoot);
  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "STARTUP_BUDGET_EXCEEDED");
  assert.equal(f.driver.callCount("start"), 1, "the runner start was issued and never answered");
});

void test("RT-03, RT-04, D-18: a session named s1 gets its own sandbox: create, runner exec, probe exec and delete all name realm-s1, and realm-daemon is never named", async (t) => {
  const f = await fixture(t);
  const name = realmSandboxName("s1");
  const spawned: (readonly string[])[] = [];
  const child = sleepingRunner(t);
  // The runner records of this test go to a directory of its own, removed when the test ends.
  const runnerStateDir = mkdtempSync(join(tmpdir(), "realm-runner-state-"));
  t.after(() => {
    rmSync(runnerStateDir, { recursive: true, force: true });
  });
  const driver = createOpenShellAgentOsDriver({
    runner: f.openshell.runner,
    spawnRunner: (argv) => {
      spawned.push([...argv]);
      return child;
    },
    startTimeoutMs: 10_000,
    callTimeoutMs: 1000,
    driverSocketPath: "/nonexistent-realm-driver/driver.sock",
    stateDir: runnerStateDir,
    probeIntervalMs: 1,
  });
  // One supervisor per session, the same object for the same session on every call.
  const supervisors = new Map<string, AgentOsSupervisor>();
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: (sessionId) => {
      let supervisor = supervisors.get(sessionId);
      if (supervisor === undefined) {
        supervisor = new AgentOsSupervisor({
          driver,
          sessionId,
          callTimeoutMs: 10_000,
          random: () => 0,
          sleep: () => Promise.resolve(),
          now: () => 0,
        });
        supervisors.set(sessionId, supervisor);
      }
      return supervisor;
    },
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  scriptInspect(f, conformingInspect(f, {}, sessionBinding(f, "s1")));
  const { containerId } = await exec.create({ idempotencyKey: "s1", workspaceRoot: f.workspaceRoot });
  // The start's readiness probe and the probe's liveness check each answer exit 0.
  f.openshell.next({ output: { exitCode: 0 } }, { output: { exitCode: 0 } });
  await exec.start(containerId, name);
  assert.equal(await exec.probe(containerId, name), "healthy");
  await exec.stop(containerId, name);

  const argvs = f.openshell.calls().map((call) => call.argv);
  const creates = argvs.filter((argv) => argv[2] === "create");
  const execs = argvs.filter((argv) => argv[2] === "exec");
  const deletes = argvs.filter((argv) => argv[2] === "delete");
  assert.equal(creates.length, 1, "one sandbox create");
  assert.equal(creates[0]?.[creates[0].indexOf("--name") + 1], name);
  assert.deepEqual(
    execs.map((argv) => argv[argv.indexOf("--name") + 1]),
    [name, name],
    "the runner's readiness probe and the probe's liveness check both name realm-s1",
  );
  assert.deepEqual(deletes, [[OPENSHELL_BINARY, "sandbox", "delete", name]]);
  assert.deepEqual(spawned, [buildExecArgv("s1", ["node", DEFAULT_AGENTOS_RUNNER_PATH])]);
  const everyName = [...argvs, ...spawned].flat();
  assert.equal(everyName.includes("realm-daemon"), false, "no argv names the daemon's sandbox");
  assert.equal(everyName.some((token) => token.startsWith("realm-daemon")), false);
});

// ---- Adoption verdict (Phase 19, D19-1) ---------------------------------------------------------------------------------

// The container id a session's record names in these tests. The verdict compares it with the inspect's Id.
const ADOPTED_CONTAINER = "adopted-container-01";

// What the verdict checks a container against: the session, the record's container id, the binding its mounts derive from,
// and the host readers, which the conforming fixtures serve.
function expectationOf(f: Fixture, sessionId: string, status = ZERO_STATUS): SessionExpectation {
  return {
    sessionId,
    containerId: ADOPTED_CONTAINER,
    binding: { image: IMAGE, rootless: true, ...sessionBinding(f, sessionId), sessionId },
    readOciConfig: ociReaderOf(RUNTIME_OCI_CONFIG_TEXT),
    readProcStatus: () => status,
  };
}

// A libpod inspect of a session's sandbox container that the verdict accepts: the container id, the realm sandbox name in the
// container name, both OpenShell labels, running, and every conformance property. Each shape field replaces its value.
interface AdoptableShape {
  readonly id?: string;
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly running?: boolean;
  readonly hostOverrides?: Readonly<Record<string, unknown>>;
}

function adoptableInspect(f: Fixture, sessionId: string, shape: AdoptableShape = {}): Record<string, unknown> {
  const sandbox = realmSandboxName(sessionId);
  return {
    ...conformingInspect(f, shape.hostOverrides ?? {}, sessionBinding(f, sessionId)),
    Id: shape.id ?? ADOPTED_CONTAINER,
    Name: shape.name ?? sandbox,
    State: { Running: shape.running ?? true, Status: "running", Pid: 4242 },
    Config: {
      User: HARDENING_PROFILE.workloadUser,
      Labels: shape.labels ?? {
        [OPENSHELL_MANAGED_LABEL_KEY]: OPENSHELL_MANAGED_LABEL_VALUE,
        [OPENSHELL_SANDBOX_NAME_LABEL_KEY]: sandbox,
      },
    },
  };
}

void test("D19-1: the adoption verdict accepts a container that carries every identity and conformance property", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(verdictOf(adoptableInspect(f, SESSION), expectationOf(f, SESSION)), { ok: true });
});

void test("D19-1: the adoption verdict accepts the container name with the leading slash libpod may add", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, { name: `/${realmSandboxName(SESSION)}` });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), { ok: true });
});

void test("D19-1: the adoption verdict refuses a container that is absent, with the container id property", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(verdictOf(null, expectationOf(f, SESSION)), {
    ok: false,
    property: "container-id",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container whose id is not the record's container id", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, { id: "some-other-container" });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "container-id",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container whose name is not the session's realm sandbox name", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, { name: "realm-another-session" });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "sandbox-name",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container without the OpenShell managed label", async (t) => {
  const f = await fixture(t);
  const sandbox = realmSandboxName(SESSION);
  const inspect = adoptableInspect(f, SESSION, {
    labels: { [OPENSHELL_MANAGED_LABEL_KEY]: "false", [OPENSHELL_SANDBOX_NAME_LABEL_KEY]: sandbox },
  });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "managed-label",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container whose sandbox-name label is not the session's realm sandbox name", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, {
    labels: { [OPENSHELL_MANAGED_LABEL_KEY]: OPENSHELL_MANAGED_LABEL_VALUE, [OPENSHELL_SANDBOX_NAME_LABEL_KEY]: "realm-other" },
  });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "sandbox-name-label",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container that is not running", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(verdictOf(adoptableInspect(f, SESSION, { running: false }), expectationOf(f, SESSION)), {
    ok: false,
    property: "running",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container that fails one hardening check, with that property", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, { hostOverrides: { Privileged: true } });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "privileged",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict refuses a container that holds a capability in its live init process", async (t) => {
  const f = await fixture(t);
  const status = procStatusOf({ CapEff: "0000000000000001" });
  assert.deepEqual(verdictOf(adoptableInspect(f, SESSION), expectationOf(f, SESSION, status)), {
    ok: false,
    property: "cap-drop",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

void test("D19-1: the adoption verdict checks identity before conformance, so the first failure is the identity one", async (t) => {
  const f = await fixture(t);
  const inspect = adoptableInspect(f, SESSION, { id: "some-other-container", hostOverrides: { Privileged: true } });
  assert.deepEqual(verdictOf(inspect, expectationOf(f, SESSION)), {
    ok: false,
    property: "container-id",
    causeCode: "OPENSHELL_START_FAILED",
  });
});

// A runner stand-in for the driver fixtures: a sleeping process that leads its own process group, as the production spawn
// makes the runner, so the record the driver writes names a live leader. The test kills the group when it ends and waits for
// the process to exit, so nothing outlives the test.
function sleepingRunner(t: TestContext): RunnerChild {
  const proc = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => {
      resolve();
    });
    proc.once("error", () => {
      resolve();
    });
  });
  const killGroup = (): void => {
    if (proc.pid !== undefined) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    }
  };
  t.after(async () => {
    killGroup();
    await boundedWait(exited, "the runner stand-in exits", 5000);
  });
  return {
    pid: proc.pid,
    hasExited: () => proc.exitCode !== null || proc.signalCode !== null,
    exited,
    terminate: async () => {
      killGroup();
      await boundedWait(exited, "the runner stand-in exits", 5000);
      return undefined;
    },
  };
}

void test("a sandbox outside the egress ceiling whose stop fails is removed and deleted by the probe", async (t) => {
  let granted = [{ host: "granted.example.com", port: 443 }];
  const f = await fixture(t);
  const armed = armableLibpod(f);
  const exec = new SessionExecution({
    libpod: armed.libpod,
    runner: f.openshell.runner,
    agentosFor: () => f.supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    egressAllowSource: () => [...EGRESS, ...granted],
    egressCeiling: () => [...EGRESS, ...granted],
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  const { containerId } = await createWith(f, exec);

  granted = [];
  armed.arm("stopContainer");
  assert.equal(await exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy");
  assert.equal(f.store.list().length, 0, "the probe removed the container it could not stop");
  assert.deepEqual(sandboxDeletes(f), [[OPENSHELL_BINARY, "sandbox", "delete", realmSandboxName(SESSION)]]);
});

void test("a running sandbox created with an egress destination outside the ceiling is refused at start, stopped by the probe, and replaced by the next create", async (t) => {
  let granted = [{ host: "granted.example.com", port: 443 }];
  const f = await fixture(t);
  const exec = new SessionExecution({
    libpod: new LibpodClient(join(f.base, "podman.sock")),
    runner: f.openshell.runner,
    agentosFor: () => f.supervisor,
    config: { image: IMAGE, stateDir: f.stateDir },
    secretRoot: f.secretRoot,
    sandboxStateRoot: f.sandboxStateRoot,
    egressAllow: EGRESS,
    egressAllowSource: () => [...EGRESS, ...granted],
    egressCeiling: () => [...EGRESS, ...granted],
    readProcStatus: () => f.procStatus.text,
    readOciConfig: f.readOciConfig,
  });
  const { containerId } = await createWith(f, exec);
  await exec.start(containerId, realmSandboxName(SESSION));
  assert.equal(await exec.probe(containerId, realmSandboxName(SESSION)), "healthy");

  granted = [];
  await assertCode(exec.start(containerId, realmSandboxName(SESSION)), "OPENSHELL_START_FAILED");
  assert.equal(await exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy");
  assert.equal(f.store.list()[0]?.running, false, "the probe stopped the container");

  const replaced = await createWith(f, exec);
  assert.notEqual(replaced.containerId, containerId);
  assert.equal(f.store.list().length, 1);
});

void test("a running sandbox whose policy document does not parse is refused at start, stopped by the probe, and replaced by the next create", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  writeFileSync(join(f.stateDir, "runtime", `${SESSION}.policy.json`), "{");

  await assertCode(f.exec.start(containerId, realmSandboxName(SESSION)), "OPENSHELL_START_FAILED");
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy");
  assert.equal(f.store.get(containerId)?.running, false, "the probe stopped the container");

  const replaced = await createSession(f);
  assert.notEqual(replaced.containerId, containerId);
  assert.equal(f.store.list().length, 1);
});

void test("a running sandbox whose policy document cannot be read is refused at start and stopped by the probe", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  const document = join(f.stateDir, "runtime", `${SESSION}.policy.json`);
  rmSync(document);
  mkdirSync(document);

  await assertCode(f.exec.start(containerId, realmSandboxName(SESSION)), "OPENSHELL_START_FAILED");
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy");
  assert.equal(f.store.get(containerId)?.running, false, "the probe stopped the container");
});

void test("a running sandbox whose policy document is missing is refused at start, stopped by the probe, and replaced by the next create", async (t) => {
  const f = await fixture(t);
  const { containerId } = await createSession(f);
  rmSync(join(f.stateDir, "runtime", `${SESSION}.policy.json`));

  await assertCode(f.exec.start(containerId, realmSandboxName(SESSION)), "OPENSHELL_START_FAILED");
  assert.equal(await f.exec.probe(containerId, realmSandboxName(SESSION)), "unhealthy");
  assert.equal(f.store.get(containerId)?.running, false, "the probe stopped the container");

  const replaced = await createSession(f);
  assert.notEqual(replaced.containerId, containerId);
  assert.equal(f.store.list().length, 1);
});

void test("an outdated sandbox whose delete fails is replaced only when the gateway no longer holds it", async (t) => {
  let extra: { host: string; port: number }[] = [];
  const f = await fixture(t, { egressAllowSource: () => [...EGRESS, ...extra] });
  const { containerId } = await createSession(f);
  extra = [{ host: "added.example.com", port: 443 }];

  f.openshell.next("exit-1");
  await assertCode(createSession(f), "AGENTOS_STOP_FAILED");
  assert.notEqual(f.store.get(containerId), undefined, "the container stays while the gateway holds the sandbox");

  // The gateway drops the name and the container is left behind, as after a partial earlier failure.
  await f.openshell.runner(["openshell", "sandbox", "delete", realmSandboxName(SESSION)], { timeoutMs: 1000 });
  f.openshell.next("exit-1");
  const replaced = await createSession(f);
  assert.notEqual(replaced.containerId, containerId);
  assert.equal(f.store.get(containerId), undefined, "the leftover container is removed");
});
