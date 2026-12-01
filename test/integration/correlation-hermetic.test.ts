// Phase 64 U6: hermetic end-to-end correlation. A real daemon on a real Unix
// socket with inline fixtures (temporary directories, a policy file, the fake
// execution service, a stub libpod double, a stub runner, a scripted probe),
// a real control client, and the real MCP server wired through the host-style
// forward `(tool, context) => client.call(tool, context)`. No Podman runs.
//   valid-id run: the caller id crosses the MCP path, the tool.result log and
//     both audit lines.
//   denial run: a pre-admission SHELL_NOT_ALLOWED joins the same id on the
//     reply and the tool.result log, with no audit lines for it.
//   id-less run: one minted id joins the log with both audit lines, and no
//     host or kid label is invented.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { connectDaemon, selectionOf, type DaemonClient } from "../../src/daemon/client.js";
import { isRecord } from "../../src/daemon/channel.js";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import { createLogger } from "../../src/observe/logger.js";
import { isCorrelationId } from "../../src/observe/ids.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import type { SessionContainers } from "../../src/runtime/session-execution.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { boundedWait } from "../support/timing.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-10-21T09:30:00.000Z";
const CALLER = "hermetic-caller-64";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface World {
  readonly daemon: StartedDaemon;
  readonly client: DaemonClient;
  readonly lines: string[];
  readonly stateDir: string;
  readonly ws: string;
  readonly sessionId: string;
  readonly upId: string;
  readonly forward: McpDispatcher;
}

async function startWorld(t: TestContext): Promise<World> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-corr-hermetic-")));
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "doc.txt"), "original");
  const stateDir = join(base, "state");
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-corr-hermetic-policy-")));
  const policyPath = join(policyDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({ mode: "advisory", workspaceRoots: [ws], capabilityTokens: { mode: "off" } }),
  );
  const lines: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line) => {
        lines.push(line);
        return true;
      },
    },
    level: "debug",
    now: () => new Date(CLOCK_ISO),
  });
  const libpod: SessionContainers = {
    info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
    listContainersByLabel: () => Promise.resolve([]),
    inspectContainer: () => Promise.resolve(null),
    stopContainer: () => Promise.resolve(),
    removeContainer: () => Promise.resolve(),
  };
  const options: StartDaemonOptions = {
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: ws },
    policyPath,
    exec: new FakeExecutionService(),
    libpod,
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
    logger,
  };
  const daemon = await startDaemon(options);
  const selection = selectionOf(ws);
  const client = connectDaemon(daemon.socketPath, selection);
  const up = await client.up();
  assert.equal(up.snapshot.state, "active");
  const upEnd = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((line) => line["event"] === "up.end");
  const upId: unknown = upEnd?.["upId"];
  if (!isCorrelationId(upId)) {
    assert.fail("up.end carries the admitting id");
  }
  const forward: McpDispatcher = {
    call: (tool: unknown, context?: { readonly correlationId?: string }) => client.call(tool, context),
  };
  t.after(async () => {
    try {
      await boundedWait(daemon.stop(), "daemon stop");
    } catch {
      // Best effort on the way out.
    }
    await boundedWait(daemon.done, "daemon done").catch(() => undefined);
    client.close();
    rmSync(base, { recursive: true, force: true });
    rmSync(policyDir, { recursive: true, force: true });
  });
  return { daemon, client, lines, stateDir, ws, sessionId: selection.sessionId, upId, forward };
}

function mcpLine(id: number, name: string, args: unknown, correlationId?: string): string {
  const params: Record<string, unknown> = { name, arguments: args };
  if (correlationId !== undefined) {
    params["_meta"] = { correlationId };
  }
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params });
}

async function driveMcp(forward: McpDispatcher, lines: readonly string[]): Promise<Record<string, unknown>[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const server = createMcpServer(forward, input, output, stderr);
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
  assert.ok(stdout.endsWith("\n"));
  return stdout
    .slice(0, -1)
    .split("\n")
    .map((line) => (JSON.parse(line) as Record<string, unknown>)["result"] as Record<string, unknown>);
}

function toolResults(lines: string[]): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["event"] === "tool.result");
}

function auditLines(world: World): Record<string, unknown>[] {
  const file = join(world.stateDir, "audit", `${world.sessionId}.jsonl`);
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("U6 hermetic: a valid caller id crosses the MCP path, the tool.result log and both audit lines", async (t) => {
  const world = await startWorld(t);
  const [reply] = await driveMcp(world.forward, [
    mcpLine(1, "exec", { argv: ["/usr/bin/agent", "--serve"] }, CALLER),
  ]);
  assert.equal(reply?.["isError"], false);
  const logged = toolResults(world.lines).filter((line) => line["correlationId"] === CALLER);
  assert.equal(logged.length, 1, "exactly one tool.result line joins on the caller id");
  const firstLogged = logged[0];
  assert.ok(firstLogged);
  assert.equal(firstLogged["outcome"], "done");
  assert.equal(firstLogged["upId"], world.upId);
  const joined = auditLines(world).filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "both audit lines join on the caller id",
  );
  for (const line of joined) {
    assert.equal(line["upId"], world.upId);
  }
});

void test("U6 hermetic: a pre-admission denial joins the caller id on the reply and the tool.result log", async (t) => {
  const world = await startWorld(t);
  const [reply] = await driveMcp(world.forward, [
    mcpLine(1, "exec", { shell: true, script: "echo hi" }, CALLER),
  ]);
  assert.equal(reply?.["isError"], true);
  const content = reply["structuredContent"];
  assert.ok(isRecord(content));
  assert.equal(content["code"], "SHELL_NOT_ALLOWED");
  const logged = toolResults(world.lines).filter((line) => line["correlationId"] === CALLER);
  assert.equal(logged.length, 1, "the denial still logs one tool.result line on the caller id");
  const firstDenied = logged[0];
  assert.ok(firstDenied);
  assert.equal(firstDenied["outcome"], "refused");
  assert.equal(firstDenied["code"], "SHELL_NOT_ALLOWED");
  assert.deepEqual(
    auditLines(world).filter((line) => line["correlationId"] === CALLER),
    [],
    "a call refused before admission writes no audit line",
  );
});

void test("U6 hermetic: an id-less run mints one id and invents no labels", async (t) => {
  const world = await startWorld(t);
  const [reply] = await driveMcp(world.forward, [mcpLine(1, "status", {})]);
  assert.equal(reply?.["isError"], false);
  const results = toolResults(world.lines);
  assert.equal(results.length, 1);
  const minted = results[0]?.["correlationId"];
  assert.match(String(minted), ID_PATTERN);
  const joined = auditLines(world).filter((line) => line["correlationId"] === minted);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "one minted id joins the log with both audit lines",
  );
  for (const line of [results[0] as Record<string, unknown>, ...joined]) {
    assert.equal("host" in line, false, "no host label is invented for an id-less run");
    assert.equal("kid" in line, false, "no key label is invented for an id-less run");
  }
});
