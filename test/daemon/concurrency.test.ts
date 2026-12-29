// Concurrent tool dispatch proof (V15-CONC, Phase 95). One connection may pipeline frames:
// tool and read-only frames execute concurrently and reply by request id on completion, while
// lifecycle frames stay ordered barriers. The barrier dispatcher below only releases when two
// calls are in flight at once, so every assertion here fails against a serial frame loop.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeRequest, sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { connectDaemon, selectionOf } from "../../src/daemon/client.js";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import type { SessionContainers } from "../../src/runtime/session-execution.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { CAPABILITY_TOKENS_OFF } from "../support/policy-document.js";
import { boundedWait, scaledMs } from "../support/timing.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-10-21T09:30:00.000Z";

interface Fixture {
  readonly ws: string;
  readonly stateDir: string;
}

const scratchDirs: string[] = [];
after(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDirs(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-conc-")));
  scratchDirs.push(base);
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  return { ws, stateDir: join(base, "state") };
}

function daemonOptions(fixture: Fixture): StartDaemonOptions {
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-conc-policy-")));
  scratchDirs.push(policyDir);
  const policyPath = join(policyDir, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ ...CAPABILITY_TOKENS_OFF, mode: "advisory", workspaceRoots: [fixture.ws] }));
  const libpod: SessionContainers = {
    info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
    listContainersByLabel: () => Promise.resolve([]),
    inspectContainer: () => Promise.resolve(null),
    stopContainer: () => Promise.resolve(),
    removeContainer: () => Promise.resolve(),
  };
  return {
    runtimeInput: { image: IMAGE, stateDir: fixture.stateDir, workspaceRoot: fixture.ws },
    policyPath,
    exec: new FakeExecutionService(),
    libpod,
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
  };
}

async function cleanupDaemon(daemon: StartedDaemon): Promise<void> {
  await boundedWait(daemon.stop(), "daemon stop during cleanup").catch(() => undefined);
  await boundedWait(daemon.done, "daemon done during cleanup").catch(() => undefined);
}

function entryOf(daemon: StartedDaemon, fixture: Fixture): SessionEntry {
  const entry = daemon.session(selectionOf(fixture.ws).sessionId);
  assert.ok(entry !== undefined, "the workspace's session is admitted");
  return entry;
}

// Collects every reply line on one socket and answers waiters by request id.
interface ReplyCollector {
  byId(id: string): Promise<ControlReply>;
  seen(id: string): boolean;
}

function collectReplies(socket: Socket): ReplyCollector {
  const arrived = new Map<string, ControlReply>();
  const waiters = new Map<string, (reply: ControlReply) => void>();
  let text = "";
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString();
    for (;;) {
      const end = text.indexOf("\n");
      if (end === -1) {
        return;
      }
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      const reply = JSON.parse(line) as ControlReply;
      arrived.set(String(reply.id), reply);
      waiters.get(String(reply.id))?.(reply);
    }
  });
  return {
    byId: (id) => {
      const hit = arrived.get(id);
      if (hit !== undefined) {
        return Promise.resolve(hit);
      }
      return new Promise<ControlReply>((resolve) => {
        waiters.set(id, resolve);
      });
    },
    seen: (id) => arrived.has(id),
  };
}

void test("V15-CONC: tool frames pipelined on one connection overlap and a status frame is not blocked behind them", async (t) => {
  const fixture = makeDirs();
  const daemon = await startDaemon(daemonOptions(fixture));
  t.after(() => cleanupDaemon(daemon));
  await sendRequest(daemon.socketPath, { id: "up-1", method: "up", params: { workspaceRoot: fixture.ws } });

  // The barrier: a call returns only once the test opens the gate, and the test opens it only
  // after both calls have entered — a serial loop deadlocks here and boundedWait fails it.
  let entered = 0;
  let active = 0;
  let maxActive = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let bothEntered: (() => void) | undefined;
  const enteredTwice = new Promise<void>((resolve) => {
    bothEntered = resolve;
  });
  const dispatcher = entryOf(daemon, fixture).handle.dispatcher;
  dispatcher.call = async (): Promise<ToolOutcome> => {
    entered += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (entered === 2) {
      bothEntered?.();
    }
    await gate;
    active -= 1;
    return { outcome: "done", tool: "exec", value: { exitCode: 0, stdout: "", stderr: "", truncated: false } };
  };

  const socket = createConnection(daemon.socketPath);
  t.after(() => {
    socket.destroy();
  });
  const replies = collectReplies(socket);
  const selection = { selection: selectionOf(fixture.ws) };
  // Three frames in one write: two exec tools, then a status behind them.
  socket.write(
    encodeRequest({ id: "t1", method: "tool", params: { ...selection, tool: { exec: { argv: ["a"] } } } }) +
      encodeRequest({ id: "t2", method: "tool", params: { ...selection, tool: { exec: { argv: ["b"] } } } }) +
      encodeRequest({ id: "s1", method: "status", params: selection }),
  );

  await boundedWait(enteredTwice, "both pipelined tool calls in flight at once");
  const status = await boundedWait(replies.byId("s1"), "status reply while exec calls are held");
  assert.equal(status.id, "s1");
  assert.equal(status.error, undefined);
  assert.equal(maxActive, 2, "both exec calls were in flight simultaneously");
  assert.equal(replies.seen("t1"), false, "the held exec calls have not replied yet");
  assert.equal(replies.seen("t2"), false, "the held exec calls have not replied yet");

  openGate?.();
  const [first, second] = await boundedWait(Promise.all([replies.byId("t1"), replies.byId("t2")]), "exec replies after the gate opens");
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  socket.destroy();

  await sendRequest(daemon.socketPath, { id: "d1", method: "down", params: selection });
  await boundedWait(daemon.done, "daemon done");
});

void test("V15-CONC: concurrent writes to one path never tear, disjoint writes all land, and audit seq stays a strict chain", async (t) => {
  const fixture = makeDirs();
  const daemon = await startDaemon(daemonOptions(fixture));
  t.after(() => cleanupDaemon(daemon));
  const client = connectDaemon(daemon.socketPath, selectionOf(fixture.ws));
  await client.up();

  const payloads = Array.from({ length: 8 }, (_unused, index) => `payload-${String(index)}-${"x".repeat(50_000)}`);
  const disjoint = Array.from({ length: 4 }, (_unused, index) => `disjoint-${String(index)}-${"y".repeat(10_000)}`);
  const settled = await Promise.allSettled([
    ...payloads.map((content) => client.call({ write: { path: "race.txt", content } })),
    ...disjoint.map((content, index) => client.call({ write: { path: `solo-${String(index)}.txt`, content } })),
  ]);

  const raceOutcomes = settled.slice(0, payloads.length);
  const soloOutcomes = settled.slice(payloads.length);
  // A same-path contender is turned away by the lock or lands whole; it never lands in pieces.
  assert.ok(
    raceOutcomes.some((entry) => entry.status === "fulfilled" && entry.value.outcome === "done"),
    "at least one same-path write lands",
  );
  const landed = readFileSync(join(fixture.ws, "race.txt"), "utf8");
  assert.ok(payloads.includes(landed), "the raced file holds one complete payload, never a mixture");
  soloOutcomes.forEach((entry, index) => {
    assert.equal(entry.status, "fulfilled", `disjoint write ${String(index)} is admitted`);
    assert.equal(readFileSync(join(fixture.ws, `solo-${String(index)}.txt`), "utf8"), disjoint[index]);
  });

  // The audit append assigns seq synchronously at write time, so concurrent admissions and
  // results still form one gapless chain.
  const sessionId = selectionOf(fixture.ws).sessionId;
  const seqs = readFileSync(join(fixture.stateDir, "audit", `${sessionId}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as Record<string, unknown>)["seq"]);
  assert.ok(seqs.length >= payloads.length, "the concurrent writes were audited");
  seqs.forEach((seq, index) => {
    assert.equal(seq, index + 1, "audit seq is gapless under concurrency");
  });

  client.close();
  await sendRequest(daemon.socketPath, { id: "d1", method: "down", params: { selection: selectionOf(fixture.ws) } });
  await boundedWait(daemon.done, "daemon done");
});

void test("V15-CONC: the in-flight bound is daemon-wide, so many connections cannot multiply it", async (t) => {
  const fixture = makeDirs();
  const daemon = await startDaemon(daemonOptions(fixture));
  t.after(() => cleanupDaemon(daemon));
  await sendRequest(daemon.socketPath, { id: "up-1", method: "up", params: { workspaceRoot: fixture.ws } });

  let entered = 0;
  let active = 0;
  let maxActive = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let sixtyFourEntered: (() => void) | undefined;
  const entered64 = new Promise<void>((resolve) => {
    sixtyFourEntered = resolve;
  });
  const dispatcher = entryOf(daemon, fixture).handle.dispatcher;
  dispatcher.call = async (): Promise<ToolOutcome> => {
    entered += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (entered === 64) {
      sixtyFourEntered?.();
    }
    await gate;
    active -= 1;
    return { outcome: "done", tool: "exec", value: { exitCode: 0, stdout: "", stderr: "", truncated: false } };
  };

  const selection = { selection: selectionOf(fixture.ws) };
  const sockets: Socket[] = [];
  const replies: ReplyCollector[] = [];
  const count = 70;
  for (let index = 0; index < count; index += 1) {
    const socket = createConnection(daemon.socketPath);
    sockets.push(socket);
    replies.push(collectReplies(socket));
    socket.write(encodeRequest({ id: `t${String(index)}`, method: "tool", params: { ...selection, tool: { exec: { argv: ["a"] } } } }));
  }
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });

  await boundedWait(entered64, "64 tool calls in flight at once");
  // Give the remaining connections time to reach the daemon: with a per-connection
  // bound they would all enter; with the daemon-wide bound none of them may.
  await new Promise((resolve) => {
    setTimeout(resolve, scaledMs(500));
  });
  assert.equal(entered, 64, "no 65th dispatch starts while 64 are held");
  assert.equal(maxActive, 64, "concurrent dispatches never exceed the daemon-wide bound");

  openGate?.();
  const settled = await boundedWait(
    Promise.all(replies.map((collector, index) => collector.byId(`t${String(index)}`))),
    "every queued tool call replies after the gate opens",
  );
  assert.ok(settled.every((reply) => reply.error === undefined), "every queued call is answered");
  for (const socket of sockets) {
    socket.destroy();
  }

  await sendRequest(daemon.socketPath, { id: "d1", method: "down", params: selection });
  await boundedWait(daemon.done, "daemon done");
});

void test("a control method of one project does not wait for another project's tool call", async (t) => {
  const fixture = makeDirs();
  const daemon = await startDaemon(daemonOptions(fixture));
  t.after(() => cleanupDaemon(daemon));
  await sendRequest(daemon.socketPath, { id: "up-1", method: "up", params: { workspaceRoot: fixture.ws } });
  const other = join(fixture.ws, "other-project");
  mkdirSync(other, { recursive: true });

  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let announce: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    announce = resolve;
  });
  entryOf(daemon, fixture).handle.dispatcher.call = async (): Promise<ToolOutcome> => {
    announce?.();
    await gate;
    return { outcome: "done", tool: "exec", value: { exitCode: 0, stdout: "", stderr: "", truncated: false } };
  };
  const held = sendRequest(daemon.socketPath, {
    id: "t1",
    method: "tool",
    params: { selection: selectionOf(fixture.ws), tool: { exec: { argv: ["a"] } } },
  });
  await boundedWait(entered, "the tool call is held");

  const up = await boundedWait(
    sendRequest(daemon.socketPath, { id: "up-2", method: "up", params: { workspaceRoot: other } }),
    "the other project's up",
  );
  assert.equal(up.error, undefined);
  const down = await boundedWait(
    sendRequest(daemon.socketPath, { id: "d-other", method: "down", params: { selection: selectionOf(other) } }),
    "the other project's down",
  );
  assert.equal(down.error, undefined);

  openGate?.();
  assert.equal((await boundedWait(held, "the held tool reply")).error, undefined);
  await sendRequest(daemon.socketPath, { id: "d1", method: "down", params: { selection: selectionOf(fixture.ws) } });
  await boundedWait(daemon.done, "daemon done");
});
