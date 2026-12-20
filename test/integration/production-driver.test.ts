// Gated live suite for the production stack (PRD-TST-02, PRD-TST-03).
//
// It runs the real stack under the realm account (the realm CLI, the daemon it spawns, the OpenShell gateway, the realm compute
// driver and rootless Podman 5.x) and verifies by behaviour what an operator would otherwise check by hand: the sandbox's
// identity and confinement, its filesystem and device policy, the keyring seccomp rules, the AgentOS probe, file movement in and
// out, egress, recovery after a daemon crash, the MCP exec and file tools through `realm mcp`, and a clean teardown.
//
// Gate. The whole file skips, with a reason that names the FIRST missing prerequisite, unless all of these hold:
//   1. REALM_LIVE_PRODUCTION=1. An explicit operator opt-in; the test never sets it.
//   2. Podman 5.x on PATH.
//   3. REALM_LIVE_IMAGE: the digest-pinned image the running driver was given.
//   4. REALM_LIVE_DRIVER_CONFIG: absolute path of the config.json the running driver reads. The roots come from that file.
//      A stale REALM_DRIVER_*_ROOT variable is ignored.
//   5. REALM_DRIVER_SOCKET: absolute path of the compute driver's socket, the one the daemon's driver probe connects to.
//   6. A rootless Podman API socket under XDG_RUNTIME_DIR.
//   7. The openshell CLI on PATH.
//   8. The built CLI at dist/src/cli/main.js, next to the compiled tests (npm run build).
// A default npm test therefore skips every scenario below (seventeen in all: default policy, immediate cycle, egress allowlist, wrong
// image digest, crash recovery, MCP exec, the MCP exec timeout, the AgentOS runner exit, the daemon-side startup budget, a stopped gateway,
// two projects, a verifier-failed stand-in, a scratch file, the scratch volume's identity, a snapshot round trip, a driver restart and a
// stopped checkpoint round trip) and reports each as skipped. The driver restart also needs REALM_LIVE_DRIVER_UNIT, the systemd user unit
// of the running compute driver; without it that one scenario skips and names the variable.
//
// Preconditions the suite cannot check and the operator must provide:
//   - The gateway and the compute driver run under the realm account with the same image and roots the variables above name.
//   - The openshell CLI has the realm gateway registered as its default (the CLI receives only PATH, HOME and XDG_RUNTIME_DIR).
//   - The pinned workspace root is empty, no other live sandbox holds it, and the account's Podman holds no other container.
//
// Removal scope. The suite creates and removes only the sandboxes of the projects it brings up, each named from its own canonical path, and its own temporary directories. Each
// scenario builds its own XDG config home with realm/config.json and a policy.json, and runs the CLI through execFile on the
// current node binary with an explicit environment: PATH, HOME and XDG_RUNTIME_DIR from the test's own environment, the
// scenario's XDG_CONFIG_HOME, the three driver roots and REALM_DRIVER_SOCKET. Every scenario runs `realm down` in its cleanup, even on failure, and
// then waits (bounded at 90 s) for zero containers and zero sandboxes of the names it used, no directory of those names under the secret and
// sandbox-state roots, and an empty pinned workspace. The scenarios share one pinned root, so they run one after another.
// Files the suite may leave in the pinned workspace are named in WORKSPACE_FILES below; cleanup removes exactly those names.
// The only host process it ever signals is the one daemon the crash scenario's own `realm up` started: the process whose whole
// command is the current node binary and the compiled daemon entry, owned by the current uid, SIGKILLed only when exactly one
// such process exists. The runner-exit scenario signals only the AgentOS runner inside its own sandbox, through the sandbox exec.
// The MCP scenarios start one `realm mcp` child each with the same explicit environment, and kill it in cleanup if it is still
// running. The driver-restart scenario restarts only the systemd user unit that REALM_LIVE_DRIVER_UNIT names, and starts that unit
// again on every path out of its body. Nothing else signals a process.
//
// Nothing here prints a secret. Failure messages carry exit codes, error codes, names and clipped probe output.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { DEFAULT_AGENTOS_PROBE_PATH } from "../../src/runtime/agentos-driver.js";
import { OPENSHELL_MANAGED_LABEL_KEY, OPENSHELL_MANAGED_LABEL_VALUE, OPENSHELL_SANDBOX_NAME_LABEL_KEY, SANDBOX_WORKSPACE_PATH } from "../../src/runtime/openshell.js";
import { HARDENING_PROFILE, scratchVolumeLabelsOf, scratchVolumeNameOf } from "../../src/runtime/hardening.js";
import { checkpointDirOf, recordFileName, sandboxNameOfSession, sessionIdOfWorkspace, sessionsDirOf } from "../../src/session/paths.js";
import { workspaceRegistryDirOf } from "../../src/session/workspace-registry.js";
import {
  KILL_RUNNER_ARGV,
  UNKNOWN_DIGEST_IMAGE,
  auditLinesWithCorrelation,
  callTool,
  canConnect,
  field,
  initializeMcp,
  MCP_FIRST_RESPONSE_TIMEOUT_MS,
  MCP_LEGACY_REVISION,
  MCP_RESPONSE_TIMEOUT_MS,
  cleanupScenario,
  createScenarioEnvironment,
  decodeReadContent,
  describeResult,
  describeValue,
  findDaemonPids,
  isBenchmarkAddress,
  isDirectory,
  isSocket,
  listSandboxContainers,
  listSandboxesNamed,
  listeningSocketsOf,
  nodeConnectArgv,
  nodeResolveArgv,
  onPath,
  openshellCli,
  parseJsonLine,
  parseNodeProbe,
  parseProbeFields,
  pollUntil,
  probePodman,
  noticeOfStatus,
  productionSkipReason,
  readLiveInputs,
  createUnstartedContainer,
  realmCli,
  realmCliWithWorkspace,
  requestLogLinesOf,
  removeSharedStateCreatedBy,
  restoreSharedPolicy,
  runCommand,
  sandboxExec,
  startMcpSession,
  podmanCli,
  stateOfStatus,
  statusFieldsOf,
  toolErrorOf,
  unparsedLinesOf,
  waitForActive,
  waitUntilServed,
  waitForNoContainers,
  waitForNoResidue,
  RESIDUE_TIMEOUT_MS,
  sandboxNameFor,
  sessionIdFor,
  type CommandResult,
  type StatusFields,
  type NodeProbeResult,
  type LiveInputs,
  type Listing,
  type McpSession,
  type ScenarioEnvironment,
  type ScenarioSpec,
  startupRecordOf,
  volumeExists,
  removedIdsOf,
  removedCausesOf,
  adoptedIdsOf,
} from "../support/production-live.js";
import { restoreStack, type UnitControl } from "../support/gateway-restore.js";

// The compiled CLI beside the compiled tests: this file runs from dist/test/integration, the CLI from dist/src/cli.
const CLI_PATH = fileURLToPath(new URL("../../src/cli/main.js", import.meta.url));
// The compiled daemon entry beside the CLI (dist/src/daemon/main.js). The CLI derives the same path (src/cli/main.ts
// defaultDaemonEntry) and starts the daemon as `<node binary> <entry>` with no other argument (spawnDetachedDaemon).
const DAEMON_ENTRY = fileURLToPath(new URL("../../src/daemon/main.js", import.meta.url));

const probe = await probePodman();
const gate = productionSkipReason({
  env: process.env,
  podman: probe,
  isSocket,
  onPath: (name) => onPath(name, process.env["PATH"]),
  exists: existsSync,
  isDirectory,
  cliPath: CLI_PATH,
});
const live: LiveInputs | undefined = gate === false ? readLiveInputs(process.env, CLI_PATH) : undefined;

function inputs(): LiveInputs {
  if (live === undefined) {
    throw new Error("a production live scenario ran although its gate is closed");
  }
  return live;
}

// Each scenario is bounded at 5 minutes. realm up has its own 200 s startup budget, so a stuck up fails the scenario, not the run.
const SCENARIO_TIMEOUT_MS = 300_000;
// The bounds for one realm CLI call; the scenario timeout still caps the sum.
const UP_TIMEOUT_MS = 240_000;
const DOWN_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 30_000;
// The bound on the crash scenario's checks that the daemon is gone and its sandbox container is still there. Neither follows the
// SIGKILL atomically, so each is polled; both already hold within a moment.
const CRASH_OBSERVE_TIMEOUT_MS = 10_000;
const CRASH_OBSERVE_INTERVAL_MS = 500;
// The bound on `realm status` reaching active after the crashed daemon's replacement came up, and after `realm mcp` attached.
const ACTIVE_TIMEOUT_MS = 120_000;
// The bound on realm mcp exiting after its stdin closes.
const MCP_EXIT_TIMEOUT_MS = 30_000;
// The most one MCP file read returns in this suite.
const MCP_READ_MAX_BYTES = 4096;
// A transfer moves 16 MiB through the gateway.
const TRANSFER_TIMEOUT_MS = 180_000;
const TRANSFER_BYTES = 16 * 1024 * 1024;

// Where the runner keeps its heartbeat inside the sandbox: the container's scratch space, never the workspace. The runner and
// its probe each hold a copy of this constant (src/runtime/agentos-runner.ts, agentos-probe.ts), and neither exports it.
const HEARTBEAT_PATH = "/tmp/realm-agentos/heartbeat";
// The scratch file one probe writes lives in the sandbox's tmpfs. The transfer file lives in the sandbox workspace, because the
// OpenShell CLI refuses to download from anywhere else. The workspace is the pinned host root, so the transfer test removes it
// and the cleanup list below names it.
const SCRATCH_WRITE_PATH = "/tmp/realm-live-write";
const WORKSPACE_TRANSFER_NAME = "realm-live-transfer.bin";
const TRANSFER_REMOTE_PATH = `/workspace/${WORKSPACE_TRANSFER_NAME}`;
// Names this suite may leave in the pinned workspace; cleanup removes exactly these.
const WORKSPACE_WRITE_NAME = "realm-live-write-probe";
const WORKSPACE_HOST_NAME = "realm-live-host-visible";
const WORKSPACE_MCP_NAME = "realm-live-mcp-roundtrip";
const WORKSPACE_FILES: readonly string[] = [WORKSPACE_WRITE_NAME, WORKSPACE_HOST_NAME, WORKSPACE_TRANSFER_NAME, WORKSPACE_MCP_NAME];

// The one shell script the write probes run. The target is a positional argument, never interpolated.
const WRITE_SCRIPT = 'printf %s "$1" > "$2"';
// Reads 16 bytes from a device and counts what arrived.
const DEVICE_READ_SCRIPT = 'head -c 16 "$1" | wc -c';
// Calls one syscall with zero arguments and prints errno, or "ok" when it succeeded. Used for keyctl, add_key and request_key.
const SYSCALL_SCRIPT = 'my $r = syscall(0 + $ARGV[0], 0, 0, 0, 0, 0); print(($r == -1 ? $! + 0 : "ok") . "\\n");';
// The x86-64 numbers of the three keyring syscalls the seccomp profile denies with EPERM.
const KEYRING_SYSCALLS: ReadonlyArray<readonly [string, number]> = [
  ["keyctl", 250],
  ["add_key", 248],
  ["request_key", 249],
];
const EPERM = "1";

interface Scenario {
  readonly inputs: LiveInputs;
  readonly environment: ScenarioEnvironment;
  // Resolves once the previous scenario's host supervisors are gone (settleBeforeScenario). assertActive waits for it before the
  // first realm up. Absent for a scenario that builds its own Scenario.
  readonly settled?: Promise<void>;
}

// A scenario's teardown can outlive its residue check: the driver stops a deleted sandbox's host supervisor some seconds after the
// sandbox, its container and its secret entries are gone. The next scenario reuses the same sandbox name, so it starts once the driver
// runs no host supervisor, and no late teardown of the previous scenario can reach it. A host with no driver unit configured has no
// supervisor to observe, so it settles at once.
async function settleBeforeScenario(liveInputs: LiveInputs): Promise<void> {
  const unit = process.env[DRIVER_UNIT_VARIABLE];
  if (unit === undefined || unit === "") {
    return;
  }
  const settled = await pollUntil(
    async () => {
      const pid = await unitMainPid(liveInputs, unit);
      if (pid <= 0) {
        return { done: true };
      }
      const children = await childPidsOf(liveInputs, pid);
      return children.length === 0 ? { done: true } : { done: false, detail: `the driver still runs ${String(children.length)} host supervisor(s)` };
    },
    { timeoutMs: RESIDUE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
  );
  assert.ok(settled.ok, `the previous scenario's teardown must finish before the next scenario starts: ${settled.detail}`);
}

// Builds the scenario's isolated configuration and registers its cleanup on the test: realm down, then the residue wait. The
// hook runs even when the body failed, so a failing scenario does not leave a sandbox that blocks the next one.
function startScenario(t: TestContext, spec: ScenarioSpec, workspaceFiles: readonly string[] = []): Scenario {
  const liveInputs = inputs();
  const environment = createScenarioEnvironment(liveInputs, spec);
  // REALM_LIVE_KEEP_SCENARIO_STATE=1 keeps the scenario's directory, daemon log and sandbox for diagnosis. It skips the
  // cleanup, so the operator removes the sandbox and runs realm down afterwards. Off by default; no other run sets it.
  t.after(async () => {
    if (process.env["REALM_LIVE_KEEP_SCENARIO_STATE"] === "1") {
      t.diagnostic(`scenario state kept at ${environment.root}; cleanup skipped by REALM_LIVE_KEEP_SCENARIO_STATE`);
      return;
    }
    const outcome = await cleanupScenario(liveInputs, environment, workspaceFiles);
    assert.ok(outcome.ok, `residue after the scenario's cleanup: ${outcome.detail}`);
  });
  const settled = settleBeforeScenario(liveInputs);
  // A scenario that never calls assertActive must not leave a rejection unhandled; assertActive still awaits the original promise.
  settled.catch(() => undefined);
  return { inputs: liveInputs, environment, settled };
}

function up(scenario: Scenario): Promise<CommandResult> {
  return realmCli(scenario.inputs, scenario.environment, ["up", "--workspace", scenario.inputs.workspaceRoot], UP_TIMEOUT_MS);
}

function down(scenario: Scenario, workspace: string = scenario.inputs.workspaceRoot): Promise<CommandResult> {
  return realmCliWithWorkspace(scenario.inputs, scenario.environment, ["down"], workspace, DOWN_TIMEOUT_MS);
}

// realm status for the scenario's pinned project.
function statusCli(scenario: Scenario): Promise<CommandResult> {
  return realmCliWithWorkspace(scenario.inputs, scenario.environment, ["status"], scenario.inputs.workspaceRoot, STATUS_TIMEOUT_MS);
}

function exec(scenario: Scenario, workload: readonly string[]): Promise<CommandResult> {
  return sandboxExec(scenario.inputs, sessionIdFor(scenario.inputs.workspaceRoot), workload);
}

// The sandbox name of the scenario's pinned project, derived from its canonical path.
function sandboxOf(scenario: Scenario): string {
  return sandboxNameFor(scenario.inputs.workspaceRoot);
}

// realm up exits 0 and realm status reports active.
async function assertActive(scenario: Scenario): Promise<void> {
  await scenario.settled;
  const started = await up(scenario);
  assert.equal(started.exitCode, 0, `realm up: ${describeResult(started)}`);
  const status = await statusCli(scenario);
  assert.equal(status.exitCode, 0, `realm status: ${describeResult(status)}`);
  assert.equal(stateOfStatus(status.stdout), "active", `realm status: ${describeResult(status)}`);
}

// realm down exits 0, the scenario's own workspace files named in workspaceFiles are removed, and the residue checks pass.
// The names are the files the test wrote; cleanup would remove them, but only after this check.
async function assertDownAndClean(scenario: Scenario, workspaceFiles: readonly string[] = []): Promise<void> {
  const stopped = await down(scenario);
  assert.equal(stopped.exitCode, 0, `realm down: ${describeResult(stopped)}`);
  for (const name of workspaceFiles) {
    rmSync(join(scenario.inputs.workspaceRoot, name), { force: true });
  }
  const outcome = await waitForNoResidue(scenario.inputs, [sandboxOf(scenario)]);
  assert.ok(outcome.ok, `residue after realm down: ${outcome.detail}`);
}

function assertExit(result: CommandResult, expected: number, what: string): void {
  assert.equal(result.exitCode, expected, `${what}: ${describeResult(result)}`);
}

// The first whitespace-separated field of a `sha256sum` line.
function hashOf(sha256sumOutput: string): string {
  return sha256sumOutput.trim().split(/\s+/)[0] ?? "";
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// The hash of the file `openshell sandbox download` produced. The CLI may name the destination as the file or as a directory
// that holds it, so both are accepted.
function downloadedFile(destination: string, remotePath: string): string {
  return statSync(destination).isDirectory() ? join(destination, basename(remotePath)) : destination;
}

// ---- Scenario 1: default policy -----------------------------------------------------------------------------------------

void test("production live 1: the default policy confines the sandbox and keeps the workspace, the probe and the transfer working", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image }, WORKSPACE_FILES);
  await assertActive(scenario);

  await t.test("realm status reports fail-closed for the suite's policy, which sets no mode (the real default)", async () => {
    const status = await statusCli(scenario);
    assert.equal(status.exitCode, 0, `realm status: ${describeResult(status)}`);
    assert.equal(field(JSON.parse(status.stdout) as unknown, "mode"), "fail-closed", `realm status: ${describeResult(status)}`);
  });

  await t.test("the workload is uid 1001 with no capabilities, no_new_privs and a seccomp filter", async () => {
    const result = await exec(scenario, ["cat", "/proc/self/status"]);
    assertExit(result, 0, "cat /proc/self/status");
    const fields = parseProbeFields(result.stdout);
    assert.deepEqual(fields.get("Uid")?.split(/\s+/), ["1001", "1001", "1001", "1001"], "Uid (real, effective, saved, filesystem)");
    assert.match(fields.get("CapEff") ?? "", /^0+$/, "CapEff");
    assert.match(fields.get("CapBnd") ?? "", /^0+$/, "CapBnd");
    assert.equal(fields.get("NoNewPrivs"), "1", "NoNewPrivs");
    assert.equal(fields.get("Seccomp"), "2", "Seccomp (2 is filter mode)");
  });

  await t.test("IPv6 is disabled and the resolver is the sandbox's relay", async () => {
    const ipv6 = await exec(scenario, ["cat", "/proc/sys/net/ipv6/conf/all/disable_ipv6"]);
    assertExit(ipv6, 0, "read disable_ipv6");
    assert.equal(ipv6.stdout.trim(), "1", "disable_ipv6");
    const resolver = await exec(scenario, ["cat", "/etc/resolv.conf"]);
    assertExit(resolver, 0, "read /etc/resolv.conf");
    assert.equal(resolver.stdout.replace(/\r?\n$/, ""), "nameserver 127.0.0.53", "/etc/resolv.conf");
  });

  await t.test("/tmp, /workspace and /dev/null are writable", async () => {
    assertExit(await exec(scenario, ["sh", "-c", WRITE_SCRIPT, "sh", "probe", SCRATCH_WRITE_PATH]), 0, "write to /tmp");
    assertExit(await exec(scenario, ["rm", "-f", SCRATCH_WRITE_PATH]), 0, "remove the /tmp probe file");
    const workspacePath = `${SANDBOX_WORKSPACE_PATH}/${WORKSPACE_WRITE_NAME}`;
    assertExit(await exec(scenario, ["sh", "-c", WRITE_SCRIPT, "sh", "probe", workspacePath]), 0, "write to /workspace");
    assertExit(await exec(scenario, ["rm", "-f", workspacePath]), 0, "remove the /workspace probe file");
    assertExit(await exec(scenario, ["sh", "-c", WRITE_SCRIPT, "sh", "probe", "/dev/null"]), 0, "write to /dev/null");
  });

  await t.test("/etc and /home are read-only", async () => {
    for (const directory of ["/etc", "/home"]) {
      const result = await exec(scenario, ["sh", "-c", WRITE_SCRIPT, "sh", "probe", `${directory}/realm-live-write`]);
      assert.notEqual(result.exitCode, 0, `a write to ${directory} must fail: ${describeResult(result)}`);
      assert.notEqual(result.exitCode, undefined, `the write to ${directory} did not run: ${describeResult(result)}`);
      assert.match(`${result.stdout}\n${result.stderr}`, /read-only file system/i, `a write to ${directory} must fail as read-only: ${describeResult(result)}`);
    }
  });

  await t.test("/dev/zero and /dev/random are readable", async () => {
    for (const device of ["/dev/zero", "/dev/random"]) {
      const result = await exec(scenario, ["sh", "-c", DEVICE_READ_SCRIPT, "sh", device]);
      assertExit(result, 0, `read ${device}`);
      assert.equal(result.stdout.trim(), "16", `bytes read from ${device}`);
    }
  });

  // The syscall numbers are x86-64's; another architecture skips these three checks with a stated reason.
  const syscallSkip = process.arch === "x64" ? false : `the keyring syscall numbers 250, 248 and 249 are x86-64 only and this host is ${process.arch}`;
  for (const [name, number] of KEYRING_SYSCALLS) {
    await t.test(`${name} (syscall ${String(number)}) fails with EPERM`, { skip: syscallSkip }, async () => {
      const result = await exec(scenario, ["perl", "-e", SYSCALL_SCRIPT, String(number)]);
      assertExit(result, 0, `perl syscall ${String(number)}`);
      assert.equal(result.stdout.trim(), EPERM, `errno of ${name}`);
    });
  }

  await t.test("the runner's heartbeat is in scratch space, and the workspace holds no realm-agentos directory", async () => {
    assertExit(await exec(scenario, ["test", "-f", HEARTBEAT_PATH]), 0, "the heartbeat file exists in scratch space");
    assert.equal(existsSync(join(scenario.inputs.workspaceRoot, "realm-agentos")), false, "the pinned workspace must hold no realm-agentos directory");
  });

  await t.test("the AgentOS runner probe exits 0", async () => {
    assertExit(await exec(scenario, ["node", DEFAULT_AGENTOS_PROBE_PATH]), 0, "node agentos-probe.js");
  });

  await t.test("a command that exits 7 is reported as 7", async () => {
    // The CLI that reports it is the openshell CLI: `openshell sandbox exec ... -- sh -c 'exit 7'` exits with the remote
    // command's status. The realm CLI has no exec command.
    assertExit(await exec(scenario, ["sh", "-c", "exit 7"]), 7, "sh -c 'exit 7'");
  });

  await t.test("a file written in the sandbox's /workspace appears in the pinned root on the host", async () => {
    const token = `realm-live-${randomUUID()}`;
    const remote = `${SANDBOX_WORKSPACE_PATH}/${WORKSPACE_HOST_NAME}`;
    const hostPath = join(scenario.inputs.workspaceRoot, WORKSPACE_HOST_NAME);
    assertExit(await exec(scenario, ["sh", "-c", WRITE_SCRIPT, "sh", token, remote]), 0, "write the marker in /workspace");
    assert.equal(readFileSync(hostPath, "utf8"), token, "the marker must appear in the pinned root on the host");
    rmSync(hostPath);
    assertExit(await exec(scenario, ["test", "!", "-e", remote]), 0, "the marker is gone from the sandbox once removed on the host");
  });

  await t.test("a 16 MiB file uploads and downloads byte-identical, checked by SHA-256 on the host and in the sandbox", async () => {
    const bytes = randomBytes(TRANSFER_BYTES);
    const expected = sha256Hex(bytes);
    const uploadSource = join(scenario.environment.root, "upload.bin");
    const downloadTarget = join(scenario.environment.root, "download");
    writeFileSync(uploadSource, bytes);
    const root = scenario.environment.root;
    const uploaded = await openshellCli(scenario.inputs, ["sandbox", "upload", "--no-git-ignore", sandboxOf(scenario), uploadSource, TRANSFER_REMOTE_PATH], root, TRANSFER_TIMEOUT_MS);
    assertExit(uploaded, 0, "openshell sandbox upload");
    const inside = await exec(scenario, ["sha256sum", TRANSFER_REMOTE_PATH]);
    assertExit(inside, 0, "sha256sum in the sandbox");
    assert.equal(hashOf(inside.stdout), expected, "the SHA-256 inside the sandbox must match the host's");
    const downloaded = await openshellCli(scenario.inputs, ["sandbox", "download", sandboxOf(scenario), TRANSFER_REMOTE_PATH, downloadTarget], root, TRANSFER_TIMEOUT_MS);
    assertExit(downloaded, 0, "openshell sandbox download");
    const roundTrip = readFileSync(downloadedFile(downloadTarget, TRANSFER_REMOTE_PATH));
    assert.equal(roundTrip.length, TRANSFER_BYTES, "the downloaded size");
    assert.equal(sha256Hex(roundTrip), expected, "the downloaded file must be byte-identical (SHA-256)");
    assertExit(await exec(scenario, ["rm", "-f", TRANSFER_REMOTE_PATH]), 0, "remove the file from the sandbox");
    assertExit(await exec(scenario, ["test", "!", "-e", TRANSFER_REMOTE_PATH]), 0, "the file is gone from the sandbox");
  });

  await t.test("a connection to a public address is refused (deny-all by default)", async () => {
    const result = await exec(scenario, nodeConnectArgv("1.1.1.1", 443, 4));
    assertExit(result, 0, "node connect probe");
    const parsed = parseNodeProbe(result.stdout);
    assert.equal(parsed.kind, "error", `1.1.1.1:443 must be refused: ${describeResult(result)}`);
  });

  await assertDownAndClean(scenario);
});

// ---- Scenario 2: immediate cycle ----------------------------------------------------------------------------------------

void test("production live 2: realm up right after a down reaches active without PODMAN_MACHINE_DOWN", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  // Scenario 1 ended with its own down and a clean residue check, so this up is the immediate cycle. It is the regression check
  // for the 30 s libpod info bound: a cold libpod info call used to time out at 5 s and report PODMAN_MACHINE_DOWN.
  const scenario = startScenario(t, { image: inputs().image });
  const started = await up(scenario);
  assert.equal(started.exitCode, 0, `realm up: ${describeResult(started)}`);
  assert.doesNotMatch(`${started.stdout}\n${started.stderr}`, /PODMAN_MACHINE_DOWN/, "realm up must not report PODMAN_MACHINE_DOWN");
  const status = await statusCli(scenario);
  assert.equal(status.exitCode, 0, `realm status: ${describeResult(status)}`);
  assert.equal(stateOfStatus(status.stdout), "active", `realm status: ${describeResult(status)}`);
  await assertDownAndClean(scenario);
});

// ---- Scenario 3: egress allowlist ---------------------------------------------------------------------------------------

const ALLOWED_IP = "1.1.1.1";
const ALLOWED_HOST = "example.com";
const DENIED_IP = "8.8.8.8";
const DENIED_HOST = "example.org";
const DENIED_IPV6 = "2606:4700:4700::1111";
const HOST_PROBE_TIMEOUT_MS = 5_000;

void test("production live 3: an egress allowlist admits exactly its host:port pairs, and the resolver is synthetic", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  // The scenario needs the real internet from the host: the supervisor connects out on the sandbox's behalf.
  if (!(await canConnect(ALLOWED_IP, 443, HOST_PROBE_TIMEOUT_MS))) {
    t.skip(`the host has no outbound connectivity: a TCP connection to ${ALLOWED_IP}:443 did not open within ${String(HOST_PROBE_TIMEOUT_MS / 1000)} s`);
    return;
  }
  const scenario = startScenario(t, {
    image: inputs().image,
    egressAllow: [
      { host: ALLOWED_IP, port: 443 },
      { host: ALLOWED_HOST, port: 443 },
    ],
  });
  await assertActive(scenario);

  // One probe: the node connect script's single-line answer, with the exit checked first.
  const connectAnswer = async (host: string, family: 4 | 6): Promise<NodeProbeResult> => {
    const result = await exec(scenario, nodeConnectArgv(host, 443, family));
    assertExit(result, 0, `node connect probe for ${host}`);
    return parseNodeProbe(result.stdout);
  };
  const resolveAnswer = async (kind: "resolve4" | "resolve6" | "resolveTxt", name: string): Promise<NodeProbeResult> => {
    const result = await exec(scenario, nodeResolveArgv(kind, name));
    assertExit(result, 0, `node ${kind} probe for ${name}`);
    return parseNodeProbe(result.stdout);
  };

  await t.test(`a connection to the allowed address ${ALLOWED_IP}:443 succeeds`, async () => {
    assert.deepEqual(await connectAnswer(ALLOWED_IP, 4), { kind: "ok", detail: "" });
  });

  await t.test(`a connection to ${DENIED_IP}:443, which is not allowed, fails with EACCES`, async () => {
    assert.deepEqual(await connectAnswer(DENIED_IP, 4), { kind: "error", code: "EACCES" });
  });

  await t.test(`a connection to the allowed host ${ALLOWED_HOST}:443 (family 4) succeeds`, async () => {
    assert.deepEqual(await connectAnswer(ALLOWED_HOST, 4), { kind: "ok", detail: "" });
  });

  await t.test(`a connection to ${DENIED_HOST}:443, which is not allowed, fails with EACCES`, async () => {
    assert.deepEqual(await connectAnswer(DENIED_HOST, 4), { kind: "error", code: "EACCES" });
  });

  await t.test(`a connection to the IPv6 literal ${DENIED_IPV6}:443 fails with EACCES`, async () => {
    assert.deepEqual(await connectAnswer(DENIED_IPV6, 6), { kind: "error", code: "EACCES" });
  });

  await t.test("an AAAA lookup for an allowed host returns ENODATA", async () => {
    assert.deepEqual(await resolveAnswer("resolve6", ALLOWED_HOST), { kind: "error", code: "ENODATA" });
  });

  await t.test("an A lookup for a made-up name returns one address inside 198.18.0.0/15", async () => {
    const name = `realm-live-${randomBytes(4).toString("hex")}.example.net`;
    const answer = await resolveAnswer("resolve4", name);
    assert.equal(answer.kind, "ok", `resolve4 ${name}: ${JSON.stringify(answer)}`);
    const addresses: unknown = JSON.parse(answer.detail);
    assert.ok(Array.isArray(addresses), "the A answer is a list");
    assert.equal(addresses.length, 1, "exactly one address");
    const address: unknown = addresses[0];
    assert.ok(typeof address === "string" && isBenchmarkAddress(address), "the address must be inside 198.18.0.0/15 (the range, not an exact address)");
  });

  await t.test("a TXT lookup returns ENOTIMP", async () => {
    assert.deepEqual(await resolveAnswer("resolveTxt", ALLOWED_HOST), { kind: "error", code: "ENOTIMP" });
  });

  // The packet capture that shows no DNS packet leaves the host for a denied name needs root and tcpdump, so it is not part of
  // this suite; docs/integration/openshell.md records it.
  await assertDownAndClean(scenario);
});

// ---- Scenario 4: wrong image digest -------------------------------------------------------------------------------------

void test("production live 4: an image digest that does not exist fails closed with OPENSHELL_START_FAILED", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: UNKNOWN_DIGEST_IMAGE });
  const started = await up(scenario);
  assert.notEqual(started.exitCode, 0, `realm up must fail for an unknown image digest: ${describeResult(started)}`);
  assert.notEqual(started.exitCode, undefined, `realm up did not run to an exit: ${describeResult(started)}`);
  assert.match(`${started.stdout}\n${started.stderr}`, /OPENSHELL_START_FAILED/, `realm up must give OPENSHELL_START_FAILED: ${describeResult(started)}`);
  const containers = await waitForNoContainers(scenario.inputs);
  assert.ok(containers.ok, `no container may exist after the failed up: ${containers.detail}`);
  await assertDownAndClean(scenario);
});

// ---- Scenario 5: crash recovery -----------------------------------------------------------------------------------------

// The daemon processes this account runs from the compiled daemon entry. A listing that fails is a failed scenario.
async function daemonPids(scenario: Scenario): Promise<readonly number[]> {
  const listing = await findDaemonPids(scenario.inputs, DAEMON_ENTRY);
  if (!listing.ok) {
    assert.fail(`listing the daemon processes: ${listing.detail}`);
  }
  return listing.pids;
}

// The items of a container or sandbox listing. A listing that fails is a failed scenario.
async function itemsOf(listing: Promise<Listing>, what: string): Promise<readonly string[]> {
  const listed = await listing;
  if (!listed.ok) {
    assert.fail(`listing ${what}: ${listed.detail}`);
  }
  return listed.items;
}

function jsonLinesSinceStartup(log: string): boolean {
  const lines = log.split("\n");
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "") {
      continue;
    }
    try {
      const value = JSON.parse(line) as { event?: unknown; containersRemoved?: unknown };
      if (value.event === "daemon.startup" && value.containersRemoved === 1) {
        start = index;
      }
    } catch {
      // A line from before the restart is not part of this check.
    }
  }
  if (start < 0) {
    return false;
  }
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "") {
      continue;
    }
    try {
      JSON.parse(line);
    } catch {
      return false;
    }
  }
  return true;
}

// The labels a realm sandbox's container carries: the OpenShell pair that names its owner and its sandbox.
function sandboxLabelsOf(sandbox: string): Readonly<Record<string, string>> {
  return { [OPENSHELL_MANAGED_LABEL_KEY]: OPENSHELL_MANAGED_LABEL_VALUE, [OPENSHELL_SANDBOX_NAME_LABEL_KEY]: sandbox };
}

// SIGKILLs the one daemon this scenario's realm up started, and waits until none runs. The crash never runs the daemon's shutdown, so
// the sandbox it left is still there; each caller checks that. Returns the killed pid.
async function crashDaemon(scenario: Scenario): Promise<number> {
  const started = await daemonPids(scenario);
  assert.equal(started.length, 1, `exactly one daemon process must run from the compiled daemon entry; found ${String(started.length)} (pids: ${started.length === 0 ? "none" : started.join(", ")})`);
  const daemonPid = started[0];
  assert.ok(daemonPid !== undefined, "the daemon pid");
  process.kill(daemonPid, "SIGKILL");
  const gone = await pollUntil(
    async () => {
      const remaining = await daemonPids(scenario);
      return remaining.length === 0 ? { done: true } : { done: false, detail: `daemon pid(s) still running: ${remaining.join(", ")}` };
    },
    { timeoutMs: CRASH_OBSERVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
  );
  assert.ok(gone.ok, `the daemon must be gone after SIGKILL: ${gone.detail}`);
  return daemonPid;
}

// The workspace marker scenario 5 writes before the crash, and the text it reads back after the restart.
const RESTART_MARKER_FILE = "restart-marker.txt";
const RESTART_MARKER_TEXT = "kept across the daemon crash";
void test("production live 5: after the daemon is killed, the next realm up keeps the sandbox and its container, and destroys a stray", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image }, [RESTART_MARKER_FILE]);
  await assertActive(scenario);
  const sandbox = sandboxOf(scenario);
  writeFileSync(join(scenario.inputs.workspaceRoot, RESTART_MARKER_FILE), RESTART_MARKER_TEXT);

  const primed = startMcpSession(scenario.inputs, scenario.environment);
  try {
    await initializeMcp(primed);
    await waitUntilServed(primed);
    await callTool(primed, "status", {});
  } finally {
    primed.closeInput();
    await primed.waitForExit(MCP_EXIT_TIMEOUT_MS);
    primed.kill();
  }

  try {
    // The container the crash will leave behind, listed before the kill: the restarted daemon must adopt this same container.
    const before = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers before the kill`);
    assert.equal(before.length, 1, `exactly one ${sandbox} container must exist before the kill; found ${String(before.length)}`);
    const keptContainerId = before[0];
    assert.ok(keptContainerId !== undefined && keptContainerId !== "", "the id of the container the crash leaves behind");
    const crashedPid = await crashDaemon(scenario);

    // The crash never ran the daemon's shutdown, so its sandbox is still there. This is what proves the crash was real.
    const left = await pollUntil(
      async () => {
        const containers = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers`);
        return containers.length > 0 ? { done: true } : { done: false, detail: `no ${sandbox} container is left behind` };
      },
      { timeoutMs: CRASH_OBSERVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(left.ok, `the crash must leave the sandbox container behind: ${left.detail}`);

    // A stray: a container that carries the sandbox's labels and is named otherwise, so no record holds it. The next start destroys it.
    const stray = await createUnstartedContainer(scenario.inputs, `realm-stray-${randomUUID().slice(0, 8)}`, sandboxLabelsOf(sandbox));
    assertExit(stray, 0, "creating the stray container");
    const strayId = stray.stdout.trim();
    assert.notEqual(strayId, "", "the stray container's id");

    // The next start adopts the sandbox the crash left, and reaches active with that same container.
    const restarted = await up(scenario);
    assertExit(restarted, 0, "realm up after the daemon crash");
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `realm status must reach active after the restart: ${active.detail}`);

    const replacement = await daemonPids(scenario);
    assert.equal(replacement.length, 1, `exactly one daemon process must run after the restart; found ${String(replacement.length)} (pids: ${replacement.length === 0 ? "none" : replacement.join(", ")})`);
    assert.notEqual(replacement[0], crashedPid, "the restarted daemon must be a new process");
    // RES-05: the one container is the one the crash left. The stray carries the sandbox's label, so a listing that still held it
    // would not match.
    const adopted = await pollUntil(
      async () => {
        const containers = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers`);
        return containers.length === 1 && containers[0] === keptContainerId
          ? { done: true }
          : { done: false, detail: `containers ${containers.join(", ") || "none"}; expected only ${keptContainerId}` };
      },
      { timeoutMs: CRASH_OBSERVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(adopted.ok, `the restart must keep ${keptContainerId} and remove the stray ${strayId}: ${adopted.detail}`);
    const sandboxes = await itemsOf(listSandboxesNamed(scenario.inputs, sandbox), `the ${sandbox} sandboxes`);
    assert.equal(sandboxes.length, 1, `exactly one ${sandbox} sandbox must exist after the restart; found ${String(sandboxes.length)}`);

    // The status notice reports the adoption, and the restarted daemon's startup record counts the one session it kept.
    const status = await statusCli(scenario);
    assertExit(status, 0, "realm status after the daemon crash");
    const notice = noticeOfStatus(status.stdout);
    assert.ok(notice !== undefined && notice.includes("adopted and kept"), `realm status must report the adoption: ${describeResult(status)}`);
    assert.ok(notice.includes("destroyed at startup: 1 container(s), 0 session record(s)"), `realm status must report the destroyed stray: ${describeResult(status)}`);
    const daemonLog = readFileSync(join(scenario.environment.stateDir, "daemon.log"), "utf8");
    assert.equal(jsonLinesSinceStartup(daemonLog), true, "every daemon.log line from the restart's daemon.startup record must be JSON");
    const startup = startupRecordOf(daemonLog);
    assert.ok(startup !== undefined, "daemon.log must hold a daemon.startup record");
    assert.equal(startup["adopted"], 1, `the restart must adopt exactly one session: ${JSON.stringify(startup)}`);
    assert.ok(adoptedIdsOf(startup).some((id) => id.startsWith(keptContainerId)), `daemon.startup must name the kept container ${keptContainerId}: ${JSON.stringify(startup)}`);
    // The restart's daemon removed the stray, the one container the reap found with no record, and deleted no record: the startup record names it.
    assert.equal(startup["containersRemoved"], 1, `the restart must remove exactly the stray: ${JSON.stringify(startup)}`);
    assert.equal(startup["recordsDeleted"], 0, `the restart must delete no session record: ${JSON.stringify(startup)}`);
    assert.ok(removedIdsOf(startup).some((id) => id.startsWith(strayId)), `daemon.startup must name the stray ${strayId}: ${JSON.stringify(startup)}`);

    // /workspace is intact: the marker written before the crash reads back, unchanged, from inside the sandbox.
    const marker = await exec(scenario, ["cat", `${SANDBOX_WORKSPACE_PATH}/${RESTART_MARKER_FILE}`]);
    assertExit(marker, 0, "reading the workspace marker from the sandbox after the restart");
    assert.equal(marker.stdout.trim(), RESTART_MARKER_TEXT, "the workspace marker must read back unchanged");

    const auditFile = join(scenario.environment.stateDir, "audit", `${sessionIdFor(scenario.inputs.workspaceRoot)}.jsonl`);
    const verified = await realmCli(scenario.inputs, scenario.environment, ["audit", "verify", "--file", auditFile], STATUS_TIMEOUT_MS);
    assertExit(verified, 0, "realm audit verify after the restart");
    const report = JSON.parse(verified.stdout) as { ok?: boolean; files?: readonly { unparsedLines?: readonly number[] }[] };
    assert.equal(report.ok, true, `realm audit verify must report ok: ${verified.stdout}`);
    const unparsedLines = report.files?.[0]?.unparsedLines;
    assert.ok(Array.isArray(unparsedLines) && unparsedLines.length <= 1, `files[0].unparsedLines must be empty or only a torn tail: ${verified.stdout}`);
  } catch (error) {
    // With no daemon running, `realm down` reports "already down" and reaps nothing, so the sandbox the crash left would stay
    // and block the next scenario. One more realm up lets a daemon reap it for the cleanup's down. Its result is not judged and
    // the original failure is rethrown.
    await up(scenario);
    throw error;
  }

  await assertDownAndClean(scenario, [RESTART_MARKER_FILE]);
});

// ---- Scenario 5c: the scratch volume's identity across a daemon kill ----------------------------------------------------------

// The one non-bind mount of a sandbox container, as podman inspect reports it. The sandbox has exactly one, the scratch volume
// (src/runtime/hardening.ts), so any other shape fails with the inspect output named.
async function scratchMountOf(inputs: LiveInputs, containerId: string): Promise<Readonly<Record<string, unknown>>> {
  const inspected = await podmanCli(inputs, ["inspect", "--format", "json", containerId]);
  assertExit(inspected, 0, `podman inspect ${containerId}`);
  const [container] = JSON.parse(inspected.stdout) as readonly { readonly Mounts?: readonly Readonly<Record<string, unknown>>[] }[];
  const mounts = (container?.Mounts ?? []).filter((mount) => mount["Type"] !== "bind");
  assert.equal(mounts.length, 1, `the sandbox must have exactly one non-bind mount, its scratch volume: ${inspected.stdout.slice(0, 2000)}`);
  const [scratch] = mounts;
  assert.ok(scratch !== undefined, "the scratch mount");
  return scratch;
}

// The scratch volume is the one mount that is not a bind. Its mount names the session's exact volume at the scratch destination,
// read-write, with the noexec, nosuid and nodev options, and the volume carries the realm and session labels. The same mount must
// hold across a daemon kill, the bytes written before the kill must survive it, and down must remove the volume.
const SCRATCH_5C_TEXT = "scratch identity survives the crash";
void test("production live 5c: the scratch volume is the exact named volume at /scratch with its options and labels, its bytes survive a daemon kill, and down removes it", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  await assertActive(scenario);
  const sessionId = sessionIdFor(scenario.inputs.workspaceRoot);
  const volume = scratchVolumeNameOf(sessionId);
  const sandbox = sandboxOf(scenario);
  const scratchFile = `${HARDENING_PROFILE.scratchDestination}/identity.txt`;

  const containers = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers before the kill`);
  assert.equal(containers.length, 1, `exactly one ${sandbox} container must exist before the kill; found ${String(containers.length)}`);
  const [containerId] = containers;
  assert.ok(containerId !== undefined && containerId !== "", "the sandbox container's id");

  const mountBefore = await scratchMountOf(scenario.inputs, containerId);
  assert.equal(mountBefore["Type"], "volume", "the scratch mount must be a named volume");
  assert.equal(mountBefore["Name"], volume, "the scratch mount must name the session's exact volume");
  assert.equal(mountBefore["Destination"], HARDENING_PROFILE.scratchDestination, "the scratch volume must be mounted at the scratch destination");
  assert.equal(mountBefore["RW"], true, "the scratch volume must be mounted read-write");
  const options: unknown = mountBefore["Options"];
  assert.ok(Array.isArray(options), "the scratch mount must report its options");
  for (const required of ["noexec", "nosuid", "nodev"]) {
    assert.ok(options.includes(required), `the scratch mount must carry ${required}: ${JSON.stringify(options)}`);
  }

  const inspectedVolume = await podmanCli(scenario.inputs, ["volume", "inspect", "--format", "json", volume]);
  assertExit(inspectedVolume, 0, `podman volume inspect ${volume}`);
  const [namedVolume] = JSON.parse(inspectedVolume.stdout) as readonly { readonly Name?: string; readonly Labels?: Readonly<Record<string, string>> }[];
  assert.equal(namedVolume?.Name, volume, "the inspected volume must carry the exact name");
  for (const [key, value] of Object.entries(scratchVolumeLabelsOf(sessionId))) {
    assert.equal(namedVolume.Labels?.[key], value, `the scratch volume must carry the label ${key}=${value}`);
  }

  assertExit(await exec(scenario, ["sh", "-c", `printf '%s' '${SCRATCH_5C_TEXT}' > ${scratchFile}`]), 0, "writing the scratch marker");

  try {
    await crashDaemon(scenario);
    assertExit(await up(scenario), 0, "realm up after the daemon crash");
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `realm status must reach active after the restart: ${active.detail}`);

    const containersAfter = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers after the restart`);
    assert.deepEqual(containersAfter, [containerId], "the restart must keep the same sandbox container");
    assert.deepEqual(await scratchMountOf(scenario.inputs, containerId), mountBefore, "the scratch mount must be unchanged by the daemon restart");
    const read = await exec(scenario, ["cat", scratchFile]);
    assertExit(read, 0, "reading the scratch marker after the restart");
    assert.equal(read.stdout, SCRATCH_5C_TEXT, "the scratch bytes must survive the daemon restart");
  } catch (error) {
    await up(scenario);
    throw error;
  }

  await assertDownAndClean(scenario);
  assert.equal(await volumeExists(scenario.inputs, volume), false, `down must remove the scratch volume ${volume}`);
});

// ---- Scenario 6: MCP exec -----------------------------------------------------------------------------------------------

// The two revisions one realm mcp process serves (src/mcp/protocol.ts): the session below handshakes with a legacy revision the
// way Claude Code does, and later sends a modern request that names MCP_MODERN_REVISION in its _meta, the way Grok Build does.
const MCP_MODERN_REVISION = "2026-07-28";
const MCP_TOOL_NAMES: readonly string[] = ["exec", "read", "write", "list", "status", "retry"];

async function runMcpSession(scenario: Scenario, session: McpSession): Promise<void> {
  // 1. The legacy handshake. realm mcp claims the workspace before it reads any input, so the first answer waits for the attach.
  const initialized = await session.request(
    "initialize",
    { protocolVersion: MCP_LEGACY_REVISION, capabilities: {}, clientInfo: { name: "realm-live-suite", version: "0" } },
    MCP_FIRST_RESPONSE_TIMEOUT_MS,
  );
  assert.equal(field(initialized, "protocolVersion"), MCP_LEGACY_REVISION, `initialize: ${describeValue(initialized)}`);
  assert.equal(typeof field(field(initialized, "serverInfo"), "name"), "string", `initialize serverInfo: ${describeValue(initialized)}`);
  assert.equal(typeof field(field(initialized, "capabilities"), "tools"), "object", `initialize capabilities.tools: ${describeValue(initialized)}`);
  // A message without an id takes no reply.
  session.notify("notifications/initialized");

  // 2. The six tools.
  const listed = await session.request("tools/list", {}, MCP_RESPONSE_TIMEOUT_MS);
  const tools = field(listed, "tools");
  assert.ok(Array.isArray(tools), `tools/list must return a tools array: ${describeValue(listed)}`);
  const names: readonly unknown[] = tools.map((tool: unknown) => field(tool, "name"));
  for (const name of MCP_TOOL_NAMES) {
    assert.ok(names.includes(name), `tools/list must name ${name}: ${describeValue(names)}`);
  }
  for (const tool of tools) {
    assert.equal(typeof field(tool, "description"), "string", `a tool descriptor needs a description: ${describeValue(tool)}`);
    assert.equal(typeof field(tool, "inputSchema"), "object", `a tool descriptor needs an inputSchema: ${describeValue(tool)}`);
    // The annotations are hints; the exact values are pinned by the unit and smoke layers, so the live artifact check only requires the shape.
    const annotations = field(tool, "annotations");
    assert.equal(typeof annotations, "object", `a tool descriptor needs annotations: ${describeValue(tool)}`);
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof field(annotations, hint), "boolean", `annotations.${hint} must be a boolean: ${describeValue(tool)}`);
    }
    assert.equal(typeof field(tool, "title"), "string", `a tool descriptor needs a title: ${describeValue(tool)}`);
    assert.equal(field(annotations, "title"), field(tool, "title"), `annotations.title must equal title: ${describeValue(tool)}`);
  }

  // 3. The attach must be active before the first call.
  const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
  assert.ok(active.ok, `the realm mcp attach must reach active: ${active.detail}; realm mcp stderr ${session.stderr()}`);
  // The handshake is answered at once and tool calls are refused REALM_NOT_ACTIVE until the daemon adopts the client: wait until served.
  await waitUntilServed(session);

  // 4. exec in argv form: the marker comes back on stdout, which the daemon's exec runner captures.
  const marker = `realm-live-${randomBytes(6).toString("hex")}`;
  const echoed = await callTool(session, "exec", { argv: ["echo", marker] });
  assert.equal(field(echoed, "exitCode"), 0, `exec echo: ${describeValue(echoed)}`);
  const echoedStdout = field(echoed, "stdout");
  assert.ok(typeof echoedStdout === "string" && echoedStdout.includes(marker), `exec echo must print the marker on stdout: ${describeValue(echoed)}`);

  // 5. A non-zero exit is a successful call that carries its exit code.
  const exited = await callTool(session, "exec", { argv: ["sh", "-c", "exit 3"] });
  assert.equal(field(exited, "exitCode"), 3, `exec sh -c 'exit 3': ${describeValue(exited)}`);

  // 6. write, then the host sees the file, then read returns the same bytes.
  const content = `realm-live-mcp-${randomUUID()}`;
  const hostPath = join(scenario.inputs.workspaceRoot, WORKSPACE_MCP_NAME);
  const written = await callTool(session, "write", { path: WORKSPACE_MCP_NAME, content });
  assert.equal(field(written, "bytes"), Buffer.byteLength(content), `write bytes: ${describeValue(written)}`);
  assert.equal(field(written, "sha256"), sha256Hex(Buffer.from(content)), `write sha256: ${describeValue(written)}`);
  assert.equal(readFileSync(hostPath, "utf8"), content, "the written file must appear in the pinned root on the host with exactly the written content");
  const readBack = await callTool(session, "read", { path: WORKSPACE_MCP_NAME, maxBytes: MCP_READ_MAX_BYTES });
  assert.equal(field(readBack, "status"), "found", `read status: ${describeValue(readBack)}`);
  assert.equal(decodeReadContent(field(readBack, "content")), content, `read content: ${describeValue(readBack)}`);
  assert.equal(field(readBack, "truncated"), false, `read truncated: ${describeValue(readBack)}`);
  rmSync(hostPath);
  const metrics = await realmCli(scenario.inputs, scenario.environment, ["metrics", "--workspace", scenario.inputs.workspaceRoot], STATUS_TIMEOUT_MS);
  assertExit(metrics, 0, "realm metrics after the write");
  const snap = JSON.parse(metrics.stdout) as {
    toolCalls?: readonly { tool?: string; outcome?: string; count?: number }[];
    timings?: { attachMs?: { count?: number } };
  };
  const writeDone = snap.toolCalls?.find((row) => row.tool === "write" && row.outcome === "done");
  assert.ok(writeDone !== undefined && (writeDone.count ?? 0) >= 1, `realm metrics must count the write: ${metrics.stdout}`);
  assert.ok((snap.timings?.attachMs?.count ?? 0) >= 1, `realm metrics must count the attach: ${metrics.stdout}`);
  // OBS-02: the write's correlation id joins requests.log to the audit file. The last write that finished with outcome done has a
  // string correlationId, the audit file holds exactly one admission and one result record for that id, every requests.log line
  // parses as JSON, and the audit file verifies.
  const stateDir = scenario.environment.stateDir;
  const requestLines = requestLogLinesOf(stateDir);
  assert.deepEqual(unparsedLinesOf(requestLines), [], "every requests.log line must parse as JSON");
  const writeResult = requestLines
    .map(parseJsonLine)
    .flatMap((parsed) => (parsed.ok ? [parsed.value] : []))
    .filter((record) => field(record, "event") === "tool.result" && field(record, "tool") === "write" && field(record, "outcome") === "done")
    .at(-1);
  assert.ok(writeResult !== undefined, `requests.log must hold a tool.result line for the write with outcome done; ${String(requestLines.length)} lines were read`);
  const correlationId = field(writeResult, "correlationId");
  assert.ok(typeof correlationId === "string" && correlationId !== "", `the write's tool.result line must carry a string correlationId: ${describeValue(writeResult)}`);
  const auditFile = join(stateDir, "audit", `${sessionIdFor(scenario.inputs.workspaceRoot)}.jsonl`);
  const joined = auditLinesWithCorrelation(auditFile, correlationId);
  const phases: readonly unknown[] = joined.map((record) => field(record, "phase"));
  assert.equal(joined.length, 2, `${auditFile} must hold exactly two records for correlation id ${correlationId}; found ${String(joined.length)} (phases ${describeValue(phases)})`);
  assert.ok(phases.includes("admission") && phases.includes("result"), `the two records for correlation id ${correlationId} in ${auditFile} must be one admission and one result; phases ${describeValue(phases)}`);
  const unparsed = unparsedLinesOf(requestLines);
  assert.deepEqual(unparsed, [], `every requests.log line must parse as JSON; line number(s) ${unparsed.join(", ")} do not`);
  const verifiedAudit = await realmCli(scenario.inputs, scenario.environment, ["audit", "verify", "--file", auditFile], STATUS_TIMEOUT_MS);
  assertExit(verifiedAudit, 0, `realm audit verify --file ${auditFile} after the write`);
  // 7. The same process answers a modern request: the protocol version in _meta, resultType on every result, and the model-facing
  // content block beside structuredContent.
  const modernMeta = { "io.modelcontextprotocol/protocolVersion": MCP_MODERN_REVISION };
  const discovered = await session.request("server/discover", { _meta: modernMeta }, MCP_RESPONSE_TIMEOUT_MS);
  assert.equal(field(discovered, "resultType"), "complete", `server/discover: ${describeValue(discovered)}`);
  const supported = field(discovered, "supportedVersions");
  assert.ok(Array.isArray(supported) && supported.includes(MCP_MODERN_REVISION) && supported.includes(MCP_LEGACY_REVISION), `server/discover supportedVersions: ${describeValue(discovered)}`);
  const modernStatus = await session.request("tools/call", { name: "status", arguments: {}, _meta: modernMeta }, MCP_RESPONSE_TIMEOUT_MS);
  assert.equal(field(modernStatus, "resultType"), "complete", `modern tools/call: ${describeValue(modernStatus)}`);
  assert.equal(field(modernStatus, "isError"), false, `modern tools/call isError: ${describeValue(modernStatus)}`);
  assert.equal(field(field(modernStatus, "structuredContent"), "outcome"), "done", `modern tools/call outcome: ${describeValue(modernStatus)}`);

  // 8. Closing stdin ends the session, and realm mcp exits 0.
  session.closeInput();
  const ended = await session.waitForExit(MCP_EXIT_TIMEOUT_MS);
  assert.notEqual(ended, undefined, `realm mcp must exit within ${String(MCP_EXIT_TIMEOUT_MS / 1000)} s of its stdin closing; stderr ${session.stderr()}`);
  assert.deepEqual(ended, { code: 0, signal: null }, `realm mcp must exit 0; stderr ${session.stderr()}`);
}

void test("production live 6: realm mcp serves exec, write and read over stdio against the live sandbox", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image }, WORKSPACE_FILES);
  const session = startMcpSession(scenario.inputs, scenario.environment);
  try {
    await runMcpSession(scenario, session);
  } finally {
    // A child that is still running (a failed step, or no exit after stdin closed) is killed; the cleanup's realm down follows.
    session.kill();
  }
  await assertDownAndClean(scenario);
});

// ---- Scenario 7: MCP exec timeout ---------------------------------------------------------------------------------------

// The request bound for the call that must time out: well above the fixed 30 s per-call bound (src/tools/dispatch.ts
// TOOL_CALL_TIMEOUT_MS), so the answer the test waits for is the tool's own TOOL_TIMEOUT, not this bound.
const TOOL_TIMEOUT_REQUEST_BOUND_MS = 60_000;
// The per-call bound is a constant (30 s) and the exec runner's own deadline is 28 s; there is no per-call timeout parameter.
// The elapsed time of the timed-out call falls between these two limits.
const TOOL_TIMEOUT_MIN_ELAPSED_MS = 25_000;
const TOOL_TIMEOUT_MAX_ELAPSED_MS = 40_000;
// Longer than the per-call bound, so the workload is still running when the bound fires.
const TOOL_TIMEOUT_SLEEP_SECONDS = "45";

// `realm status` printed as its lifecycle fields. The CLI exits 0 and prints JSON for any lifecycle state.
async function statusOf(scenario: Scenario): Promise<StatusFields> {
  const status = await statusCli(scenario);
  assert.equal(status.exitCode, 0, `realm status: ${describeResult(status)}`);
  const fields = statusFieldsOf(status.stdout);
  if (fields === undefined) {
    assert.fail(`realm status must print the status JSON: ${describeResult(status)}`);
  }
  return fields;
}

void test("production live 7: an exec that outlives the per-call bound fails with a retryable TOOL_TIMEOUT and leaves the session usable", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  const session = startMcpSession(scenario.inputs, scenario.environment);
  try {
    await initializeMcp(session);
    await waitUntilServed(session);
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `the realm mcp attach must reach active: ${active.detail}; realm mcp stderr ${session.stderr()}`);

    // A raw tools/call: callTool fails the scenario on isError, and the timeout is exactly the error this scenario asserts.
    const startedAt = performance.now();
    const timedOut = await session.request("tools/call", { name: "exec", arguments: { argv: ["sleep", TOOL_TIMEOUT_SLEEP_SECONDS] } }, TOOL_TIMEOUT_REQUEST_BOUND_MS);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(field(timedOut, "isError"), true, `exec sleep ${TOOL_TIMEOUT_SLEEP_SECONDS} must return a tool error: ${describeValue(timedOut)}`);
    const failure = toolErrorOf(timedOut);
    assert.deepEqual(failure, { code: "TOOL_TIMEOUT", retryable: true }, `exec sleep ${TOOL_TIMEOUT_SLEEP_SECONDS}: ${describeValue(field(timedOut, "structuredContent"))}`);
    assert.ok(
      elapsedMs >= TOOL_TIMEOUT_MIN_ELAPSED_MS && elapsedMs <= TOOL_TIMEOUT_MAX_ELAPSED_MS,
      `the timed-out call must take between ${String(TOOL_TIMEOUT_MIN_ELAPSED_MS / 1000)} and ${String(TOOL_TIMEOUT_MAX_ELAPSED_MS / 1000)} s; it took ${String(Math.round(elapsedMs / 100) / 10)} s`,
    );

    // The session survives: the next call runs, the status is still active, and the child exits cleanly when its input closes.
    const echoed = await callTool(session, "exec", { argv: ["echo", "ok"] });
    assert.equal(field(echoed, "exitCode"), 0, `exec echo after the timeout: ${describeValue(echoed)}`);
    const echoedStdout = field(echoed, "stdout");
    assert.ok(typeof echoedStdout === "string" && echoedStdout.includes("ok"), `exec echo after the timeout must print ok: ${describeValue(echoed)}`);
    assert.equal((await statusOf(scenario)).state, "active", "realm status must still report active after the timeout");

    session.closeInput();
    const ended = await session.waitForExit(MCP_EXIT_TIMEOUT_MS);
    assert.notEqual(ended, undefined, `realm mcp must exit within ${String(MCP_EXIT_TIMEOUT_MS / 1000)} s of its stdin closing; stderr ${session.stderr()}`);
    assert.deepEqual(ended, { code: 0, signal: null }, `realm mcp must exit 0; stderr ${session.stderr()}`);
  } finally {
    session.kill();
  }
  await assertDownAndClean(scenario);
});

// ---- Scenario 8: AgentOS runner exit ------------------------------------------------------------------------------------

// The daemon's health loop runs about every 10 s; the session reaches error well within this bound after the runner is gone.
const RUNNER_EXIT_OBSERVE_TIMEOUT_MS = 45_000;
const RUNNER_EXIT_OBSERVE_INTERVAL_MS = 2_000;

void test("production live 8: after the AgentOS runner is killed the session moves to error with AGENTOS_CRASH_LOOP, and down then up recover it", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  await assertActive(scenario);

  try {
    const killed = await exec(scenario, KILL_RUNNER_ARGV);
    assertExit(killed, 0, "killing the AgentOS runner in the sandbox");
    const result = parseNodeProbe(killed.stdout);
    assert.equal(result.kind, "ok", `the runner kill must find and signal the runner: ${describeResult(killed)}`);

    // The health loop notices that the runner is gone and moves the session to error.
    const errored = await pollUntil(
      async () => {
        const status = await statusCli(scenario);
        const fields = status.exitCode === 0 ? statusFieldsOf(status.stdout) : undefined;
        const reached = fields?.state === "error" && fields.reason === "AGENTOS_CRASH_LOOP" && fields.label === "realm disconnected";
        return reached ? { done: true } : { done: false, detail: `realm status: ${describeResult(status)}` };
      },
      { timeoutMs: RUNNER_EXIT_OBSERVE_TIMEOUT_MS, intervalMs: RUNNER_EXIT_OBSERVE_INTERVAL_MS },
    );
    assert.ok(errored.ok, `realm status must report state error, reason AGENTOS_CRASH_LOOP and label realm disconnected within ${String(RUNNER_EXIT_OBSERVE_TIMEOUT_MS / 1000)} s: ${errored.detail}`);

    // Down removes the sandbox the dead runner left, and the next up starts one daemon and reaches active again.
    await assertDownAndClean(scenario);
    await assertActive(scenario);
    const replacement = await daemonPids(scenario);
    assert.equal(replacement.length, 1, `exactly one daemon process must run after the recovery; found ${String(replacement.length)} (pids: ${replacement.length === 0 ? "none" : replacement.join(", ")})`);
  } catch (error) {
    // A failed assertion still stops the stack, so the sandbox does not block the next scenario. The result is not judged and
    // the original failure is rethrown.
    await down(scenario);
    throw error;
  }

  await assertDownAndClean(scenario);
});

// ---- Scenario 9: daemon-side startup budget -----------------------------------------------------------------------------

// The smallest startup budget the policy schema admits (policy.schema.json startupBudgetMs, minimum 1).
const STARTUP_BUDGET_MIN_MS = 1;
// A create that outlives the expired budget may still finish after the failed up and leave a container, so this scenario waits
// longer for the residue than the others, and its own timeout covers two such waits.
const BUDGET_RESIDUE_TIMEOUT_MS = 180_000;
const BUDGET_SCENARIO_TIMEOUT_MS = 600_000;

// Registered last: a late create can leave a container behind, and no other scenario should start while one may still appear.
// Caveat: the Omp plugin's own 200 s startup timer is a constant, proven by unit tests. This scenario proves the daemon-side
// budget (policy.startupBudgetMs) that Omp displays: the daemon reports STARTUP_BUDGET_EXCEEDED and keeps running.
void test("production live 9: a startup budget of 1 ms fails realm up with STARTUP_BUDGET_EXCEEDED, reports error, and leaves the daemon running until down", { skip: gate, timeout: BUDGET_SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image, policyExtra: { startupBudgetMs: STARTUP_BUDGET_MIN_MS } });
  const started = await up(scenario);
  assertExit(started, 1, "realm up with a 1 ms startup budget");
  assert.match(`${started.stdout}\n${started.stderr}`, /STARTUP_BUDGET_EXCEEDED/, `realm up must give STARTUP_BUDGET_EXCEEDED: ${describeResult(started)}`);

  const fields = await statusOf(scenario);
  assert.equal(fields.state, "error", `realm status state: ${JSON.stringify(fields)}`);
  assert.equal(fields.label, "realm disconnected", `realm status label: ${JSON.stringify(fields)}`);
  assert.equal(fields.reason, "STARTUP_BUDGET_EXCEEDED", `realm status reason: ${JSON.stringify(fields)}`);
  // The session continues: the daemon that reported the expiry is still running.
  const pids = await daemonPids(scenario);
  assert.equal(pids.length, 1, `the daemon must still run after the expired budget; found ${String(pids.length)} (pids: ${pids.length === 0 ? "none" : pids.join(", ")})`);

  const stopped = await down(scenario);
  assertExit(stopped, 0, "realm down after the expired budget");
  let residue = await waitForNoResidue(scenario.inputs, [sandboxOf(scenario)], BUDGET_RESIDUE_TIMEOUT_MS);
  if (!residue.ok) {
    // The late create may have finished after the first down; one more down removes what it left. Its own result is not judged:
    // the residue wait below is the verdict.
    await down(scenario);
    residue = await waitForNoResidue(scenario.inputs, [sandboxOf(scenario)], BUDGET_RESIDUE_TIMEOUT_MS);
  }
  assert.ok(residue.ok, `residue after realm down with an expired budget: ${residue.detail}`);
});

const GATEWAY_UNIT = process.env["REALM_LIVE_GATEWAY_UNIT"] ?? "realm-openshell-gateway.service";

void test("production live 10: a stopped gateway is OPENSHELL_GATEWAY_LOST, not AGENTOS_CRASH_LOOP, and the daemon listens only on its Unix socket", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  let stopped = false;
  // The shared gateway must come back whatever happens below. The restart runs in this finally, inside the test body, before the
  // scenario cleanup runs, and a failed restart is retried here rather than left to a hook that may run after the cleanup.
  // The driver unit requires the gateway unit, so the gateway stop also stops the driver and a gateway start does not bring it
  // back. restoreStack starts both and waits for the driver to finish adopting; without a serving driver the gateway cannot delete the
  // sandbox and `realm down` fails with AGENTOS_STOP_FAILED.
  const driverUnit = process.env[DRIVER_UNIT_VARIABLE];
  const systemctlUser = (verb: string, unit: string): Promise<CommandResult> =>
    runCommand("systemctl", ["--user", verb, unit], { env: scenario.environment.cliEnvironment, timeoutMs: 30_000, cwd: tmpdir() });
  const unitControl: UnitControl = {
    isActive: async (unit) => (await systemctlUser("is-active", unit)).exitCode === 0,
    start: async (unit) => (await systemctlUser("start", unit)).exitCode === 0,
    // The driver listens on its socket before it adopts its sandboxes and prints this line only afterwards; the concrete
    // socket path keeps another driver's line from counting.
    driverReady: async (unit, sinceEpochSec) => {
      const journal = await runCommand(
        "journalctl",
        ["--user", "-u", unit, "-o", "cat", "-g", "listening on", "--since", `@${String(sinceEpochSec)}`, "--no-pager"],
        { env: scenario.environment.cliEnvironment, timeoutMs: 30_000, cwd: tmpdir() },
      );
      const socketPath = scenario.inputs.driverSocketPath;
      return journal.exitCode === 0 && journal.stdout.includes(socketPath === undefined ? "realm compute driver realm listening on" : `listening on ${socketPath}`);
    },
  };
  const driverWasActive = driverUnit !== undefined && driverUnit !== "" && (await unitControl.isActive(driverUnit));
  const restoreGateway = async (): Promise<string> => {
    if (!stopped) {
      return "";
    }
    const restored = await restoreStack(unitControl, {
      gatewayUnit: GATEWAY_UNIT,
      ...(driverUnit === undefined || driverUnit === "" ? {} : { driverUnit }),
      driverWasActive,
      ...(scenario.inputs.driverSocketPath === undefined ? {} : { driverSocketPath: scenario.inputs.driverSocketPath }),
    });
    if (restored.ok) {
      stopped = false;
    }
    return restored.ok ? "" : restored.detail;
  };
  try {
    await assertActive(scenario);
    const started = await daemonPids(scenario);
    assert.equal(started.length, 1, `exactly one daemon must run; found ${String(started.length)}`);
    const daemonPid = started[0];
    assert.ok(daemonPid !== undefined, "the daemon pid");
    const sockets = listeningSocketsOf(daemonPid);
    assert.deepEqual(sockets.tcp, [], `the daemon must not listen on TCP: ${sockets.tcp.join(", ")}`);
    assert.deepEqual(sockets.udp, [], `the daemon must not listen on UDP: ${sockets.udp.join(", ")}`);
    assert.equal(sockets.unix.length, 1, `the daemon must have one Unix socket: ${sockets.unix.join(", ")}`);

    // Set before the stop runs: a stop that fails or times out can still leave the unit down, so the finally must try to start it.
    stopped = true;
    const stop = await runCommand("systemctl", ["--user", "stop", GATEWAY_UNIT], {
      env: scenario.environment.cliEnvironment,
      timeoutMs: 30_000,
      cwd: tmpdir(),
    });
    assertExit(stop, 0, `systemctl --user stop ${GATEWAY_UNIT}`);
    let sawCrashLoop = false;
    const errored = await pollUntil(
      async () => {
        const status = await statusCli(scenario);
        const fields = status.exitCode === 0 ? statusFieldsOf(status.stdout) : undefined;
        if (fields?.reason === "AGENTOS_CRASH_LOOP") {
          sawCrashLoop = true;
        }
        const reached = fields?.state === "error" && fields.reason === "OPENSHELL_GATEWAY_LOST" && fields.label === "realm disconnected";
        return reached ? { done: true } : { done: false, detail: `realm status: ${describeResult(status)}` };
      },
      { timeoutMs: RUNNER_EXIT_OBSERVE_TIMEOUT_MS, intervalMs: RUNNER_EXIT_OBSERVE_INTERVAL_MS },
    );
    assert.equal(sawCrashLoop, false, "a stopped gateway must not be reported as AGENTOS_CRASH_LOOP");
    assert.ok(errored.ok, `realm status must report OPENSHELL_GATEWAY_LOST within ${String(RUNNER_EXIT_OBSERVE_TIMEOUT_MS / 1000)} s: ${errored.detail}`);
    const metrics = await realmCli(scenario.inputs, scenario.environment, ["metrics", "--workspace", scenario.inputs.workspaceRoot], STATUS_TIMEOUT_MS);
    assertExit(metrics, 0, "realm metrics after the gateway stop");
    const snap = JSON.parse(metrics.stdout) as { healthProbeFailures?: readonly { code?: string; count?: number }[] };
    const lost = snap.healthProbeFailures?.find((row) => row.code === "OPENSHELL_GATEWAY_LOST");
    assert.ok(lost !== undefined && (lost.count ?? 0) >= 1, `realm metrics must count OPENSHELL_GATEWAY_LOST: ${metrics.stdout}`);

    const restoreFailure = await restoreGateway();
    assert.equal(restoreFailure, "", "the gateway and driver units must start again and the driver socket must accept");
    assert.equal(stopped, false, "the gateway unit must start again");
    await assertDownAndClean(scenario);
    await assertActive(scenario);
    await assertDownAndClean(scenario);
  } finally {
    await restoreGateway();
  }
});

// ---- Scenario 11: two projects ------------------------------------------------------------------------------------------

const MARKER_NAME = "marker.txt";
const ONLY_IN_A_NAME = "only-in-a.txt";
const MARKER_IN_A = "marker written for project A";
const MARKER_IN_B = "marker written for project B";
const INSPECT_TIMEOUT_MS = 30_000;
const TEARDOWN_INTERVAL_MS = 2_000;

interface Mount {
  readonly source: string;
  readonly destination: string;
}

// The mounts of the one container that carries sandboxName, as podman reports them (Source and Destination).
async function mountsOfSandbox(liveInputs: LiveInputs, sandboxName: string): Promise<readonly Mount[]> {
  const containers = await itemsOf(listSandboxContainers(liveInputs, sandboxName), `the ${sandboxName} containers`);
  assert.equal(containers.length, 1, `exactly one ${sandboxName} container must exist; found ${String(containers.length)}`);
  const containerId = containers[0];
  assert.ok(containerId !== undefined, `the id of the ${sandboxName} container`);
  const inspected = await runCommand("podman", ["inspect", "--format", "{{json .Mounts}}", containerId], {
    env: liveInputs.hostEnvironment,
    timeoutMs: INSPECT_TIMEOUT_MS,
    cwd: tmpdir(),
  });
  assertExit(inspected, 0, `podman inspect ${containerId}`);
  const reported: unknown = JSON.parse(inspected.stdout);
  assert.ok(Array.isArray(reported), `podman inspect must report a mount list: ${describeValue(reported)}`);
  return reported.map((mount: unknown): Mount => {
    const source = field(mount, "Source");
    const destination = field(mount, "Destination");
    assert.ok(typeof source === "string" && typeof destination === "string", `a mount must carry Source and Destination: ${describeValue(mount)}`);
    return { source, destination };
  });
}

// Two projects under one configured root. Each gets its own sandbox, session and /workspace: a write in one is absent from the
// other, and down of one leaves the other active with its sandbox answering. Gated like every scenario here, so a default run skips it.
void test("production live: two projects get their own sandboxes, workspaces and sessions, and down of one leaves the other active", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const liveInputs = inputs();
  const environment = createScenarioEnvironment(liveInputs, { image: liveInputs.image });
  const scenario: Scenario = { inputs: liveInputs, environment };
  const projectA = join(liveInputs.workspaceRoot, "project-a");
  const projectB = join(liveInputs.workspaceRoot, "project-b");
  mkdirSync(projectA);
  mkdirSync(projectB);
  const idA = sessionIdOfWorkspace(realpathSync(projectA));
  const idB = sessionIdOfWorkspace(realpathSync(projectB));
  const sandboxA = sandboxNameOfSession(idA);
  const sandboxB = sandboxNameOfSession(idB);

  // Cleanup runs whatever the body reached: down of each project (its result is not judged here), removal of the project
  // directories and the scenario's temporary directory, then the residue wait for the two sandboxes this scenario named.
  t.after(async () => {
    await down(scenario, projectA);
    await down(scenario, projectB);
    rmSync(projectA, { recursive: true, force: true });
    rmSync(projectB, { recursive: true, force: true });
    restoreSharedPolicy(environment);
    removeSharedStateCreatedBy(environment);
    rmSync(environment.root, { recursive: true, force: true });
    const outcome = await waitForNoResidue(liveInputs, [sandboxA, sandboxB]);
    assert.ok(outcome.ok, `residue after the two-project cleanup: ${outcome.detail}`);
  });
  writeFileSync(join(projectA, MARKER_NAME), MARKER_IN_A);
  writeFileSync(join(projectB, MARKER_NAME), MARKER_IN_B);

  // (1) Project A comes up, and its status reports active with its own session id.
  const upA = await realmCli(liveInputs, environment, ["up", "--workspace", projectA], UP_TIMEOUT_MS);
  assertExit(upA, 0, "realm up --workspace A");
  const statusA = await realmCliWithWorkspace(liveInputs, environment, ["status"], projectA, STATUS_TIMEOUT_MS);
  assertExit(statusA, 0, "realm status --workspace A");
  assert.equal(stateOfStatus(statusA.stdout), "active", `realm status --workspace A: ${describeResult(statusA)}`);
  assert.equal(field(JSON.parse(statusA.stdout) as unknown, "sessionId"), idA, "realm status must report A's session id");

  // (2) Project B comes up under the same root, with a different session id.
  const upB = await realmCli(liveInputs, environment, ["up", "--workspace", projectB], UP_TIMEOUT_MS);
  assertExit(upB, 0, "realm up --workspace B");
  const statusB = await realmCliWithWorkspace(liveInputs, environment, ["status"], projectB, STATUS_TIMEOUT_MS);
  assertExit(statusB, 0, "realm status --workspace B");
  assert.equal(stateOfStatus(statusB.stdout), "active", `realm status --workspace B: ${describeResult(statusB)}`);
  assert.equal(field(JSON.parse(statusB.stdout) as unknown, "sessionId"), idB, "realm status must report B's session id");
  assert.notEqual(idA, idB, "the two projects must have different session ids");

  // (3) Each sandbox has one mount at /workspace, and its source is its own project's canonical path.
  const workspaceMountsA = (await mountsOfSandbox(liveInputs, sandboxA)).filter((mount) => mount.destination === SANDBOX_WORKSPACE_PATH);
  const workspaceMountsB = (await mountsOfSandbox(liveInputs, sandboxB)).filter((mount) => mount.destination === SANDBOX_WORKSPACE_PATH);
  assert.equal(workspaceMountsA.length, 1, `${sandboxA} must carry exactly one mount at ${SANDBOX_WORKSPACE_PATH}`);
  assert.equal(workspaceMountsB.length, 1, `${sandboxB} must carry exactly one mount at ${SANDBOX_WORKSPACE_PATH}`);
  const sourceA = workspaceMountsA[0]?.source;
  const sourceB = workspaceMountsB[0]?.source;
  assert.equal(sourceA, realpathSync(projectA), `${sandboxA}'s ${SANDBOX_WORKSPACE_PATH} must be project A`);
  assert.equal(sourceB, realpathSync(projectB), `${sandboxB}'s ${SANDBOX_WORKSPACE_PATH} must be project B`);
  assert.notEqual(sourceA, sourceB, "the two sandboxes must mount different sources");

  // (4) Inside each sandbox, /workspace/marker.txt holds that project's bytes.
  const markerPath = `${SANDBOX_WORKSPACE_PATH}/${MARKER_NAME}`;
  const markerInA = await sandboxExec(liveInputs, idA, ["cat", markerPath]);
  assertExit(markerInA, 0, "cat the marker in A's sandbox");
  assert.equal(markerInA.stdout, MARKER_IN_A, "A's sandbox must read A's marker");
  const markerInB = await sandboxExec(liveInputs, idB, ["cat", markerPath]);
  assertExit(markerInB, 0, "cat the marker in B's sandbox");
  assert.equal(markerInB.stdout, MARKER_IN_B, "B's sandbox must read B's marker");

  // (5) A file written in A's sandbox is absent from B's sandbox and from B's project directory on the host.
  const onlyInAPath = `${SANDBOX_WORKSPACE_PATH}/${ONLY_IN_A_NAME}`;
  assertExit(await sandboxExec(liveInputs, idA, ["sh", "-c", WRITE_SCRIPT, "sh", "only in A", onlyInAPath]), 0, "write only-in-a.txt in A's sandbox");
  assertExit(await sandboxExec(liveInputs, idB, ["test", "!", "-e", onlyInAPath]), 0, "only-in-a.txt must be absent from B's sandbox");
  assert.equal(existsSync(join(projectB, ONLY_IN_A_NAME)), false, "only-in-a.txt must be absent from B's project directory on the host");

  // (6) down of A removes its sandbox, session record and registry entry, and keeps its audit file. B stays active, and its
  // sandbox still answers with its own marker.
  assertExit(await down(scenario, projectA), 0, "realm down --workspace A");
  const absentA = await pollUntil(
    async () => {
      const containers = await listSandboxContainers(liveInputs, sandboxA);
      const sandboxes = await listSandboxesNamed(liveInputs, sandboxA);
      if (!containers.ok || !sandboxes.ok) {
        return { done: false, detail: `listing ${sandboxA} failed` };
      }
      const remaining = containers.items.length + sandboxes.items.length;
      return remaining === 0 ? { done: true } : { done: false, detail: `${String(remaining)} item(s) of ${sandboxA} remain` };
    },
    { timeoutMs: RESIDUE_TIMEOUT_MS, intervalMs: TEARDOWN_INTERVAL_MS },
  );
  assert.ok(absentA.ok, `A's sandbox must be gone after realm down --workspace A: ${absentA.detail}`);
  assert.equal(existsSync(join(sessionsDirOf(environment.stateDir), recordFileName(idA))), false, "A's session record must be gone after down");
  assert.equal(existsSync(join(workspaceRegistryDirOf(environment.stateDir), recordFileName(idA))), false, "A's registry entry must be gone after down");
  assert.equal(existsSync(join(environment.stateDir, "audit", `${idA}.jsonl`)), true, "A's audit file must be kept after down");
  const statusBAfter = await realmCliWithWorkspace(liveInputs, environment, ["status"], projectB, STATUS_TIMEOUT_MS);
  assertExit(statusBAfter, 0, "realm status --workspace B after down of A");
  assert.equal(stateOfStatus(statusBAfter.stdout), "active", `B must stay active after down of A: ${describeResult(statusBAfter)}`);
  const markerStillInB = await sandboxExec(liveInputs, idB, ["cat", markerPath]);
  assertExit(markerStillInB, 0, "cat the marker in B's sandbox after down of A");
  assert.equal(markerStillInB.stdout, MARKER_IN_B, "B's sandbox must still answer with B's marker");
});

// ---- Scenario 11: a container whose pids limit no longer matches its profile is judged by the verifier at the next start -------------

void test("production live 11: a container whose pids limit no longer matches its profile is destroyed at the next start, and the sandbox is created again", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  await assertActive(scenario);
  const sandbox = sandboxOf(scenario);
  const before = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers before the crash`);
  assert.equal(before.length, 1, `exactly one ${sandbox} container must exist before the crash; found ${String(before.length)}`);
  const conformingId = before[0];
  assert.ok(conformingId !== undefined && conformingId !== "", "the id of the conforming container");

  try {
    // The container keeps its id, so its session record still names it and the reap calls the verifier. The pids limit now differs from
    // the profile's pids-limit property (hardening.ts). A replacement with a new id would have no record, and no verifier would run.
    const changed = await podmanCli(scenario.inputs, ["update", "--pids-limit", "100", conformingId]);
    assertExit(changed, 0, "changing the pids limit of the conforming container");
    await crashDaemon(scenario);

    const restarted = await up(scenario);
    assertExit(restarted, 0, "realm up after the daemon crash");
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `realm status must reach active after the restart: ${active.detail}`);

    // The verifier fails the container, the reap removes it and deletes its record, and the sandbox is created again as a new container.
    const recreated = await pollUntil(
      async () => {
        const containers = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers`);
        return containers.length === 1 && containers[0] !== conformingId
          ? { done: true }
          : { done: false, detail: `containers ${containers.join(", ") || "none"}; ${conformingId} must be gone` };
      },
      { timeoutMs: CRASH_OBSERVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(recreated.ok, `exactly one new ${sandbox} container must replace the verifier-failed one: ${recreated.detail}`);

    // The restarted daemon's startup record counts the removal and names the container, and the status notice reports the destruction.
    const daemonLog = readFileSync(join(scenario.environment.stateDir, "daemon.log"), "utf8");
    const startup = startupRecordOf(daemonLog);
    assert.ok(startup !== undefined, "daemon.log must hold a daemon.startup record");
    assert.equal(startup["containersRemoved"], 1, `the restart must remove exactly the verifier-failed container: ${JSON.stringify(startup)}`);
    assert.equal(startup["recordsDeleted"], 1, `the restart must delete exactly its record: ${JSON.stringify(startup)}`);
    assert.ok(removedIdsOf(startup).some((id) => id.startsWith(conformingId)), `daemon.startup must name ${conformingId}: ${JSON.stringify(startup)}`);
    assert.ok(removedCausesOf(startup).some((removal) => removal.containerId.startsWith(conformingId) && removal.cause === "pids-limit"), `daemon.startup must name ${conformingId} with its failed property pids-limit: ${JSON.stringify(startup)}`);
    const status = await statusCli(scenario);
    assertExit(status, 0, "realm status after the restart");
    const notice = noticeOfStatus(status.stdout);
    assert.ok(notice?.includes("destroyed at startup: 1 container(s), 1 session record(s)"), `realm status must report the destruction: ${describeResult(status)}`);
  } catch (error) {
    await up(scenario);
    throw error;
  }

  await assertDownAndClean(scenario);
});

// ---- Scenario 12: the scratch volume ------------------------------------------------------------------------------------------------

const SCRATCH_TEXT = "scratch survives the restart";

void test("production live 12: a scratch file survives a daemon restart, and down removes the scratch volume", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image });
  await assertActive(scenario);
  const volume = scratchVolumeNameOf(sessionIdFor(scenario.inputs.workspaceRoot));
  const scratchFile = `${HARDENING_PROFILE.scratchDestination}/marker.txt`;
  const written = await exec(scenario, ["sh", "-c", `printf '%s' '${SCRATCH_TEXT}' > ${scratchFile}`]);
  assertExit(written, 0, "writing the scratch marker");
  assert.equal(await volumeExists(scenario.inputs, volume), true, `the scratch volume ${volume} must exist while the sandbox runs`);

  try {
    await crashDaemon(scenario);
    const restarted = await up(scenario);
    assertExit(restarted, 0, "realm up after the daemon crash");
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `realm status must reach active after the restart: ${active.detail}`);
    const read = await exec(scenario, ["cat", scratchFile]);
    assertExit(read, 0, "reading the scratch marker after the restart");
    assert.equal(read.stdout, SCRATCH_TEXT, "the scratch file must survive the daemon restart");
  } catch (error) {
    await up(scenario);
    throw error;
  }

  await assertDownAndClean(scenario);
  assert.equal(await volumeExists(scenario.inputs, volume), false, `down must remove the scratch volume ${volume}`);
});

// ---- Scenario 13: the snapshot round trip -------------------------------------------------------------------------------------------

const SNAPSHOT_ID = "snapshot-one";
const SNAPSHOT_KEEP = "snapshot-keep.txt";
const SNAPSHOT_DELETE = "snapshot-delete.txt";
const SNAPSHOT_EXTRA = "snapshot-extra.txt";

void test("production live 13: a checkpoint restores the workspace byte for byte after its files change", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image }, [SNAPSHOT_KEEP, SNAPSHOT_DELETE, SNAPSHOT_EXTRA]);
  const workspace = scenario.inputs.workspaceRoot;
  // The checkpoint lives in the shared host state root. It is removed whatever happens here, so the next run can take the same id.
  t.after(() => {
    rmSync(join(scenario.environment.stateDir, "checkpoints", sessionIdFor(workspace), SNAPSHOT_ID), { recursive: true, force: true });
  });
  await assertActive(scenario);
  const rootBefore = statSync(workspace);
  writeFileSync(join(workspace, SNAPSHOT_KEEP), "before the snapshot");
  writeFileSync(join(workspace, SNAPSHOT_DELETE), "deleted after the snapshot");

  // A checkpoint is taken and restored only with the sandbox stopped (src/session/checkpoint.ts, the stopped-sandbox check).
  assertExit(await down(scenario), 0, "realm down before the checkpoint");
  const created = await realmCli(scenario.inputs, scenario.environment, ["checkpoint", "create", "--workspace", workspace, "--id", SNAPSHOT_ID], STATUS_TIMEOUT_MS);
  assertExit(created, 0, "realm checkpoint create");

  // The workspace changes after the snapshot: one file is overwritten, one is removed, and one is added.
  writeFileSync(join(workspace, SNAPSHOT_KEEP), "after the snapshot");
  rmSync(join(workspace, SNAPSHOT_DELETE), { force: true });
  writeFileSync(join(workspace, SNAPSHOT_EXTRA), "added after the snapshot");

  const restored = await realmCli(scenario.inputs, scenario.environment, ["checkpoint", "restore", "--workspace", workspace, "--id", SNAPSHOT_ID], STATUS_TIMEOUT_MS);
  assertExit(restored, 0, "realm checkpoint restore");
  assert.equal(readFileSync(join(workspace, SNAPSHOT_KEEP), "utf8"), "before the snapshot", "the overwritten file must be restored");
  assert.equal(readFileSync(join(workspace, SNAPSHOT_DELETE), "utf8"), "deleted after the snapshot", "the removed file must be restored");
  assert.equal(existsSync(join(workspace, SNAPSHOT_EXTRA)), false, "the file added after the snapshot must be removed");
  // The restore keeps the workspace root's device and inode, and the restored file lives on that device.
  const rootAfter = statSync(workspace);
  assert.equal(rootAfter.dev, rootBefore.dev, "the workspace root must stay on its device");
  assert.equal(rootAfter.ino, rootBefore.ino, "the workspace root must keep its inode");
  assert.equal(statSync(join(workspace, SNAPSHOT_KEEP)).dev, rootBefore.dev, "the restored file must be on the root's device");

  // The restored workspace is what the sandbox sees when it starts again.
  await assertActive(scenario);
  const seen = await exec(scenario, ["cat", `${SANDBOX_WORKSPACE_PATH}/${SNAPSHOT_KEEP}`]);
  assertExit(seen, 0, "reading the restored file from the sandbox");
  assert.equal(seen.stdout, "before the snapshot", "the sandbox must see the restored file");
  await assertDownAndClean(scenario, [SNAPSHOT_KEEP, SNAPSHOT_DELETE, SNAPSHOT_EXTRA]);
});

// ---- Scenario 19a: the compute driver restarts while the daemon keeps running ----------------------------------------------------

// The systemd user unit of the running compute driver. The operator names it in REALM_LIVE_DRIVER_UNIT when the live window
// authorizes this restart; without it the scenario skips and names the variable. The scenario restarts only this unit, and it
// starts the unit again on every path out of the body.
const DRIVER_UNIT_VARIABLE = "REALM_LIVE_DRIVER_UNIT";
const DRIVER_CALL_TIMEOUT_MS = 60_000;
const DRIVER_RESTART_TIMEOUT_MS = 120_000;

function driverRestartSkipReason(): string | false {
  if (gate !== false) {
    return gate;
  }
  if ((process.env[DRIVER_UNIT_VARIABLE] ?? "") === "") {
    return `${DRIVER_UNIT_VARIABLE} is not set; name the compute driver's systemd user unit to authorize its restart`;
  }
  return false;
}

const driverRestartSkip = driverRestartSkipReason();

function driverUnitOf(): string {
  const unit = process.env[DRIVER_UNIT_VARIABLE];
  if (unit === undefined || unit === "") {
    throw new Error(`${DRIVER_UNIT_VARIABLE} must be set`);
  }
  return unit;
}

// The main pid of a systemd user unit, or 0 when the unit has none.
async function unitMainPid(inputs: LiveInputs, unit: string): Promise<number> {
  const shown = await runCommand("systemctl", ["--user", "show", "--property=MainPID", "--value", unit], {
    env: inputs.hostEnvironment,
    timeoutMs: DRIVER_CALL_TIMEOUT_MS,
    cwd: tmpdir(),
  });
  assertExit(shown, 0, `systemctl --user show ${unit}`);
  const pid = Number.parseInt(shown.stdout.trim(), 10);
  return Number.isInteger(pid) ? pid : 0;
}

// The pids whose parent is pid. The driver runs each sandbox supervisor as its child (src/runtime/driver/supervisor.ts), and ps
// exits 1 when no process matches, which is an empty answer, not a failure.
async function childPidsOf(inputs: LiveInputs, pid: number): Promise<readonly number[]> {
  const listed = await runCommand("ps", ["--ppid", String(pid), "-o", "pid="], {
    env: inputs.hostEnvironment,
    timeoutMs: DRIVER_CALL_TIMEOUT_MS,
    cwd: tmpdir(),
  });
  assert.ok(listed.exitCode === 0 || listed.exitCode === 1, `listing the children of ${String(pid)}: ${describeResult(listed)}`);
  return listed.stdout
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((value) => Number.isInteger(value));
}

const DRIVER_MARKER_FILE = "driver-marker.txt";
const DRIVER_MARKER_TEXT = "kept across the driver restart";
void test("production live 19 driver-restart", { skip: driverRestartSkip, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const unit = driverUnitOf();
  const scenario = startScenario(t, { image: inputs().image }, [DRIVER_MARKER_FILE]);
  await assertActive(scenario);
  const sandbox = sandboxOf(scenario);
  const volume = scratchVolumeNameOf(sessionIdFor(scenario.inputs.workspaceRoot));
  writeFileSync(join(scenario.inputs.workspaceRoot, DRIVER_MARKER_FILE), DRIVER_MARKER_TEXT);

  // Before: one daemon, the driver and its supervisor, one sandbox container and its scratch volume.
  const daemonBefore = await daemonPids(scenario);
  assert.equal(daemonBefore.length, 1, `exactly one daemon must run before the driver restart; found ${String(daemonBefore.length)}`);
  const containersBefore = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers before the driver restart`);
  assert.equal(containersBefore.length, 1, `exactly one ${sandbox} container must exist before the driver restart; found ${String(containersBefore.length)}`);
  const driverBefore = await unitMainPid(scenario.inputs, unit);
  assert.ok(driverBefore > 0, `${unit} must have a main process before the restart`);
  const supervisorsBefore = await childPidsOf(scenario.inputs, driverBefore);
  assert.ok(supervisorsBefore.length >= 1, `the driver must run a sandbox supervisor before the restart: ${JSON.stringify(supervisorsBefore)}`);
  assert.equal(await volumeExists(scenario.inputs, volume), true, `the scratch volume ${volume} must exist before the restart`);

  try {
    assertExit(await runCommand("systemctl", ["--user", "restart", unit], { env: scenario.inputs.hostEnvironment, timeoutMs: DRIVER_RESTART_TIMEOUT_MS, cwd: tmpdir() }), 0, `systemctl --user restart ${unit}`);
    const replaced = await pollUntil(
      async () => {
        const pid = await unitMainPid(scenario.inputs, unit);
        return pid > 0 && pid !== driverBefore
          ? { done: true }
          : { done: false, detail: `${unit} main pid is ${String(pid)}; a new process must replace ${String(driverBefore)}` };
      },
      { timeoutMs: ACTIVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(replaced.ok, `the driver must be replaced by a new process: ${replaced.detail}`);
    const driverAfter = await unitMainPid(scenario.inputs, unit);

    // The restarted driver rebuilds its supervisor for the kept sandbox, so it runs one again.
    const respawned = await pollUntil(
      async () => {
        const children = await childPidsOf(scenario.inputs, driverAfter);
        return children.length >= 1 ? { done: true } : { done: false, detail: `pid ${String(driverAfter)} has no sandbox supervisor yet` };
      },
      { timeoutMs: ACTIVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(respawned.ok, `the restarted driver must respawn its sandbox supervisor: ${respawned.detail}`);

    // The daemon was not touched: same process, same container, same scratch volume, and the workload still answers. The gateway shows
    // the sandbox as not ready until the new supervisor attaches, so the workload read is polled to the active bound, and the status
    // is read after it: the daemon's health re-attach runs the runner again once its probe has seen the restart.
    let marker = await exec(scenario, ["cat", `${SANDBOX_WORKSPACE_PATH}/${DRIVER_MARKER_FILE}`]);
    const answered = await pollUntil(
      async () => {
        marker = await exec(scenario, ["cat", `${SANDBOX_WORKSPACE_PATH}/${DRIVER_MARKER_FILE}`]);
        return marker.exitCode === 0 ? { done: true } : { done: false, detail: `exit ${String(marker.exitCode)}; stderr ${marker.stderr.slice(0, 200)}` };
      },
      { timeoutMs: ACTIVE_TIMEOUT_MS, intervalMs: CRASH_OBSERVE_INTERVAL_MS },
    );
    assert.ok(answered.ok, `the workload must answer after the driver restart: ${answered.detail}`);
    assert.equal(marker.stdout, DRIVER_MARKER_TEXT, "the workload must answer with the marker unchanged after the driver restart");
    const active = await waitForActive(scenario.inputs, scenario.environment, ACTIVE_TIMEOUT_MS);
    assert.ok(active.ok, `realm status must reach active after the driver restart: ${active.detail}`);
    const daemonAfter = await daemonPids(scenario);
    assert.deepEqual(daemonAfter, daemonBefore, "the daemon must be the same process after the driver restart");
    const containersAfter = await itemsOf(listSandboxContainers(scenario.inputs, sandbox), `the ${sandbox} containers after the driver restart`);
    assert.deepEqual(containersAfter, containersBefore, "the driver restart must keep the same container, with no duplicate");
    assert.equal(await volumeExists(scenario.inputs, volume), true, `the scratch volume ${volume} must survive the driver restart`);
  } catch (error) {
    await up(scenario);
    throw error;
  } finally {
    // The original service is restored on every path: starting an active unit is a no-op.
    assertExit(await runCommand("systemctl", ["--user", "start", unit], { env: scenario.inputs.hostEnvironment, timeoutMs: DRIVER_RESTART_TIMEOUT_MS, cwd: tmpdir() }), 0, `restoring ${unit}`);
  }

  await assertDownAndClean(scenario, [DRIVER_MARKER_FILE]);
  assert.equal(await volumeExists(scenario.inputs, volume), false, `down must remove the scratch volume ${volume}`);
});

// ---- Scenario 19b: a stopped project checkpoints and restores with no registration ----------------------------------------------

const ROUNDTRIP_ID = "roundtrip-one";
const ROUNDTRIP_BINARY = "roundtrip-binary.bin";
const ROUNDTRIP_NESTED_DIR = "roundtrip-nested";
const ROUNDTRIP_NESTED_FILE = `${ROUNDTRIP_NESTED_DIR}/inner.txt`;
const ROUNDTRIP_DELETE = "roundtrip-delete.txt";
const ROUNDTRIP_EXTRA = "roundtrip-extra.txt";
const ROUNDTRIP_BINARY_MODE = 0o751;

void test("production live 19 checkpoint-roundtrip", { skip: gate, timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const scenario = startScenario(t, { image: inputs().image }, [ROUNDTRIP_BINARY, ROUNDTRIP_DELETE, ROUNDTRIP_EXTRA]);
  const workspace = scenario.inputs.workspaceRoot;
  const sessionId = sessionIdFor(workspace);
  const registryEntry = join(workspaceRegistryDirOf(scenario.environment.stateDir), `${sessionId}.json`);
  // The checkpoint lives in the shared host state root, so it is removed here whatever happens, and the next run can take the same id.
  t.after(() => {
    rmSync(checkpointDirOf(scenario.environment.stateDir, sessionId, ROUNDTRIP_ID), { recursive: true, force: true });
  });
  const binary = Buffer.from(Array.from({ length: 1024 }, (_, index) => (index * 7) % 256));

  // The project is up first, so a registry entry exists; down must remove it, and the checkpoint then runs with none.
  await assertActive(scenario);
  assert.equal(existsSync(registryEntry), true, "realm up must hold a registry entry for the project");
  writeFileSync(join(workspace, ROUNDTRIP_BINARY), binary);
  chmodSync(join(workspace, ROUNDTRIP_BINARY), ROUNDTRIP_BINARY_MODE);
  mkdirSync(join(workspace, ROUNDTRIP_NESTED_DIR));
  writeFileSync(join(workspace, ROUNDTRIP_NESTED_FILE), "nested before the checkpoint");
  writeFileSync(join(workspace, ROUNDTRIP_DELETE), "deleted after the checkpoint");
  const rootBefore = statSync(workspace);

  try {
    assertExit(await down(scenario), 0, "realm down before the checkpoint");
    assert.equal(existsSync(registryEntry), false, "a stopped project must hold no registry entry");

    const created = await realmCli(scenario.inputs, scenario.environment, ["checkpoint", "create", "--workspace", workspace, "--id", ROUNDTRIP_ID], STATUS_TIMEOUT_MS);
    assertExit(created, 0, "realm checkpoint create on the stopped project");
    assert.equal(existsSync(registryEntry), false, "the checkpoint must register nothing");

    // Changes after the checkpoint: the binary is rewritten with a new mode, the nested file changes, one file is deleted and one added.
    writeFileSync(join(workspace, ROUNDTRIP_BINARY), "changed after the checkpoint");
    chmodSync(join(workspace, ROUNDTRIP_BINARY), 0o600);
    writeFileSync(join(workspace, ROUNDTRIP_NESTED_FILE), "nested changed after the checkpoint");
    rmSync(join(workspace, ROUNDTRIP_DELETE), { force: true });
    writeFileSync(join(workspace, ROUNDTRIP_EXTRA), "added after the checkpoint");

    const restored = await realmCli(scenario.inputs, scenario.environment, ["checkpoint", "restore", "--workspace", workspace, "--id", ROUNDTRIP_ID], STATUS_TIMEOUT_MS);
    assertExit(restored, 0, "realm checkpoint restore on the stopped project");
    assert.deepEqual(readFileSync(join(workspace, ROUNDTRIP_BINARY)), binary, "the binary must return byte for byte");
    assert.equal((statSync(join(workspace, ROUNDTRIP_BINARY)).mode & 0o7777).toString(8), ROUNDTRIP_BINARY_MODE.toString(8), "the binary's mode must return");
    assert.equal(readFileSync(join(workspace, ROUNDTRIP_NESTED_FILE), "utf8"), "nested before the checkpoint", "the nested file must return");
    assert.equal(readFileSync(join(workspace, ROUNDTRIP_DELETE), "utf8"), "deleted after the checkpoint", "the deleted file must return");
    assert.equal(existsSync(join(workspace, ROUNDTRIP_EXTRA)), false, "the file added after the checkpoint must be removed");
    // The restore keeps the workspace root's device and inode, and the restored file lives on that device.
    const rootAfter = statSync(workspace);
    assert.equal(rootAfter.dev, rootBefore.dev, "the workspace root must stay on its device");
    assert.equal(rootAfter.ino, rootBefore.ino, "the workspace root must keep its inode");
    assert.equal(statSync(join(workspace, ROUNDTRIP_NESTED_FILE)).dev, rootBefore.dev, "the restored nested file must be on the root's device");
    assert.equal(existsSync(registryEntry), false, "the restore must register nothing");
  } finally {
    for (const name of [ROUNDTRIP_BINARY, ROUNDTRIP_DELETE, ROUNDTRIP_EXTRA]) {
      rmSync(join(workspace, name), { force: true });
    }
    rmSync(join(workspace, ROUNDTRIP_NESTED_DIR), { recursive: true, force: true });
  }
  const outcome = await waitForNoResidue(scenario.inputs, [sandboxOf(scenario)]);
  assert.ok(outcome.ok, `residue after the stopped checkpoint round trip: ${outcome.detail}`);
});
