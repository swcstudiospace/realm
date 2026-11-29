// Phase 64 live case (SC-1): one joined flow where runnable. A caller id supplied at the
// MCP host surface flows into the live daemon's dispatch pipeline and audit: the exec
// admission and result lines share it, and the denial result line of a failed execution
// joins on it too. A control-channel call shows the daemon leg unchanged (the daemon-minted
// id joins the tool.result log line with both audit lines).
//
// Gate. Without Podman 5.x every test skips with a reason naming the cause
// (PODMAN_MISSING / PODMAN_UNSUPPORTED_VERSION), the same pattern as
// test/integration/containment-escape.test.ts. The daemon itself runs over the existing
// fakes (FakeExecutionService, a libpod double, a stub runOpenShell), exactly as the
// containment suite does; Podman 5.x is the environment gate for a live verdict.
import { execFile } from "node:child_process";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { sendRequest } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import { createLogger, type Logger } from "../../src/observe/logger.js";
import { podmanSkipReason, type PodmanProbe } from "../../src/runtime/podman-version.js";
import { OpenShellRunnerError } from "../../src/runtime/openshell.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { CAPABILITY_TOKENS_OFF } from "../support/policy-document.js";
import { boundedWait } from "../support/timing.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";

// ---- Gate -------------------------------------------------------------------

const PROBE_TIMEOUT_MS = 5_000;

function probePodman(): Promise<PodmanProbe> {
  return new Promise((resolve) => {
    execFile("podman", ["--version"], { timeout: PROBE_TIMEOUT_MS }, (error, stdout) => {
      if (error !== null) {
        resolve({ kind: "unavailable" });
        return;
      }
      resolve({ kind: "output", stdout });
    });
  });
}

const probe = await probePodman();
const gate = podmanSkipReason(probe);

// ---- Live world ---------------------------------------------------------------

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-10-21T09:30:00.000Z";
const CALLER = "live-caller-phase-64";

interface LiveDaemon {
  readonly daemon: StartedDaemon;
  readonly base: string;
  readonly ws: string;
  readonly stateDir: string;
  readonly policyDir: string;
  readonly lines: string[];
  readonly logger: Logger;
  readonly failNextExec: () => void;
}

async function startLiveDaemon(): Promise<LiveDaemon> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-correlation-live-")));
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  const stateDir = join(base, "state");
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-correlation-policy-")));
  const policyPath = join(policyDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({ ...CAPABILITY_TOKENS_OFF, mode: "fail-closed", workspaceRoots: [ws] }),
  );
  const lines: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line) => {
        lines.push(line);
        return true;
      },
    },
    level: "info",
    now: () => new Date(CLOCK_ISO),
  });
  let failNext = false;
  const options: StartDaemonOptions = {
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: ws },
    policyPath,
    logger,
    exec: new FakeExecutionService(),
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new OpenShellRunnerError("timed-out"));
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false });
    },
    libpod: {
      info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
      listContainersByLabel: () => Promise.resolve([]),
      inspectContainer: () => Promise.resolve(null),
      stopContainer: () => Promise.resolve(),
      removeContainer: () => Promise.resolve(),
    },
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
  };
  const daemon = await startDaemon(options);
  return {
    daemon,
    base,
    ws,
    stateDir,
    policyDir,
    lines,
    logger,
    failNextExec: () => {
      failNext = true;
    },
  };
}

async function stopLiveDaemon(live: LiveDaemon): Promise<void> {
  try {
    await boundedWait(live.daemon.stop(), "daemon stop during cleanup");
  } catch {
    // A teardown that failed still leaves the daemon stopped; done reports through.
  }
  await boundedWait(live.daemon.done, "daemon done during cleanup").catch(() => undefined);
  rmSync(live.base, { recursive: true, force: true });
  rmSync(live.policyDir, { recursive: true, force: true });
}

function auditLinesOf(live: LiveDaemon, sessionId: string): Record<string, unknown>[] {
  return readFileSync(join(live.stateDir, "audit", `${sessionId}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function driveLines(dispatcher: McpDispatcher, lines: readonly string[]): Promise<string[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer(dispatcher, input, output);
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += String(chunk);
  });
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();
  await boundedWait(server.closed, "mcp server close after stdin ended");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return stdout === "" ? [] : stdout.slice(0, -1).split("\n");
}

function mcpCall(id: number, tool: string, args: unknown, correlationId?: string): string {
  const params: Record<string, unknown> = { name: tool, arguments: args };
  if (correlationId !== undefined) {
    params["_meta"] = { correlationId };
  }
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params });
}

function structuredOf(line: string): Record<string, unknown> {
  const parsed = JSON.parse(line) as { result: { structuredContent: Record<string, unknown> } };
  return parsed.result.structuredContent;
}

// ---- SC-1 ---------------------------------------------------------------------

void test("Phase 64 SC-1: a caller id flows host surface into the live daemon audit, denials joined", { skip: gate }, async (t) => {
  const live = await startLiveDaemon();
  t.after(() => stopLiveDaemon(live));
  const sessionId = selectionOf(live.ws).sessionId;

  const up = await sendRequest(live.daemon.socketPath, {
    id: "up-1",
    method: "up",
    params: { workspaceRoot: realpathSync(live.ws) },
  });
  assert.equal(up.error, undefined, "the live session admits before the joined flow");

  const entry: SessionEntry | undefined = live.daemon.session(sessionId);
  assert.ok(entry !== undefined, "the workspace session is admitted");
  const dispatcher = entry.handle.dispatcher;

  const replies = await driveLines(dispatcher, [
    mcpCall(1, "exec", { argv: ["/usr/bin/agent", "--serve"] }, CALLER),
  ]);
  assert.equal(replies.length, 1);
  assert.equal(structuredOf(replies[0] as string)["outcome"], "done");
  const joined = auditLinesOf(live, sessionId).filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "the caller id crosses the host surface into both audit lines of the live daemon",
  );

  live.failNextExec();
  const denied = await driveLines(dispatcher, [
    mcpCall(2, "exec", { argv: ["/usr/bin/agent", "--serve"] }, CALLER),
  ]);
  assert.equal(denied.length, 1);
  assert.equal(structuredOf(denied[0] as string)["code"], "TOOL_TIMEOUT");
  const denials = auditLinesOf(live, sessionId).filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    denials.map((line) => line["phase"]),
    ["admission", "result", "admission", "result"],
    "both calls join on the caller id",
  );
  assert.equal(denials[3]?.["outcome"], "TOOL_TIMEOUT", "the denial record carries the caller id");

  for (const line of joined) {
    assert.equal("host" in line, false, "no host label is invented for the live flow");
    assert.equal("kid" in line, false, "no key label is invented for the live flow");
  }

  await sendRequest(live.daemon.socketPath, {
    id: "down-1",
    method: "down",
    params: { selection: selectionOf(live.ws) },
  });
});

void test("Phase 64 SC-1 control: the daemon leg still joins its minted id across log and audit", { skip: gate }, async (t) => {
  const live = await startLiveDaemon();
  t.after(() => stopLiveDaemon(live));

  const up = await sendRequest(live.daemon.socketPath, {
    id: "up-1",
    method: "up",
    params: { workspaceRoot: realpathSync(live.ws) },
  });
  assert.equal(up.error, undefined);

  const reply = await sendRequest(live.daemon.socketPath, {
    id: "tool-1",
    method: "tool",
    params: { selection: selectionOf(live.ws), tool: { status: {} } },
  });
  assert.equal(reply.error, undefined);
  const logged = live.lines
    .map((line) => JSON.parse(line) as { event?: string; correlationId?: string })
    .find((row) => row.event === "tool.result");
  assert.equal(typeof logged?.correlationId, "string");
  const correlationId = logged?.correlationId as string;
  const sessionId = selectionOf(live.ws).sessionId;
  assert.deepEqual(
    auditLinesOf(live, sessionId)
      .filter((row) => row["correlationId"] === correlationId)
      .map((row) => row["phase"])
      .sort(),
    ["admission", "result"],
    "the daemon-minted id joins the log line with both audit lines",
  );

  await sendRequest(live.daemon.socketPath, {
    id: "down-1",
    method: "down",
    params: { selection: selectionOf(live.ws) },
  });
});
