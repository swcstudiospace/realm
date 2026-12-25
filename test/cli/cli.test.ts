// CLI tests (CLI-01, CLI-02; P6-D1, P6-D5, P6-D7, P6-D9, P6-D12, P6-D13). Every test
// drives the real runCli with injected seams: the spawn fake records the exact argv (no
// process starts), the send fake answers the control socket, the connect fake stands in for
// the daemon client (liveness probes and the mcp dispatcher), and the probe runs against fake
// runCommand/connectSocket. Test titles cite their requirement ID.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ERROR_CATALOGUE, RealmError } from "../../src/core/errors.js";
import {
  runCli,
  type CliDeps,
  type CliResult,
  type ConnectDaemon,
  type SendControlRequest,
} from "../../src/cli/main.js";
import { CLI_COMMANDS } from "../../src/cli/argv.js";
import type { SpawnDaemon } from "../../src/daemon/launch.js";
import { CONTROL_TIMEOUT_MS, DaemonAbsentError, type ControlReply, type ControlRequest } from "../../src/daemon/channel.js";
import type { EnvironmentLike } from "../../src/session/paths.js";
import { selectionOf, type DaemonStatus } from "../../src/daemon/client.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { bindRoot } from "../../src/fs/root.js";
import { validate, type Policy } from "../../src/contract/validate.js";
import { removeWorkspaceEntry, writeWorkspaceEntry } from "../../src/session/workspace-registry.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { boundedWait, pollUntil, scaledMs, testTimeout } from "../support/timing.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

// This file runs from dist/test/cli, so three levels up is the package root.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Real directories for the workspace roots the CLI is given. selectionOf canonicalizes each root, so each must exist.
const WORKSPACE = realpathSync(mkdtempSync(join(tmpdir(), "realm-cli-ws-")));
const OTHER_WORKSPACE = realpathSync(mkdtempSync(join(tmpdir(), "realm-cli-other-ws-")));
after(() => {
  rmSync(WORKSPACE, { recursive: true, force: true });
  rmSync(OTHER_WORKSPACE, { recursive: true, force: true });
});

// The CLI names its state directory from the runtime config file, the file the daemon reads. This file
// writes one into a scratch XDG_CONFIG_HOME and removes it when the file's tests finish.
const CONFIG_HOME = mkdtempSync(join(tmpdir(), "realm-cli-config-"));
const RUNTIME_STATE_DIR = join(CONFIG_HOME, "state");
mkdirSync(join(CONFIG_HOME, "realm"));
writeFileSync(
  join(CONFIG_HOME, "realm", "config.json"),
  JSON.stringify({
    image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
    stateDir: RUNTIME_STATE_DIR,
    workspaceRoot: "/srv/realm-ws",
  }),
);
after(() => {
  rmSync(CONFIG_HOME, { recursive: true, force: true });
});

const ENV: EnvironmentLike = {
  PATH: "/usr/bin",
  HOME: "/root",
  XDG_RUNTIME_DIR: "/run/user/0",
  XDG_CONFIG_HOME: CONFIG_HOME,
};

const DAEMON_ENTRY = `${RUNTIME_STATE_DIR}/daemon/daemon.js`;

interface SpawnCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly detached: boolean;
  readonly stdio: readonly (string | number)[];
}

function makeSpawn(spawns: SpawnCall[]): SpawnDaemon {
  return (file, args, options) => {
    spawns.push({ file, args: [...args], detached: options.detached, stdio: options.stdio });
    return { unref: () => undefined };
  };
}

function refuseConnect(): Promise<void> {
  return Promise.reject(new Error("no daemon socket"));
}

// The probe dials the Podman API socket through connectSocket; it accepts here so up
// reaches the control socket, which the send fake refuses until the daemon is spawned.
function acceptConnect(): Promise<void> {
  return Promise.resolve();
}

function okVersion(): Promise<{ exitCode: number; stdout: string }> {
  return Promise.resolve({ exitCode: 0, stdout: "podman version 5.5.0\n" });
}

// Fakes for the daemon client seam. Each status probe answers in order (true: a daemon answers;
// false: the socket is absent); the last answer repeats. up and call settle with STATUS and
// REFUSED_STATUS unless a test overrides them.
// A complete status (the shape the real client validates). The status a fake answers after the probe names the selection's own
// root and session id, and reports what the last up reported, because the boot readback after up reads it.
const STATUS: DaemonStatus = {
  snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "realm active", lastTransitionAt: "2026-10-22T00:00:00.000Z" },
  display: { label: "realm active", reason: "realm active", lastTransitionAt: "2026-10-22T00:00:00.000Z" },
  mode: "advisory",
  sessionId: "p0123456789ab",
};
// The up reply every successful realm returns: its lifecycle snapshot reports active.
const ACTIVE_RESULT = { snapshot: { state: "active", reason: "" } };
const REFUSED_STATUS: ToolOutcome = {
  outcome: "refused",
  tool: "status",
  code: "REALM_NOT_ACTIVE",
  retryable: ERROR_CATALOGUE.REALM_NOT_ACTIVE.retryable,
};

// One status answer per probe: true (a daemon answers), false (the socket is absent), or "timeout"
// (the daemon has not served within the bound yet).
type ProbeAnswer = boolean | "timeout";

interface FakeDaemonOptions {
  readonly probes: readonly ProbeAnswer[];
  readonly up?: () => Promise<DaemonStatus>;
  readonly call?: (tool: unknown) => Promise<ToolOutcome>;
}

interface FakeDaemonRecord {
  connects: number;
  closes: number;
  readonly upRoots: string[];
  // The status reads made after up began: the boot's readback.
  readbacks: number;
}

interface FakeDaemon {
  readonly connect: ConnectDaemon;
  readonly record: FakeDaemonRecord;
}

function fakeDaemon(options: FakeDaemonOptions): FakeDaemon {
  const record: FakeDaemonRecord = { connects: 0, closes: 0, upRoots: [], readbacks: 0 };
  let statusCalls = 0;
  let lastUp: DaemonStatus | undefined;
  const connect: ConnectDaemon = (_socketPath, selection) => {
    record.connects += 1;
    return {
      status: () => {
        if (record.upRoots.length > 0) {
          record.readbacks += 1;
        }
        const answer = options.probes[Math.min(statusCalls, options.probes.length - 1)];
        statusCalls += 1;
        if (answer === "timeout") {
          return Promise.reject(new RealmError("TOOL_TIMEOUT"));
        }
        if (answer !== true) {
          return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
        }
        return Promise.resolve({ ...(lastUp ?? STATUS), boundRoot: selection.workspaceRoot, sessionId: selection.sessionId });
      },
      up: async () => {
        record.upRoots.push(selection.workspaceRoot);
        lastUp = options.up === undefined ? STATUS : await options.up();
        return lastUp;
      },
      call: async (tool: unknown) => (options.call === undefined ? REFUSED_STATUS : options.call(tool)),
      metrics: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
      rollbackPlan: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
      rollbackExecute: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
      close: () => {
        record.closes += 1;
      },
    };
  };
  return { connect, record };
}

function captureDiagnostics(): { readonly stream: Writable; readonly text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}

// realm mcp serves before its boot settles (Phase 33): a test that asserts what the boot did, or forwards a call, first waits for
// the readback that follows up, and one more turn for the driver to adopt (or refuse) the client.
async function untilBooted(daemon: FakeDaemon): Promise<void> {
  await pollUntil(() => daemon.record.readbacks > 0, "the boot reading the session back after up");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

// Waits for runCli to return after stdin closes, failing the test if the server never shuts down,
// then lets the buffered stdout data events flush.
async function untilShutdown(pending: Promise<CliResult>): Promise<CliResult> {
  const result = await boundedWait(pending, "the server shutting down after stdin closed", 15_000);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return result;
}

void test("realm up with no daemon spawns the detached child then reports over the socket (CLI-01)", async () => {
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({ probes: [false, true] });
  const sent: ControlRequest[] = [];
  const send: SendControlRequest = (_socketPath, request) => {
    sent.push(request);
    const reply: ControlReply = { id: request.id, result: ACTIVE_RESULT };
    return Promise.resolve(reply);
  };
  const result = await runCli(["up"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    send,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, `${JSON.stringify(ACTIVE_RESULT)}\n`);
  assert.equal(daemon.record.connects, 2);
  assert.equal(spawns.length, 1);
  const spawnCall = spawns[0];
  assert.ok(spawnCall !== undefined, "up spawns exactly one child");
  assert.equal(spawnCall.file, process.execPath);
  assert.deepEqual(spawnCall.args, [DAEMON_ENTRY]);
  assert.equal(spawnCall.detached, true);
  assert.equal(spawnCall.stdio[0], "ignore");
  assert.equal(sent.length, 1);
  const upRequest = sent[0];
  assert.ok(upRequest !== undefined, "up sends one control request");
  assert.equal(upRequest.method, "up");
  assert.deepEqual(upRequest.params, { workspaceRoot: WORKSPACE });
});

void test("realm up sends the --workspace root as the up params and spawns nothing when the daemon answers (CLI-01)", async () => {
  const sent: ControlRequest[] = [];
  const spawns: SpawnCall[] = [];
  const result = await runCli(["up", "--workspace", OTHER_WORKSPACE], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    connect: fakeDaemon({ probes: [true] }).connect,
    spawn: makeSpawn(spawns),
    send: (_socketPath, request) => {
      sent.push(request);
      return Promise.resolve({ id: request.id, result: ACTIVE_RESULT });
    },
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]?.params, { workspaceRoot: OTHER_WORKSPACE });
  assert.equal(spawns.length, 0);
});

void test("realm up defaults the workspace root to the current directory when --workspace is absent (CLI-01)", async () => {
  const sent: ControlRequest[] = [];
  const result = await runCli(["up"], {
    env: ENV,
    timeoutMs: 500,
    connect: fakeDaemon({ probes: [true] }).connect,
    send: (_socketPath, request) => {
      sent.push(request);
      return Promise.resolve({ id: request.id, result: ACTIVE_RESULT });
    },
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(sent[0]?.params, { workspaceRoot: process.cwd() });
});

void test("realm up treats a status timeout as a daemon that is busy: it waits and succeeds once the daemon answers, and spawns no second daemon (CLI-01)", async () => {
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({ probes: ["timeout", true] });
  const sent: ControlRequest[] = [];
  const send: SendControlRequest = (_socketPath, request) => {
    sent.push(request);
    const reply: ControlReply = { id: request.id, result: ACTIVE_RESULT };
    return Promise.resolve(reply);
  };
  const result = await runCli(["up"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    send,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(daemon.record.connects, 2);
  assert.equal(spawns.length, 0, "a timeout means a daemon holds the socket; a second one would only refuse with LOCK_CONFLICT");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.method, "up");
});

void test("realm up exits 1 with the catalogue line when the realm is not active (CLI-01)", async () => {
  const errorState = { snapshot: { state: "error", reason: "AGENTOS_NOT_CONFIGURED" } };
  const send: SendControlRequest = (_socketPath, request) => {
    const reply: ControlReply = { id: request.id, result: errorState };
    return Promise.resolve(reply);
  };
  const result = await runCli(["up", "--workspace", WORKSPACE], {
    env: ENV,
    timeoutMs: 500,
    connect: fakeDaemon({ probes: [true] }).connect,
    send,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, `${JSON.stringify(errorState)}\n`);
  assert.equal(result.stderr, `AGENTOS_NOT_CONFIGURED: ${ERROR_CATALOGUE.AGENTOS_NOT_CONFIGURED.reason}\n`);
});

void test("realm up writes the reply detail after the catalogue reason on stderr (CLI-01)", async () => {
  const send: SendControlRequest = (_socketPath, request) => {
    const reply: ControlReply = {
      id: request.id,
      error: { code: "POLICY_DENIED", detail: "(2 of 2 sandboxes active)" },
    };
    return Promise.resolve(reply);
  };
  const result = await runCli(["up", "--workspace", WORKSPACE], {
    env: ENV,
    timeoutMs: 500,
    connect: fakeDaemon({ probes: [true] }).connect,
    send,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.equal(result.stderr, `${ERROR_CATALOGUE.POLICY_DENIED.reason} (2 of 2 sandboxes active)\n`);
});

void test("realm down writes a thrown refusal detail after the catalogue reason on stderr (CLI-01)", async () => {
  const refused = new RealmError("POLICY_DENIED");
  Object.defineProperty(refused, "detail", { value: "(2 of 2 sandboxes active)", enumerable: true });
  const send: SendControlRequest = () => Promise.reject(refused);
  const result = await runCli(["down"], { env: ENV, timeoutMs: 500, send });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.equal(result.stderr, `${ERROR_CATALOGUE.POLICY_DENIED.reason} (2 of 2 sandboxes active)\n`);
});

void test("realm up exits 1 with REALM_NOT_ACTIVE and keeps its JSON when a 0.3 daemon replies with the removed degraded state (Phase 28)", async () => {
  const degradedState = { snapshot: { state: "degraded", reason: "bridge down" } };
  const send: SendControlRequest = (_socketPath, request) => {
    const reply: ControlReply = { id: request.id, result: degradedState };
    return Promise.resolve(reply);
  };
  const result = await runCli(["up", "--workspace", WORKSPACE], {
    env: ENV,
    timeoutMs: 500,
    connect: fakeDaemon({ probes: [true] }).connect,
    send,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, `${JSON.stringify(degradedState)}\n`);
  assert.equal(result.stderr, `REALM_NOT_ACTIVE: ${ERROR_CATALOGUE.REALM_NOT_ACTIVE.reason}\n`);
});

void test("realm up and mcp refuse a non-absolute or missing --workspace value before probing or dialing (CLI-01)", async () => {
  let probes = 0;
  let sends = 0;
  const deps: CliDeps = {
    env: ENV,
    cwd: WORKSPACE,
    runCommand: () => {
      probes += 1;
      return Promise.resolve({ exitCode: 0, stdout: "podman version 5.5.0\n" });
    },
    connectSocket: () => {
      probes += 1;
      return Promise.resolve();
    },
    send: () => {
      sends += 1;
      return Promise.reject(new Error("the socket must not be dialed for a refused workspace"));
    },
    connect: () => {
      throw new Error("the daemon must not be dialed for a refused workspace");
    },
  };
  const refused = [
    ["up", "--workspace", "relative/ws"],
    ["mcp", "--workspace", "relative/ws"],
    ["up", "--workspace", ""],
    ["up", "--workspace"],
  ];
  for (const argv of refused) {
    const result = await runCli(argv, deps);
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, "");
  }
  assert.equal(probes, 0);
  assert.equal(sends, 0);
});

void test("realm down sends down over the socket (CLI-01)", async () => {
  const seen: string[] = [];
  const send: SendControlRequest = (_socketPath, request) => {
    seen.push(request.method);
    const reply: ControlReply = { id: request.id, result: "torn-down" };
    return Promise.resolve(reply);
  };
  const result = await runCli(["down"], {
    env: ENV,
    timeoutMs: 500,
    send,
    runCommand: okVersion,
    connectSocket: refuseConnect,
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(seen, ["down"]);
  assert.equal(result.stdout, "torn-down\n");
});

void test("realm down with no daemon is idempotent and says already down (CORE-06)", async () => {
  const absent: SendControlRequest = () => {
    return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  };
  const result = await runCli(["down"], { env: ENV, timeoutMs: 500, send: absent });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "disconnected\n");
  assert.equal(result.stderr, "already down (REALM_NOT_ACTIVE)\n");
  const failing: SendControlRequest = () => {
    return Promise.reject(new RealmError("TOOL_TIMEOUT"));
  };
  const other = await runCli(["down"], { env: ENV, timeoutMs: 500, send: failing });
  assert.equal(other.exitCode, 1);
  assert.equal(other.stdout, "TOOL_TIMEOUT\n");
});

void test("OBS-03: realm metrics with no daemon exits 1 and names REALM_NOT_ACTIVE", async () => {
  const absent: SendControlRequest = () => Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  const result = await runCli(["metrics"], { env: ENV, timeoutMs: 500, send: absent });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "REALM_NOT_ACTIVE\n");
  assert.equal(result.stderr.includes("REALM_NOT_ACTIVE"), true);
});

void test("realm doctor with no daemon runs local checks and says the daemon is absent (CLI-01)", async () => {
  const send: SendControlRequest = () => {
    return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  };
  const result = await runCli(["doctor"], {
    env: ENV,
    timeoutMs: 500,
    send,
    runCommand: () => {
      return Promise.reject(new Error("podman not installed"));
    },
    connectSocket: refuseConnect,
  });
  assert.equal(result.exitCode, 0);
  const checks = JSON.parse(result.stdout) as unknown[];
  assert.ok(Array.isArray(checks));
  assert.ok(checks.length > 0);
  assert.ok(result.stderr.includes("absent"));
});

void test("realm doctor with no daemon reads <stateDir>/policy.json for the policy-file check (D-1501)", async () => {
  mkdirSync(RUNTIME_STATE_DIR, { recursive: true });
  writeFileSync(join(RUNTIME_STATE_DIR, "policy.json"), JSON.stringify({ mode: "advisory" }));
  try {
    const result = await runCli(["doctor"], {
      env: ENV,
      timeoutMs: 500,
      send: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
      runCommand: () => Promise.reject(new Error("podman not installed")),
      connectSocket: refuseConnect,
    });
    assert.equal(result.exitCode, 0);
    const checks = JSON.parse(result.stdout) as { id: string; status: string; detail: string }[];
    const policy = checks.find((check) => check.id === "policy-file");
    assert.ok(policy, "the report carries a policy-file check");
    assert.equal(policy.status, "warn");
    assert.match(policy.detail, /mode advisory \(explicit\)/);
  } finally {
    rmSync(RUNTIME_STATE_DIR, { recursive: true, force: true });
  }
});

void test("--help, --version and <command> --help print on stdout and exit 0 without reading config", async () => {
  const deps: CliDeps = { env: {}, readConfig: () => assert.fail("help must not read config") };
  for (const argv of [["--help"], ["-h"], ["help"]]) {
    const result = await runCli(argv, deps);
    assert.equal(result.exitCode, 0, argv.join(" "));
    assert.match(result.stdout, /^Usage: realm </);
    assert.equal(result.stderr, "");
  }
  const version = await runCli(["--version"], deps);
  assert.equal(version.exitCode, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\S*\n$/);
  const down = await runCli(["down", "--help"], deps);
  assert.equal(down.exitCode, 0);
  assert.equal(down.stdout, "Usage: realm down [--workspace <absolute path>]\n");
});

void test("an empty or relative --workspace is a usage error for every command main parses, and sends nothing", async () => {
  const deps: CliDeps = {
    env: ENV,
    send: () => assert.fail("a refused workspace must not be sent"),
  };
  for (const command of ["up", "down", "status", "metrics", "doctor", "heal", "mcp", "acp"]) {
    for (const workspace of ["", "relative/ws"]) {
      const result = await runCli([command, "--workspace", workspace], deps);
      assert.equal(result.exitCode, 2, `${command} ${JSON.stringify(workspace)}`);
      assert.equal(result.stdout, "");
    }
  }
});

void test("unknown argv exits 2 with usage on stderr (CLI-01)", async () => {
  for (const argv of [["frobnicate"], [], ["up", "extra"]]) {
    const result = await runCli(argv, { env: ENV });
    assert.equal(result.exitCode, 2);
    // Hyphen is a word character here: a hyphenated command (ssh-session) must match whole, or the split
    // would break it into ssh and session and no usage text could ever name it.
    const words = new Set(result.stderr.split(/[^A-Za-z-]+/));
    for (const command of CLI_COMMANDS) {
      assert.ok(words.has(command), `usage on stderr must name the ${command} command`);
    }
    assert.equal(result.stdout, "");
  }
});

void test("HOST-07: the usage text names realm host and its subcommands, and host is a CLI command", async () => {
  assert.ok((CLI_COMMANDS as readonly string[]).includes("host"));
  const result = await runCli([], { env: ENV });
  assert.equal(result.exitCode, 2);
  assert.ok(result.stderr.includes("realm host <list|detect|status|install|uninstall|setup>"), result.stderr);
  assert.ok(result.stderr.includes("realm host token <status|rotate> [--revoke-previous]"), result.stderr);
});

void test("realm up with Podman missing reports PODMAN_MISSING and exits promptly with no spawn (CLI-02)", async () => {
  const spawns: SpawnCall[] = [];
  let sends = 0;
  let connects = 0;
  const send: SendControlRequest = () => {
    sends += 1;
    return Promise.reject(new Error("the socket must not be dialed without Podman"));
  };
  const started = Date.now();
  const result = await runCli(["up"], {
    env: ENV,
    timeoutMs: 50,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    send,
    runCommand: () => {
      return Promise.reject(new Error("spawn podman ENOENT"));
    },
    connectSocket: () => {
      connects += 1;
      return Promise.resolve();
    },
  });
  const elapsed = Date.now() - started;
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "PODMAN_MISSING\n");
  assert.ok(result.stderr.includes(ERROR_CATALOGUE.PODMAN_MISSING.reason));
  assert.equal(spawns.length, 0);
  assert.equal(sends, 0);
  assert.equal(connects, 0);
  assert.ok(elapsed < 2000, `up with missing Podman must return promptly, took ${String(elapsed)} ms`);
});

void test("realm mcp attaches to the daemon, claims the current directory, and serves tools through its client (CLI-01; CLI-04 entry)", async () => {
  const seen: unknown[] = [];
  const daemon = fakeDaemon({
    probes: [false, true],
    call: (raw) => {
      seen.push(raw);
      return Promise.resolve(REFUSED_STATUS);
    },
  });
  const spawns: SpawnCall[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = captureDiagnostics();
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += String(chunk);
  });
  const pending = runCli(["mcp"], {
    env: ENV,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: output,
    diagnostics: diagnostics.stream,
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`);
  await untilBooted(daemon);
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } })}\n`,
  );
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(spawns.map((spawned) => spawned.args), [[DAEMON_ENTRY]]);
  assert.deepEqual(daemon.record.upRoots, [process.cwd()]);
  assert.deepEqual(seen, [{ status: {} }]);
  const lines = stdout === "" ? [] : stdout.slice(0, -1).split("\n");
  assert.equal(lines.length, 2);
  const byId = new Map<number, Record<string, unknown>>();
  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed["jsonrpc"], "2.0");
    byId.set(parsed["id"] as number, parsed);
  }
  assert.ok("result" in (byId.get(1) ?? {}), "tools/list answers with a result");
  const statusResult = (byId.get(2) ?? {})["result"] as Record<string, unknown>;
  assert.deepEqual(statusResult["structuredContent"], REFUSED_STATUS, "the dispatcher outcome crosses as structuredContent");
  assert.equal(statusResult["isError"], true, "a refused outcome is a tool error the model can see");
  assert.equal(diagnostics.text(), "", "a healthy session writes nothing to diagnostics");
  assert.equal(daemon.record.connects, 3, "two liveness probes and one mcp client");
  assert.equal(daemon.record.closes, 3, "every client is closed once the session ends");
});

void test("realm mcp --workspace claims the named root and attaches without spawning when a daemon answers (CLI-01)", async () => {
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({ probes: [true] });
  const diagnostics = captureDiagnostics();
  const input = new PassThrough();
  const pending = runCli(["mcp", "--workspace", OTHER_WORKSPACE], {
    env: ENV,
    cwd: WORKSPACE,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: new PassThrough(),
    diagnostics: diagnostics.stream,
  });
  await untilBooted(daemon);
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 0);
  assert.equal(spawns.length, 0);
  assert.deepEqual(daemon.record.upRoots, [OTHER_WORKSPACE]);
  assert.equal(diagnostics.text(), "");
});

void test("realm mcp still serves when up is refused and writes the refusal code to stderr (CLI-01)", async () => {
  const seen: unknown[] = [];
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({
    probes: [true],
    up: () => {
      return Promise.reject(new RealmError("SCHEMA_INVALID"));
    },
    call: (raw) => {
      seen.push(raw);
      return Promise.resolve(REFUSED_STATUS);
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = captureDiagnostics();
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += String(chunk);
  });
  const pending = runCli(["mcp", "--workspace", WORKSPACE], {
    env: ENV,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: output,
    diagnostics: diagnostics.stream,
  });
  await untilBooted(daemon);
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } })}\n`,
  );
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 0);
  assert.equal(spawns.length, 0);
  assert.deepEqual(daemon.record.upRoots, [WORKSPACE]);
  assert.deepEqual(seen, [{ status: {} }]);
  const reply = JSON.parse(stdout) as { result: Record<string, unknown> };
  assert.deepEqual(reply.result["structuredContent"], REFUSED_STATUS);
  assert.equal(reply.result["isError"], true);
  assert.ok(diagnostics.text().startsWith("SCHEMA_INVALID: "), diagnostics.text());
});

void test("realm mcp serves, writes an ensure failure code to stderr once and exits 1 at stdin end with nothing on stdout (CLI-01)", async () => {
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({ probes: [false] });
  const output = new PassThrough();
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += String(chunk);
  });
  const input = new PassThrough();
  const diagnostics = captureDiagnostics();
  const pending = runCli(["mcp"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 50,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: output,
    diagnostics: diagnostics.stream,
  });
  await pollUntil(() => diagnostics.text() !== "", "the ensure failure written to diagnostics");
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "", "the text was written when the boot settled");
  assert.ok(diagnostics.text().startsWith("DAEMON_START_TIMEOUT: "), diagnostics.text());
  assert.equal(stdout, "", "no frame was answered: none was sent");
  assert.equal(spawns.length, 1);
  assert.deepEqual(daemon.record.upRoots, []);
});

void test("realm mcp exits 1 with MCP_INPUT_FAILED on stderr when its input stream fails, and writes no frames to stdout (CLI-01)", async () => {
  const daemon = fakeDaemon({ probes: [true] });
  const input = new PassThrough();
  const output = captureDiagnostics();
  const pending = runCli(["mcp", "--workspace", WORKSPACE], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn([]),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: output.stream,
    diagnostics: captureDiagnostics().stream,
  });
  input.destroy(new Error("input stream broke"));
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.startsWith("MCP_INPUT_FAILED: "), result.stderr);
  assert.equal(output.text(), "");
});


function failedRecord(text: string, code: string): boolean {
  return text.split("\n").some((line) => {
    if (line.length === 0) {
      return false;
    }
    try {
      const value = JSON.parse(line) as { event?: unknown; code?: unknown };
      return value.event === "daemon.failed" && value.code === code;
    } catch {
      return false;
    }
  });
}
void test("a detached daemon that fails startup writes its error to <stateDir>/daemon.log, owner-only, and realm up names that log (CLI-01, RT-06)", testTimeout(90_000), async () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-cli-detached-"));
  try {
    const configHome = join(dir, "config");
    const stateDir = join(dir, "state");
    mkdirSync(join(configHome, "realm"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(configHome, "realm", "config.json"),
      JSON.stringify({
        image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
        stateDir,
        workspaceRoot: "/srv/realm-ws",
      }),
    );
    // The CLI never reads the policy file, but the daemon parses it at startup, so this makes the real
    // daemon entry fail after the CLI has spawned it detached.
    writeFileSync(join(stateDir, "policy.json"), "not json");
    const result = await runCli(["up", "--workspace", WORKSPACE], {
      env: {
        PATH: "/usr/bin",
        HOME: "/root",
        XDG_RUNTIME_DIR: "/run/user/0",
        XDG_CONFIG_HOME: configHome,
      },
      // A real daemon entry is started detached. runUp stops waiting the moment the daemon's own failure line reaches the
      // log, so this bound is only the ceiling for a host too starved to start it, not a time the test waits.
      timeoutMs: scaledMs(60_000),
      daemonEntry: join(ROOT, "dist", "src", "daemon", "main.js"),
      runCommand: okVersion,
      connectSocket: acceptConnect,
    });
    const logPath = join(stateDir, "daemon.log");
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.ok(result.stderr.includes(logPath), "the failure names the daemon log");
    // The log is the daemon's own output and is written by another process: wait for its line, never for a fixed time.
    await pollUntil(
      () => existsSync(logPath) && failedRecord(readFileSync(logPath, "utf8"), "SCHEMA_INVALID"),
      "the startup error to reach the daemon log",
      { timeoutMs: 30_000, intervalMs: 25 },
    );
    assert.equal(statSync(logPath).mode & 0o777, 0o600);
    assert.equal(failedRecord(readFileSync(logPath, "utf8"), "SCHEMA_INVALID"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


void test("the CLI creates missing ancestors of a fresh state path at the default mode and the state directory at 0700 (CLI-01)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-cli-modes-"));
  try {
    const configHome = join(dir, "config");
    const ancestor = join(dir, "fresh");
    const stateDir = join(ancestor, "state");
    mkdirSync(join(configHome, "realm"), { recursive: true });
    // A directory made with default options gets the process default mode, which the CLI's ancestors get too.
    const defaultMode = join(dir, "default-mode");
    mkdirSync(defaultMode);
    writeFileSync(
      join(configHome, "realm", "config.json"),
      JSON.stringify({
        image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
        stateDir,
        workspaceRoot: "/srv/realm-ws",
      }),
    );
    const daemon = fakeDaemon({ probes: [false, true] });
    const send: SendControlRequest = (_socketPath, request) => Promise.resolve({ id: request.id, result: ACTIVE_RESULT });
    const result = await runCli(["up"], {
      env: { PATH: "/usr/bin", HOME: "/root", XDG_RUNTIME_DIR: "/run/user/0", XDG_CONFIG_HOME: configHome },
      cwd: WORKSPACE,
      timeoutMs: 500,
      daemonEntry: DAEMON_ENTRY,
      spawn: makeSpawn([]),
      send,
      connect: daemon.connect,
      runCommand: okVersion,
      connectSocket: acceptConnect,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(statSync(ancestor).mode & 0o777, statSync(defaultMode).mode & 0o777);
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a failed realm acp up prints the code and the daemon log path on stderr (CLI-01, TOOL-05)", async () => {
  const daemon = fakeDaemon({ probes: [true], up: () => Promise.reject(new RealmError("PODMAN_MISSING")) });
  const input = new PassThrough();
  input.end();
  const result = await runCli(["acp"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn([]),
    connect: daemon.connect,
    acpInput: input,
    acpOutput: captureDiagnostics().stream,
    diagnostics: captureDiagnostics().stream,
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.startsWith("PODMAN_MISSING: "), result.stderr);
  assert.ok(result.stderr.includes(`${RUNTIME_STATE_DIR}/daemon.log`), result.stderr);
});

void test("a failed realm mcp up writes the code and the daemon log path to stderr and keeps serving (CLI-01)", async () => {
  const daemon = fakeDaemon({ probes: [true], up: () => Promise.reject(new RealmError("PODMAN_MISSING")) });
  const input = new PassThrough();
  const diagnostics = captureDiagnostics();
  const pending = runCli(["mcp", "--workspace", WORKSPACE], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn([]),
    connect: daemon.connect,
    mcpInput: input,
    mcpOutput: captureDiagnostics().stream,
    diagnostics: diagnostics.stream,
  });
  await untilBooted(daemon);
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(result.exitCode, 0);
  assert.ok(diagnostics.text().startsWith("PODMAN_MISSING: "), diagnostics.text());
  assert.ok(diagnostics.text().includes(`${RUNTIME_STATE_DIR}/daemon.log`), diagnostics.text());
});

// The up reply an active realm returns, in the DaemonStatus shape the client validates.
const ACTIVE_DAEMON_STATUS: DaemonStatus = {
  snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "realm active", lastTransitionAt: "2026-10-22T00:00:00.000Z" },
  display: { label: "realm active", reason: "realm active", lastTransitionAt: "2026-10-22T00:00:00.000Z" },
  mode: "advisory",
  sessionId: "p0123456789ab",
};

void test("realm acp attaches with up for the workspace, forwards _realm/tool to the daemon, and writes only ACP frames to stdout (CLI-01, TOOL-05)", async () => {
  const forwarded: unknown[] = [];
  const daemon = fakeDaemon({
    probes: [true],
    up: () => Promise.resolve(ACTIVE_DAEMON_STATUS),
    call: (tool) => {
      forwarded.push(tool);
      return Promise.resolve(REFUSED_STATUS);
    },
  });
  const input = new PassThrough();
  input.end(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "_realm/tool", params: { tool: { status: {} } } })}\n`,
  );
  const output = captureDiagnostics();
  const diagnostics = captureDiagnostics();
  const result = await untilShutdown(
    runCli(["acp", "--workspace", WORKSPACE], {
      env: ENV,
      cwd: WORKSPACE,
      timeoutMs: 500,
      daemonEntry: DAEMON_ENTRY,
      spawn: makeSpawn([]),
      connect: daemon.connect,
      acpInput: input,
      acpOutput: output.stream,
      diagnostics: diagnostics.stream,
    }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(diagnostics.text(), "");
  assert.deepEqual(daemon.record.upRoots, [WORKSPACE]);
  assert.deepEqual(forwarded, [{ status: {} }]);
  const frames = output
    .text()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    frames.map((frame) => frame["id"]),
    [1, 2],
    "every frame on stdout is a protocol reply to a request",
  );
  assert.deepEqual(frames[1]?.["result"], REFUSED_STATUS);
});

void test("realm acp exits 1 with the refusal code on stderr when up leaves the realm not active, and writes no frames (CLI-01)", async () => {
  const notActive: DaemonStatus = {
    ...ACTIVE_DAEMON_STATUS,
    snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "error", reason: "AGENTOS_NOT_CONFIGURED", lastTransitionAt: "2026-10-22T00:00:00.000Z" },
  };
  const daemon = fakeDaemon({ probes: [true], up: () => Promise.resolve(notActive) });
  const input = new PassThrough();
  input.end();
  const output = captureDiagnostics();
  const diagnostics = captureDiagnostics();
  const result = await runCli(["acp"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn([]),
    connect: daemon.connect,
    acpInput: input,
    acpOutput: output.stream,
    diagnostics: diagnostics.stream,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `AGENTOS_NOT_CONFIGURED: ${ERROR_CATALOGUE.AGENTOS_NOT_CONFIGURED.reason}\n`);
  assert.equal(output.text(), "");
});

void test("realm acp exits 1 with the refused up code on stderr and writes no frames (CLI-01)", async () => {
  const daemon = fakeDaemon({ probes: [true], up: () => Promise.reject(new RealmError("PODMAN_MISSING")) });
  const input = new PassThrough();
  input.end();
  const output = captureDiagnostics();
  const result = await runCli(["acp"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn([]),
    connect: daemon.connect,
    acpInput: input,
    acpOutput: output.stream,
    diagnostics: captureDiagnostics().stream,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.startsWith("PODMAN_MISSING: "), result.stderr);
  assert.equal(output.text(), "");
});

void test("realm acp writes an ensure failure code to stderr and exits 1 without serving (CLI-01)", async () => {
  const spawns: SpawnCall[] = [];
  const daemon = fakeDaemon({ probes: [false] });
  const input = new PassThrough();
  input.end();
  const output = captureDiagnostics();
  const result = await runCli(["acp"], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 50,
    daemonEntry: DAEMON_ENTRY,
    spawn: makeSpawn(spawns),
    connect: daemon.connect,
    acpInput: input,
    acpOutput: output.stream,
    diagnostics: captureDiagnostics().stream,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.startsWith("DAEMON_START_TIMEOUT: "), result.stderr);
  assert.equal(output.text(), "");
  assert.equal(spawns.length, 1);
  assert.deepEqual(daemon.record.upRoots, []);
});

void test("a runtime config that cannot be read makes status exit 2 before any daemon is dialled (CLI-01, OMP-01)", async () => {
  const daemon = fakeDaemon({ probes: [true] });
  const result = await runCli(["status"], {
    env: { ...ENV, XDG_CONFIG_HOME: join(CONFIG_HOME, "absent") },
    connect: daemon.connect,
  });
  assert.equal(result.exitCode, 2);
  assert.ok(result.stderr.startsWith("realm status: cannot resolve a state directory"), result.stderr);
  assert.equal(daemon.record.connects, 0);
});

void test("a runtime config the loader refuses names its catalogue code on the state-directory refusal line (CLI-01)", async () => {
  const result = await runCli(["status"], { env: ENV, readConfig: () => ({ hostNetwork: true }) });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^realm status: cannot resolve a state directory .*\(SCHEMA_INVALID\)\n$/);
});

const RETIRED_ANDA_URL_SENTENCE = "andaUrl was removed in the 0.4 release line, with the Anda bridge: delete it from config.json";
const HOSTILE_ANDA_URL = "https://operator:hunter2@anda.example.com/";

// A config that would load but for the retired key, whose value looks like a credential.
function configWithAndaUrl(): unknown {
  return {
    image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
    stateDir: "/var/lib/realm/state",
    workspaceRoot: "/srv/workspace",
    andaUrl: HOSTILE_ANDA_URL,
  };
}

void test("D-28-02: status refuses a config that carries the retired andaUrl key, with the migration sentence on the next line and no value", async () => {
  const daemon = fakeDaemon({ probes: [true] });
  const result = await runCli(["status"], { env: ENV, connect: daemon.connect, readConfig: configWithAndaUrl });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^realm status: cannot resolve a state directory .*\(SCHEMA_INVALID\)\n/);
  assert.equal(result.stderr.split("\n").slice(1).join("\n"), `realm status: config.json: ${RETIRED_ANDA_URL_SENTENCE}\n`);
  assert.doesNotMatch(result.stderr, /hunter2|operator|anda\.example\.com/);
  assert.equal(daemon.record.connects, 0);
});

void test("D-28-02: doctor with the retired andaUrl key stays diagnostic and prints the migration sentence after its config text", async () => {
  const result = await runCli(["doctor"], { env: ENV, readConfig: configWithAndaUrl });
  assert.equal(result.exitCode, 0);
  const checks: unknown = JSON.parse(result.stdout);
  assert.ok(Array.isArray(checks));
  assert.ok(result.stderr.startsWith("realm doctor: config is absent; ran "), result.stderr);
  assert.match(result.stderr, /\(SCHEMA_INVALID\)\nrealm doctor: config\.json: andaUrl was removed in the 0\.4 release line, with the Anda bridge: delete it from config\.json\n$/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /hunter2|operator|anda\.example\.com/);
});

void test("D-28-02: doctor --fix with the retired andaUrl key keeps its refusal text and adds the migration sentence", async () => {
  const result = await runCli(["doctor", "--fix"], { env: ENV, readConfig: configWithAndaUrl });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /realm doctor --fix: config must be present and valid; run realm init\n/);
  assert.ok(result.stderr.endsWith(`realm doctor: config.json: ${RETIRED_ANDA_URL_SENTENCE}\n`), result.stderr);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /hunter2|operator|anda\.example\.com/);
});

void test("D-28-02: a config that cannot be read adds no migration line to the refusal", async () => {
  const result = await runCli(["status"], {
    env: ENV,
    readConfig: () => {
      throw new RealmError("SCHEMA_INVALID");
    },
  });
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /^realm status: cannot resolve a state directory .*\(SCHEMA_INVALID\)\n$/);
});

void test("realm doctor with no config returns the init check and does not dial a daemon", async () => {
  const daemon = fakeDaemon({ probes: [true] });
  const result = await runCli(["doctor"], {
    env: { ...ENV, XDG_CONFIG_HOME: join(CONFIG_HOME, "absent") },
    connect: daemon.connect,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(daemon.record.connects, 0);
  const checks = JSON.parse(result.stdout) as { id: string; status: string; fix: string }[];
  assert.equal(checks.length, 1);
  const check = checks[0];
  assert.ok(check);
  assert.equal(check.id, "runtime-roots");
  assert.equal(check.status, "fail");
  assert.match(check.fix, /realm init/);
});

void test("the default daemon spawn targets daemon/main.js beside the compiled CLI for up and mcp (CLI-01)", async () => {
  const send: SendControlRequest = (_socketPath, request) => {
    const reply: ControlReply = { id: request.id, result: ACTIVE_RESULT };
    return Promise.resolve(reply);
  };
  for (const argv of [["up"], ["mcp"]]) {
    const spawns: SpawnCall[] = [];
    const daemon = fakeDaemon({ probes: [false, true] });
    const input = new PassThrough();
    const pending = runCli(argv, {
      env: ENV,
      cwd: WORKSPACE,
      spawn: makeSpawn(spawns),
      send,
      connect: daemon.connect,
      runCommand: okVersion,
      connectSocket: acceptConnect,
      mcpInput: input,
      mcpOutput: new PassThrough(),
      diagnostics: captureDiagnostics().stream,
    });
    if (argv[0] === "mcp") {
      await untilBooted(daemon);
    }
    input.end();
    const result = await pending;
    assert.equal(result.exitCode, 0);
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0]?.args, [join(ROOT, "dist", "src", "daemon", "main.js")]);
  }
});

void test("each control request is bounded by its own CONTROL_TIMEOUT_MS entry (CLI-01)", async () => {
  const seen: { method: string; timeoutMs: number }[] = [];
  const send: SendControlRequest = (_socketPath, request, timeoutMs) => {
    seen.push({ method: request.method, timeoutMs });
    const reply: ControlReply = { id: request.id, result: ACTIVE_RESULT };
    return Promise.resolve(reply);
  };
  const deps: CliDeps = {
    env: ENV,
    cwd: WORKSPACE,
    send,
    connect: fakeDaemon({ probes: [true] }).connect,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  };
  for (const argv of [["up"], ["down"], ["status"], ["doctor"]]) {
    const result = await runCli(argv, deps);
    assert.equal(result.exitCode, 0);
  }
  assert.deepEqual(seen, [
    { method: "up", timeoutMs: CONTROL_TIMEOUT_MS.up },
    { method: "down", timeoutMs: CONTROL_TIMEOUT_MS.down },
    { method: "status", timeoutMs: CONTROL_TIMEOUT_MS.status },
    { method: "doctor", timeoutMs: CONTROL_TIMEOUT_MS.doctor },
  ]);
});

void test("MULTI-03: realm down, status and metrics each send the selection of the default workspace, never a bare request (CLI-01)", async () => {
  const sent: ControlRequest[] = [];
  for (const argv of [["down"], ["status"], ["metrics"]]) {
    const reply: ControlReply = { id: 1, error: { code: "REALM_NOT_ACTIVE" } };
    await runCli(argv, {
      env: ENV,
      cwd: WORKSPACE,
      send: (_socketPath, request) => {
        sent.push(request);
        return Promise.resolve(reply);
      },
      connect: fakeDaemon({ probes: [true] }).connect,
      runCommand: okVersion,
      connectSocket: acceptConnect,
    });
  }
  const selection = selectionOf(WORKSPACE);
  assert.deepEqual(sent, [
    { id: 1, method: "down", params: { selection } },
    { id: 1, method: "status", params: { selection } },
    { id: 1, method: "metrics", params: { selection } },
  ]);
});

void test("MULTI-03: realm status, down, metrics and up act on --workspace, not the current directory (CLI-01)", async () => {
  for (const [argv, method] of [
    [["status"], "status"],
    [["down"], "down"],
    [["metrics"], "metrics"],
  ] as const) {
    const sent: ControlRequest[] = [];
    await runCli([...argv, "--workspace", WORKSPACE], {
      env: ENV,
      cwd: OTHER_WORKSPACE,
      send: (_socketPath, request) => {
        sent.push(request);
        return Promise.resolve({ id: request.id, result: "ok" });
      },
      connect: fakeDaemon({ probes: [true] }).connect,
      runCommand: okVersion,
      connectSocket: acceptConnect,
    });
    // One request, of this method, carrying the selection of --workspace: its sessionId is the id of its realpath.
    assert.deepEqual(sent, [{ id: 1, method, params: { selection: selectionOf(WORKSPACE) } }], method);
    assert.equal(selectionOf(WORKSPACE).sessionId, sessionIdOfWorkspace(WORKSPACE));
  }

  const upSent: ControlRequest[] = [];
  await runCli(["up", "--workspace", WORKSPACE], {
    env: ENV,
    cwd: OTHER_WORKSPACE,
    timeoutMs: 500,
    send: (_socketPath, request) => {
      upSent.push(request);
      return Promise.resolve({ id: request.id, result: ACTIVE_RESULT });
    },
    connect: fakeDaemon({ probes: [true] }).connect,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.deepEqual(upSent, [{ id: 1, method: "up", params: { workspaceRoot: WORKSPACE } }], "up carries no selection");
});

void test("MULTI-03: realm doctor sends no params without --workspace, and the selection with it (CLI-01)", async () => {
  const sent: ControlRequest[] = [];
  const deps: CliDeps = {
    env: ENV,
    cwd: WORKSPACE,
    send: (_socketPath, request) => {
      sent.push(request);
      return Promise.resolve({ id: request.id, result: [] });
    },
    connect: fakeDaemon({ probes: [true] }).connect,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  };
  assert.equal((await runCli(["doctor"], deps)).exitCode, 0);
  assert.equal((await runCli(["doctor", "--workspace", WORKSPACE], deps)).exitCode, 0);
  assert.deepEqual(sent, [
    { id: 1, method: "doctor" },
    { id: 1, method: "doctor", params: { selection: selectionOf(WORKSPACE) } },
  ]);
});

void test("MULTI-03: realm status --workspace of a missing directory exits 1 with POLICY_DENIED before any send (CLI-01)", async () => {
  let sends = 0;
  const result = await runCli(["status", "--workspace", join(WORKSPACE, "does-not-exist")], {
    env: ENV,
    cwd: WORKSPACE,
    send: (_socketPath, request) => {
      sends += 1;
      return Promise.resolve({ id: request.id, result: "ok" });
    },
    connect: fakeDaemon({ probes: [true] }).connect,
    runCommand: okVersion,
    connectSocket: acceptConnect,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.equal(sends, 0, "no request reaches the socket");
});

void test("MULTI-03: a POLICY_DENIED reply to status, metrics or down prints the code with exit 1 and sends no further request (CLI-01)", async () => {
  for (const argv of [["status"], ["metrics"], ["down"]]) {
    const sent: ControlRequest[] = [];
    const result = await runCli([...argv, "--workspace", OTHER_WORKSPACE], {
      env: ENV,
      cwd: WORKSPACE,
      send: (_socketPath, request) => {
        sent.push(request);
        return Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } });
      },
      connect: fakeDaemon({ probes: [true] }).connect,
      runCommand: okVersion,
      connectSocket: acceptConnect,
    });
    assert.equal(result.exitCode, 1, argv[0]);
    assert.equal(result.stdout, "POLICY_DENIED\n", argv[0]);
    assert.equal(sent.length, 1, `${String(argv[0])} sends one request`);
  }
});

const STARTUP_NOTICE =
  "A previous daemon's sandbox was destroyed at startup: 1 container(s), 0 session record(s). Files in the workspace were kept; state outside it was lost.";

void test("realm mcp writes the up notice to diagnostics once, and nothing when up carries none (CRASH-04)", async () => {
  for (const notice of [STARTUP_NOTICE, undefined]) {
    const daemon = fakeDaemon({
      probes: [true],
      up: () => Promise.resolve(notice === undefined ? STATUS : { ...STATUS, notice }),
    });
    const input = new PassThrough();
    const diagnostics = captureDiagnostics();
    const pending = runCli(["mcp", "--workspace", WORKSPACE], {
      env: ENV,
      spawn: makeSpawn([]),
      connect: daemon.connect,
      mcpInput: input,
      mcpOutput: new PassThrough(),
      diagnostics: diagnostics.stream,
    });
    await untilBooted(daemon);
    input.end();
    const result = await untilShutdown(pending);
    assert.equal(result.exitCode, 0);
    assert.equal(diagnostics.text(), notice === undefined ? "" : `${STARTUP_NOTICE}\n`);
  }
});

void test("realm acp writes the up notice to diagnostics once, and nothing when up carries none (CRASH-04)", async () => {
  for (const notice of [STARTUP_NOTICE, undefined]) {
    const daemon = fakeDaemon({
      probes: [true],
      up: () => Promise.resolve(notice === undefined ? ACTIVE_DAEMON_STATUS : { ...ACTIVE_DAEMON_STATUS, notice }),
    });
    const input = new PassThrough();
    input.end();
    const output = captureDiagnostics();
    const diagnostics = captureDiagnostics();
    const result = await untilShutdown(
      runCli(["acp", "--workspace", WORKSPACE], {
        env: ENV,
        timeoutMs: 500,
        spawn: makeSpawn([]),
        connect: daemon.connect,
        acpInput: input,
        acpOutput: output.stream,
        diagnostics: diagnostics.stream,
      }),
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "", "the notice never reaches stdout");
    assert.equal(output.text(), "", "no frame carries the notice");
    assert.equal(diagnostics.text(), notice === undefined ? "" : `${STARTUP_NOTICE}\n`);
  }
});

void test("realm status prints the daemon's notice inside the JSON result with no new flag (CRASH-04)", async () => {
  const send: SendControlRequest = (_socketPath, request) => {
    const reply: ControlReply = {
      id: request.id,
      result: { ...ACTIVE_DAEMON_STATUS, notice: STARTUP_NOTICE },
    };
    return Promise.resolve(reply);
  };
  const result = await runCli(["status"], { env: ENV, timeoutMs: 500, send, runCommand: okVersion, connectSocket: refuseConnect });
  assert.equal(result.exitCode, 0);
  const printed = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(printed["notice"], STARTUP_NOTICE);
});

void test("realm status prints a daemon reply that has no display.degraded key, and one from a 0.3 daemon that still carries it", async () => {
  for (const display of [
    ACTIVE_DAEMON_STATUS.display,
    { ...ACTIVE_DAEMON_STATUS.display, degraded: false },
  ]) {
    const send: SendControlRequest = (_socketPath, request) => {
      const reply: ControlReply = { id: request.id, result: { ...ACTIVE_DAEMON_STATUS, display } };
      return Promise.resolve(reply);
    };
    const result = await runCli(["status"], { env: ENV, timeoutMs: 500, send, runCommand: okVersion, connectSocket: refuseConnect });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    const printed = JSON.parse(result.stdout) as { display: Record<string, unknown> };
    assert.equal(printed.display["label"], "realm active");
  }
});

function doctorFixFixture(t: TestContext): {
  readonly root: string;
  readonly stateDir: string;
  readonly workspace: string;
  readonly home: string;
  readonly deps: CliDeps;
  readonly effects: string[];
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-cli-fix-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const stateDir = join(root, "state");
  mkdirSync(home);
  mkdirSync(workspace);
  const effects: string[] = [];
  const deps: CliDeps = {
    env: { HOME: home, XDG_CONFIG_HOME: join(root, "config") },
    cwd: join(root, "not-the-configured-workspace"),
    readConfig: () => ({
      image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
      stateDir,
      workspaceRoot: workspace,
    }),
    send: (_socketPath, request) => {
      effects.push(`send:${request.method}`);
      return Promise.resolve({ id: request.id, result: [] });
    },
    connect: () => {
      effects.push("connect");
      return fakeDaemon({ probes: [true] }).connect("", selectionOf(WORKSPACE));
    },
    spawn: () => {
      effects.push("spawn");
      return { unref: () => undefined };
    },
    runCommand: () => Promise.reject(new Error("not installed")),
    connectSocket: refuseConnect,
  };
  return { root, stateDir, workspace, home, deps, effects };
}

function readFixReport(text: string): { readonly dryRun: unknown; readonly fixes: readonly unknown[]; readonly checks: readonly unknown[] } {
  const report: unknown = JSON.parse(text);
  assert.ok(typeof report === "object" && report !== null && "dryRun" in report && "fixes" in report && "checks" in report);
  assert.equal(typeof report.dryRun, "boolean");
  assert.ok(Array.isArray(report.fixes));
  assert.ok(Array.isArray(report.checks));
  const fixes: readonly unknown[] = report.fixes;
  const checks: readonly unknown[] = report.checks;
  return { dryRun: report.dryRun, fixes, checks };
}

void test("ONB-02: doctor --fix repairs locally even when a daemon answers, reports actions and is idempotent", async (t) => {
  const { root, stateDir, deps, effects } = doctorFixFixture(t);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  writeFileSync(join(stateDir, "keep.txt"), "untouched");
  const unrelated = join(root, "unrelated");
  mkdirSync(unrelated);
  chmodSync(unrelated, 0o755);
  const ordinary = await runCli(["doctor"], deps);
  assert.equal(ordinary.exitCode, 0);
  assert.deepEqual(effects, ["send:doctor"]);
  effects.length = 0;

  const first = await runCli(["doctor", "--fix"], deps);
  assert.equal(first.exitCode, 0, first.stderr);
  const report = readFixReport(first.stdout);
  assert.equal(report.dryRun, false);
  const expectedPaths = [stateDir, join(stateDir, "run"), join(stateDir, "sessions")];
  assert.deepEqual(report.fixes, [
    { kind: "set-mode", path: stateDir, previousMode: 0o755, mode: 0o700 },
    { kind: "create-directory", path: join(stateDir, "run"), mode: 0o700 },
    { kind: "create-directory", path: join(stateDir, "sessions"), mode: 0o700 },
  ]);
  for (const path of expectedPaths) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.ok(first.stderr.includes(path));
  }
  assert.ok(report.checks.some((check) => typeof check === "object" && check !== null && "id" in check && check.id === "runtime-roots"));
  assert.deepEqual(effects, [], "repair never asks, starts or connects to the daemon");
  assert.equal(readFileSync(join(stateDir, "keep.txt"), "utf8"), "untouched");
  assert.equal(statSync(unrelated).mode & 0o777, 0o755);
  assert.equal(existsSync(join(stateDir, "secrets")), false, "private-root provisioning is not a repair action");
  assert.equal(existsSync(join(stateDir, "sandboxes")), false);

  const second = await runCli(["doctor", "--fix"], deps);
  assert.equal(second.exitCode, 0);
  assert.deepEqual(readFixReport(second.stdout).fixes, []);
  assert.deepEqual(effects, []);
});

void test("ONB-02: doctor --fix --dry-run reports proposed actions without creating or changing anything", async (t) => {
  const { stateDir, deps, effects } = doctorFixFixture(t);
  const missing = await runCli(["doctor", "--fix", "--dry-run"], deps);
  assert.equal(missing.exitCode, 0, missing.stderr);
  assert.equal(readFixReport(missing.stdout).dryRun, true);
  assert.equal(existsSync(stateDir), false);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  const planned = await runCli(["doctor", "--fix", "--dry-run"], deps);
  assert.equal(planned.exitCode, 0, planned.stderr);
  assert.equal(statSync(stateDir).mode & 0o777, 0o755);
  assert.equal(existsSync(join(stateDir, "run")), false);
  assert.equal(existsSync(join(stateDir, "sessions")), false);
  assert.match(planned.stderr, /would/);
  const applied = await runCli(["doctor", "--fix"], deps);
  assert.deepEqual(readFixReport(applied.stdout).fixes, readFixReport(planned.stdout).fixes);
  assert.deepEqual(effects, []);
});

void test("ONB-02: invalid doctor flags are usage errors before reading config or contacting the daemon", async () => {
  for (const words of [
    ["--dry-run"], ["--fix", "--fix"], ["--fix", "--dry-run", "--dry-run"],
    ["--dry-run", "--fix"], ["--fix", "extra"], ["--fix=true"], ["--force"], ["--workspace"], ["--workspace", "/tmp", "extra"],
  ]) {
    const result = await runCli(["doctor", ...words], {
      env: {},
      readConfig: () => assert.fail("invalid flags must not read config"),
      send: () => assert.fail("invalid flags must not contact a daemon"),
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /doctor.*--fix.*--dry-run/);
  }
  for (const command of ["up", "status", "down", "metrics", "mcp", "acp"]) {
    assert.equal((await runCli([command, "--fix"], { env: {} })).exitCode, 2);
  }
});

void test("ONB-02: doctor --fix protects configured workspace and HOME rather than the CLI cwd", async (t) => {
  const { workspace, home, deps, effects } = doctorFixFixture(t);
  for (const stateDir of [workspace, home, dirname(workspace)]) {
    const before = statSync(stateDir).mode;
    for (const words of [["--fix"], ["--fix", "--dry-run"]]) {
      const result = await runCli(["doctor", ...words], {
        ...deps,
        readConfig: () => ({
          image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
          stateDir,
          workspaceRoot: workspace,
        }),
      });
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stdout, "SCHEMA_INVALID\n");
      assert.ok(result.stderr.includes(ERROR_CATALOGUE.SCHEMA_INVALID.reason));
      assert.equal(statSync(stateDir).mode, before);
      assert.equal(existsSync(join(stateDir, "run")), false);
    }
  }
  assert.deepEqual(effects, []);
});

void test("ONB-02: doctor --fix refuses symlink children before tightening the state directory", async (t) => {
  const { root, stateDir, deps, effects } = doctorFixFixture(t);
  const outside = join(root, "outside");
  mkdirSync(outside);
  chmodSync(outside, 0o755);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  symlinkSync(outside, join(stateDir, "sessions"));
  for (const words of [["--fix"], ["--fix", "--dry-run"]]) {
    const result = await runCli(["doctor", ...words], deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.ok(result.stderr.includes(ERROR_CATALOGUE.SCHEMA_INVALID.reason));
    assert.match(result.stderr, /symlink/);
    assert.equal(statSync(stateDir).mode & 0o777, 0o755);
    assert.equal(statSync(outside).mode & 0o777, 0o755);
    assert.equal(existsSync(join(stateDir, "run")), false);
  }
  assert.deepEqual(effects, []);
});

void test("ONB-02: doctor --fix refuses missing config with an init hint while ordinary doctor stays diagnostic", async (t) => {
  const { deps, effects } = doctorFixFixture(t);
  const unreadable = { ...deps, readConfig: () => { throw new RealmError("SCHEMA_INVALID"); } };
  const fix = await runCli(["doctor", "--fix"], unreadable);
  assert.equal(fix.exitCode, 1);
  assert.equal(fix.stdout, "SCHEMA_INVALID\n");
  assert.match(fix.stderr, /realm init/);
  const ordinary = await runCli(["doctor"], unreadable);
  assert.equal(ordinary.exitCode, 0);
  const dry = await runCli(["doctor", "--fix", "--dry-run"], unreadable);
  assert.equal(dry.exitCode, 1);
  assert.equal(dry.stdout, "SCHEMA_INVALID\n");
  assert.match(dry.stderr, /realm init/);
  assert.deepEqual(effects, []);
});

void test("ONB-01: init is dispatched before config resolution, exits by the documented codes, and never contacts a daemon", async (t) => {
  const { root, stateDir, workspace, home, deps, effects } = doctorFixFixture(t);
  const image = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
  let configReads = 0;
  const initDeps: CliDeps = {
    ...deps,
    env: { PATH: "/usr/bin", HOME: home, XDG_CONFIG_HOME: join(root, "config") },
    cwd: root,
    readConfig: () => {
      configReads += 1;
      throw new RealmError("SCHEMA_INVALID");
    },
  };
  const usage = await runCli(["init"], initDeps);
  assert.equal(usage.exitCode, 2);
  assert.equal(usage.stdout, "");
  assert.match(usage.stderr, /realm init: usage:/);

  const initArgs = ["init", "--image", image, "--workspace", workspace, "--state-dir", stateDir];
  const written = await runCli(initArgs, initDeps);
  assert.equal(written.exitCode, 0, written.stderr);
  assert.equal(written.stdout.endsWith("\n") && written.stdout.trimEnd().split("\n").length === 1, true, "one JSON line on stdout");
  const summary: unknown = JSON.parse(written.stdout);
  assert.ok(typeof summary === "object" && summary !== null && "mode" in summary);
  assert.equal(summary.mode, "fail-closed");
  assert.equal(existsSync(join(root, "config", "realm", "config.json")), true);

  const refused = await runCli(initArgs, initDeps);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stdout, "SCHEMA_INVALID\n");
  assert.match(refused.stderr, /realm init:/);

  assert.equal(configReads, 0, "init never reads the runtime config");
  assert.deepEqual(effects, [], "init never contacts or starts a daemon");
});

void test("ONB-02: doctor --fix with no HOME refuses every target and changes nothing", async (t) => {
  const { root, stateDir, workspace, deps, effects } = doctorFixFixture(t);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  const noHome: CliDeps = {
    ...deps,
    env: { PATH: "/usr/bin", XDG_CONFIG_HOME: join(root, "config") },
    readConfig: () => ({
      image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
      stateDir,
      workspaceRoot: workspace,
    }),
  };
  for (const words of [["--fix"], ["--fix", "--dry-run"]]) {
    const result = await runCli(["doctor", ...words], noHome);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.match(result.stderr, /refused .* \(unsafe-target\)/);
    assert.doesNotMatch(result.stderr, /realm init/);
    assert.equal(statSync(stateDir).mode & 0o777, 0o755);
    assert.equal(existsSync(join(stateDir, "run")), false);
    assert.equal(existsSync(join(stateDir, "sessions")), false);
  }
  assert.deepEqual(effects, []);
});

void test("P15-O3: plain doctor exits 0 whatever check statuses a daemon reports", async (t) => {
  const { deps } = doctorFixFixture(t);
  const replies: readonly (readonly unknown[])[] = [[], [{ id: "runtime-roots", status: "fail", fix: "realm init" }]];
  for (const result of replies) {
    const reply = await runCli(["doctor"], {
      ...deps,
      send: (_socketPath, request) => Promise.resolve({ id: request.id, result }),
    });
    assert.equal(reply.exitCode, 0, reply.stderr);
    assert.ok(Array.isArray(JSON.parse(reply.stdout)));
  }
});

void test("ONB-02: the real CLI process exposes dry-run, repair, idempotency, refusal and strict usage", testTimeout(120_000), (t) => {
  const { root, stateDir, workspace, home } = doctorFixFixture(t);
  const configHome = join(root, "config");
  mkdirSync(join(configHome, "realm"), { recursive: true });
  writeFileSync(join(configHome, "realm", "config.json"), JSON.stringify({
    image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
    stateDir,
    workspaceRoot: workspace,
  }));
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  const entry = join(ROOT, "dist", "src", "cli", "main.js");
  const options = {
    cwd: root,
    // An empty PATH and isolated account config keep the real diagnostic probes off the host stack.
    env: { PATH: join(root, "no-binaries"), HOME: home, XDG_CONFIG_HOME: configHome },
    encoding: "utf8" as const,
    timeout: scaledMs(20_000),
  };
  const dry = spawnSync(process.execPath, [entry, "doctor", "--fix", "--dry-run"], options);
  assert.equal(dry.error, undefined);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(readFixReport(dry.stdout).dryRun, true);
  assert.equal(statSync(stateDir).mode & 0o777, 0o755);
  assert.equal(existsSync(join(stateDir, "sessions")), false);
  const fixed = spawnSync(process.execPath, [entry, "doctor", "--fix"], options);
  assert.equal(fixed.error, undefined);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(stateDir, "sessions")).mode & 0o777, 0o700);
  assert.deepEqual(readFixReport(fixed.stdout).fixes, readFixReport(dry.stdout).fixes);
  const again = spawnSync(process.execPath, [entry, "doctor", "--fix"], options);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(readFixReport(again.stdout).fixes, []);
  const invalid = spawnSync(process.execPath, [entry, "doctor", "--dry-run"], options);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Usage:/);
  rmSync(join(stateDir, "sessions"), { recursive: true });
  symlinkSync(workspace, join(stateDir, "sessions"));
  const refused = spawnSync(process.execPath, [entry, "doctor", "--fix"], options);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "SCHEMA_INVALID\n");
  assert.ok(refused.stderr.includes(ERROR_CATALOGUE.SCHEMA_INVALID.reason));
  const diagnostic = spawnSync(process.execPath, [entry, "doctor"], options);
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
});

function hasUidReader(value: NodeJS.Process): value is NodeJS.Process & { getuid: () => number } {
  return typeof value.getuid === "function";
}

void test("ONB-02: doctor --fix refuses foreign ownership with a catalogue code and no mutation", async (t) => {
  const { stateDir, deps, effects } = doctorFixFixture(t);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o755);
  assert.ok(hasUidReader(process), "foreign ownership test requires the Linux UID reader");
  const uid = process.getuid();
  t.mock.method(process, "getuid", () => uid === 0 ? 1 : 0);
  for (const words of [["--fix"], ["--fix", "--dry-run"]]) {
    const result = await runCli(["doctor", ...words], deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.match(result.stderr, /foreign-owner/);
    assert.equal(statSync(stateDir).mode & 0o777, 0o755);
    assert.equal(existsSync(join(stateDir, "run")), false);
  }
  assert.deepEqual(effects, []);
});

// realm checkpoint (RES-04): the CLI over the checkpoint library, on real directories. The registry, the pinned roots and
// the library are the real ones; the daemon's status answer is the only fake.
// The daemon's answer to the status call. Down, no daemon answers, so the fixture starts unreachable.
type CheckpointDaemonAnswer = "active" | "unreachable";

interface CheckpointFixture {
  readonly workspace: string;
  readonly stateDir: string;
  readonly sessionId: string;
  readonly daemon: { answer: CheckpointDaemonAnswer; connects: number };
  readonly deps: CliDeps;
}

function checkpointStatus(answer: CheckpointDaemonAnswer): Promise<DaemonStatus> {
  if (answer === "unreachable") {
    return Promise.reject(new DaemonAbsentError());
  }
  return Promise.resolve<DaemonStatus>({
    ...ACTIVE_DAEMON_STATUS,
    snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "realm checkpoint test", lastTransitionAt: ACTIVE_DAEMON_STATUS.snapshot.lastTransitionAt },
  });
}

function policyOf(roots: readonly string[]): Policy {
  const result = validate("policy", { workspaceRoots: roots });
  assert.ok(result.ok, "the policy fixture must validate");
  return result.value;
}

function checkpointFixture(t: TestContext): CheckpointFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-cli-ckpt-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, "workspace");
  const stateDir = join(root, "state");
  mkdirSync(workspace);
  mkdirSync(join(workspace, "nested"));
  writeFileSync(join(workspace, "a.txt"), "alpha\n");
  writeFileSync(join(workspace, "nested", "b.txt"), "beta\n");
  const daemon: { answer: CheckpointDaemonAnswer; connects: number } = { answer: "unreachable", connects: 0 };
  const deps: CliDeps = {
    env: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config") },
    readConfig: () => ({
      image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
      stateDir,
      workspaceRoot: workspace,
    }),
    // A project stopped with realm down is pinned under the policy roots, which here are the workspace's parent.
    readPolicy: () => policyOf([dirname(workspace)]),
    // No sandbox container, and no container carrying its label: the second half of the stopped proof.
    inspectContainer: () => Promise.resolve(null),
    listContainersByLabel: () => Promise.resolve([]),
    connect: () => {
      daemon.connects += 1;
      return {
        status: () => checkpointStatus(daemon.answer),
        up: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
        call: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
        metrics: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
        rollbackPlan: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
        rollbackExecute: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
        close: () => undefined,
      };
    },
  };
  return { workspace, stateDir, sessionId: selectionOf(workspace).sessionId, daemon, deps };
}

// What up leaves for a bound project: the registry entry, which marks the session bound. The pin that up writes for the
// daemon is not read by the checkpoint command.
function bindWorkspace(fx: CheckpointFixture): void {
  writeWorkspaceEntry(fx.stateDir, bindRoot(fx.workspace), fx.sessionId);
}

// What down leaves: the registry entry is removed, so the project is stopped and the command pins it in memory.
function unbindWorkspace(fx: CheckpointFixture): void {
  removeWorkspaceEntry(fx.stateDir, fx.sessionId);
}

function checkpointArgv(command: "create" | "restore", fx: CheckpointFixture, id: string): string[] {
  return ["checkpoint", command, "--workspace", fx.workspace, "--id", id];
}

// Every path under a directory: a directory maps to "" under a trailing slash, a file to its bytes.
function treeBytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix === "" ? item.name : `${prefix}/${item.name}`;
      const abs = join(current, item.name);
      if (item.isDirectory()) {
        out[`${rel}/`] = "";
        walk(abs, rel);
      } else {
        out[rel] = readFileSync(abs, "utf8");
      }
    }
  };
  walk(dir, "");
  return out;
}

// The success line: one JSON object on stdout.
function jsonLine(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

void test("RES-04 CLI: after down, restore puts back the exact bytes the snapshot recorded after the workspace changes", async (t) => {
  const fx = checkpointFixture(t);
  bindWorkspace(fx);
  unbindWorkspace(fx);
  const original = treeBytes(fx.workspace);
  const created = await runCli(checkpointArgv("create", fx, "before-edit"), fx.deps);
  assert.equal(created.exitCode, 0, created.stderr);
  writeFileSync(join(fx.workspace, "a.txt"), "edited\n");
  rmSync(join(fx.workspace, "nested"), { recursive: true });
  writeFileSync(join(fx.workspace, "added.txt"), "new\n");
  assert.notDeepEqual(treeBytes(fx.workspace), original);
  const restored = await runCli(checkpointArgv("restore", fx, "before-edit"), fx.deps);
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.deepEqual(treeBytes(fx.workspace), original);
  assert.equal(readFileSync(join(fx.workspace, "nested", "b.txt"), "utf8"), "beta\n");
  assert.ok(fx.daemon.connects > 0, "the stopped proof asks the daemon first, then Podman");
});

void test("RES-04 CLI: a malformed id, a relative workspace, a missing flag and an unknown flag exit 2 and change nothing", async (t) => {
  const fx = checkpointFixture(t);
  bindWorkspace(fx);
  unbindWorkspace(fx);
  const before = treeBytes(fx.workspace);
  const cases: readonly (readonly string[])[] = [
    ["create", "--workspace", fx.workspace, "--id", "bad id!"],
    ["create", "--workspace", fx.workspace, "--id", "../escape"],
    ["restore", "--workspace", "relative/workspace", "--id", "before-edit"],
    ["create", "--workspace", fx.workspace],
    ["restore", "--id", "before-edit"],
    ["create", "--workspace", fx.workspace, "--id", "before-edit", "--force"],
    ["create", "--workspace", fx.workspace, "--id", "first", "--id", "second"],
  ];
  for (const words of cases) {
    const result = await runCli(["checkpoint", ...words], fx.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^realm checkpoint: usage:/);
  }
  assert.deepEqual(treeBytes(fx.workspace), before);
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
  assert.equal(fx.daemon.connects, 0);
});

void test("RES-04 CLI: a runtime config the loader refuses makes checkpoint exit 2 and names the catalogue code", async (t) => {
  const fx = checkpointFixture(t);
  const refused = { ...fx.deps, readConfig: () => ({ hostNetwork: true }) };
  const result = await runCli(checkpointArgv("create", fx, "before-edit"), refused);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^realm checkpoint: cannot resolve a state directory .*\(SCHEMA_INVALID\)\n$/);
});

void test("RES-04 CLI: an unregistered workspace outside the policy roots is refused with POLICY_DENIED and nothing is written", async (t) => {
  const fx = checkpointFixture(t);
  const elsewhere = join(dirname(fx.workspace), "elsewhere");
  mkdirSync(elsewhere);
  const denied = { ...fx.deps, readPolicy: () => policyOf([elsewhere]) };
  const before = treeBytes(fx.workspace);
  for (const command of ["create", "restore"] as const) {
    const result = await runCli(checkpointArgv(command, fx, "before-edit"), denied);
    assert.equal(result.exitCode, 1, command);
    assert.equal(result.stdout, "POLICY_DENIED\n");
    assert.ok(result.stderr.includes(ERROR_CATALOGUE.POLICY_DENIED.reason));
  }
  assert.deepEqual(treeBytes(fx.workspace), before);
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
  assert.equal(existsSync(join(fx.stateDir, "workspaces")), false, "no registry entry may be written");
});

void test("RES-04 CLI: a daemon that cannot answer for a bound session refuses create and restore with REALM_NOT_ACTIVE and writes nothing", async (t) => {
  const fx = checkpointFixture(t);
  bindWorkspace(fx);
  unbindWorkspace(fx);
  const made = await runCli(checkpointArgv("create", fx, "before-edit"), fx.deps);
  assert.equal(made.exitCode, 0, made.stderr);
  writeFileSync(join(fx.workspace, "a.txt"), "edited\n");
  const edited = treeBytes(fx.workspace);
  const checkpoints = treeBytes(join(fx.stateDir, "checkpoints"));
  bindWorkspace(fx);
  fx.daemon.answer = "unreachable";
  const created = await runCli(checkpointArgv("create", fx, "after-silence"), fx.deps);
  assert.equal(created.exitCode, 1);
  assert.equal(created.stdout, "REALM_NOT_ACTIVE\n");
  assert.ok(created.stderr.includes(ERROR_CATALOGUE.REALM_NOT_ACTIVE.reason));
  const restored = await runCli(checkpointArgv("restore", fx, "before-edit"), fx.deps);
  assert.equal(restored.exitCode, 1);
  assert.equal(restored.stdout, "REALM_NOT_ACTIVE\n");
  assert.ok(restored.stderr.includes(ERROR_CATALOGUE.REALM_NOT_ACTIVE.reason));
  assert.deepEqual(treeBytes(fx.workspace), edited);
  assert.deepEqual(treeBytes(join(fx.stateDir, "checkpoints")), checkpoints);
});

void test("RES-04 CLI: a running sandbox refuses create and restore with LOCK_CONFLICT and the workspace unchanged", async (t) => {
  const fx = checkpointFixture(t);
  bindWorkspace(fx);
  unbindWorkspace(fx);
  const made = await runCli(checkpointArgv("create", fx, "before-edit"), fx.deps);
  assert.equal(made.exitCode, 0, made.stderr);
  writeFileSync(join(fx.workspace, "a.txt"), "edited\n");
  const edited = treeBytes(fx.workspace);
  bindWorkspace(fx);
  fx.daemon.answer = "active";
  const restored = await runCli(checkpointArgv("restore", fx, "before-edit"), fx.deps);
  assert.equal(restored.exitCode, 1);
  assert.equal(restored.stdout, "LOCK_CONFLICT\n");
  assert.ok(restored.stderr.includes(ERROR_CATALOGUE.LOCK_CONFLICT.reason));
  assert.deepEqual(treeBytes(fx.workspace), edited);
  const during = await runCli(checkpointArgv("create", fx, "while-running"), fx.deps);
  assert.equal(during.exitCode, 1);
  assert.equal(during.stdout, "LOCK_CONFLICT\n");
  assert.equal(existsSync(join(fx.stateDir, "checkpoints", fx.sessionId, "while-running")), false);
  assert.deepEqual(treeBytes(fx.workspace), edited);
});

void test("RES-04 CLI: create and restore print one JSON line whose entries count matches the stored manifest", async (t) => {
  const fx = checkpointFixture(t);
  bindWorkspace(fx);
  unbindWorkspace(fx);
  const created = await runCli(checkpointArgv("create", fx, "before-edit"), fx.deps);
  assert.equal(created.exitCode, 0, created.stderr);
  assert.equal(created.stderr, "");
  const stored = JSON.parse(
    readFileSync(join(fx.stateDir, "checkpoints", fx.sessionId, "before-edit", "manifest.json"), "utf8"),
  ) as { readonly entries: readonly unknown[] };
  assert.deepEqual(Object.keys(jsonLine(created.stdout)).sort(), ["checkpointId", "command", "entries"]);
  assert.deepEqual(jsonLine(created.stdout), { command: "create", checkpointId: "before-edit", entries: stored.entries.length });
  const restored = await runCli(checkpointArgv("restore", fx, "before-edit"), fx.deps);
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.equal(restored.stderr, "");
  assert.deepEqual(jsonLine(restored.stdout), { command: "restore", checkpointId: "before-edit", entries: stored.entries.length });
});

void test("CLI-01: a non-RealmError thrown by the dial after attach is one catalogue-coded stderr line with exit 1 and no rejection", async () => {
  const daemon = fakeDaemon({ probes: [true] });
  const diagnostics = captureDiagnostics();
  let dials = 0;
  // The first dial is the attach probe, which answers. The second is the dispatcher dial made after attach, which throws.
  const connect: ConnectDaemon = (socketPath, selection) => {
    dials += 1;
    if (dials > 1) {
      throw new Error("dial exploded");
    }
    return daemon.connect(socketPath, selection);
  };
  const input = new PassThrough();
  const pending = runCli(["mcp", "--workspace", WORKSPACE], {
    env: ENV,
    cwd: WORKSPACE,
    timeoutMs: 500,
    daemonEntry: DAEMON_ENTRY,
    connect,
    mcpInput: input,
    mcpOutput: new PassThrough(),
    diagnostics: diagnostics.stream,
  });
  await pollUntil(() => diagnostics.text() !== "", "the dial failure written to diagnostics");
  input.end();
  const result = await untilShutdown(pending);
  assert.equal(dials, 2);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "", "the line was written when the boot settled");
  assert.equal(diagnostics.text(), `SCHEMA_INVALID: ${ERROR_CATALOGUE.SCHEMA_INVALID.reason}\n`);
});
