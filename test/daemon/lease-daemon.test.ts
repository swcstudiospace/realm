// Session fencing through the real daemon (Realm 20, E5, SPE-51389): the lease control method, the fence on mutating tool calls,
// the wedge detector's reap through the controller's destroy, the reap receipt in the audit chain and in status, and the
// token counter across a daemon restart. The daemon runs over a live Unix socket with the fake execution service and no
// container runtime; the daemon's clock is a variable the tests advance, so no case waits for a lease to expire.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERROR_CATALOGUE } from "../../src/core/errors.js";
import { verifyReapReceipt, type ReapReceipt } from "../../src/core/lease-contract.js";
import { sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import type { SessionContainers } from "../../src/runtime/session-execution.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { boundedWait, pollUntil } from "../support/timing.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const START = Date.parse("2026-12-01T00:00:00.000Z");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Rig {
  readonly ws: string;
  readonly stateDir: string;
  readonly exec: FakeExecutionService;
  readonly clock: { now: number };
  readonly sessionId: string;
  start(t: TestContext): Promise<StartedDaemon>;
}

// An empty libpod double: the startup reap finds no container, and nothing is ever inspected or removed.
const EMPTY_LIBPOD: SessionContainers = {
  info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
  listContainersByLabel: () => Promise.resolve([]),
  inspectContainer: () => Promise.resolve(null),
  stopContainer: () => Promise.resolve(),
  removeContainer: () => Promise.resolve(),
};

function rig(): Rig {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-daemon-")));
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-daemon-policy-")));
  scratch.push(base, policyDir);
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "doc.txt"), "original");
  const stateDir = join(base, "state");
  // The policy file lives outside the workspace root, as the loader requires.
  const policyPath = join(policyDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      workspaceRoots: [ws],
      capabilityTokens: { mode: "off" },
      leases: { mode: "enforce", ttlMs: 1000, heartbeatMs: 250, wedgeAfterMs: 2000 },
    }),
  );
  const exec = new FakeExecutionService();
  const clock = { now: START };
  const options: StartDaemonOptions = {
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: ws },
    policyPath,
    exec,
    libpod: EMPTY_LIBPOD,
    clock: () => new Date(clock.now),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
  };
  return {
    ws,
    stateDir,
    exec,
    clock,
    sessionId: selectionOf(ws).sessionId,
    start: async (t) => {
      const daemon = await startDaemon(options);
      t.after(() => daemon.stop().catch(() => undefined));
      return daemon;
    },
  };
}

function resultOf(reply: ControlReply): Record<string, unknown> {
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.ok(typeof reply.result === "object" && reply.result !== null, "the reply carries a result object");
  return reply.result as Record<string, unknown>;
}

function recordOf(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value), "an object");
  return value as Record<string, unknown>;
}

class Driver {
  constructor(
    private readonly rig: Rig,
    private readonly daemon: StartedDaemon,
  ) {}

  private send(id: string, method: string, params: Record<string, unknown>): Promise<ControlReply> {
    return sendRequest(this.daemon.socketPath, { id, method, params }, { timeoutMs: 10_000 });
  }

  up(): Promise<ControlReply> {
    return this.send("up", "up", { workspaceRoot: this.rig.ws });
  }

  lease(op: string, extra: Record<string, unknown> = {}): Promise<ControlReply> {
    return this.send(`lease-${op}`, "lease", { selection: selectionOf(this.rig.ws), op, ...extra });
  }

  async acquire(holder: string): Promise<number> {
    const grant = recordOf(resultOf(await this.lease("acquire", { holder }))["grant"]);
    assert.equal(typeof grant["token"], "number");
    return grant["token"] as number;
  }

  tool(tool: unknown, fence?: number): Promise<ControlReply> {
    return this.send("tool", "tool", { selection: selectionOf(this.rig.ws), tool, ...(fence === undefined ? {} : { fence }) });
  }

  write(content: string, fence?: number): Promise<ControlReply> {
    return this.tool({ write: { path: "doc.txt", content } }, fence);
  }

  rollbackPlan(): Promise<ControlReply> {
    return this.send("rollback-plan", "rollback-plan", { selection: selectionOf(this.rig.ws), toSeq: 0 });
  }

  rollbackExecute(fence?: number, planDigest = "a".repeat(64)): Promise<ControlReply> {
    return this.send("rollback-execute", "rollback-execute", {
      selection: selectionOf(this.rig.ws),
      toSeq: 0,
      planDigest,
      ...(fence === undefined ? {} : { fence }),
    });
  }

  status(): Promise<ControlReply> {
    return this.send("status", "status", { selection: selectionOf(this.rig.ws) });
  }

  down(): Promise<ControlReply> {
    return this.send("down", "down", { selection: selectionOf(this.rig.ws) });
  }
}

function docText(r: Rig): string {
  return readFileSync(join(r.ws, "doc.txt"), "utf8");
}

function auditLines(r: Rig): Record<string, unknown>[] {
  return readFileSync(join(r.stateDir, "audit", `${r.sessionId}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("E5: a leased session accepts only the holder's token; a second driver, a tokenless call and a stale token write nothing", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());

  const token = await d.acquire("driver-a");
  assert.equal(token, 1);
  assert.equal(resultOf(await d.write("from driver a", token))["outcome"], "done");
  assert.equal(docText(r), "from driver a");

  assert.equal((await d.lease("acquire", { holder: "driver-b" })).error?.code, "LEASE_HELD", "one live driver per sandbox");
  assert.equal((await d.write("tokenless", undefined)).error?.code, "LEASE_HELD");
  assert.equal((await d.write("wrong token", 99)).error?.code, "LEASE_STALE_TOKEN");
  assert.equal(docText(r), "from driver a", "every refused write left the file as the holder wrote it");
  assert.equal(resultOf(await d.tool({ read: { path: "doc.txt", maxBytes: 100 } }))["outcome"], "done", "a read needs no token");

  const status = resultOf(await d.status());
  const lease = recordOf(status["lease"]);
  assert.equal(lease["state"], "held");
  assert.equal(lease["holder"], "driver-a");
  assert.equal(JSON.stringify(status).includes('"token"'), false, "status never carries a fencing token");

  const rejected = auditLines(r).filter((line) => line["tool"] === "lease.reject");
  assert.deepEqual(rejected.map((line) => line["outcome"]), ["LEASE_HELD", "LEASE_STALE_TOKEN"]);
});

void test("E5: a heartbeat renews the lease; an expired lease frees the session and the old driver's write is then stale", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());

  const first = await d.acquire("driver-a");
  r.clock.now += 800;
  const renewed = recordOf(resultOf(await d.lease("renew", { holder: "driver-a", token: first }))["grant"]);
  assert.equal(renewed["expiresAt"], new Date(r.clock.now + 1000).toISOString(), "the heartbeat extended the ttl");
  r.clock.now += 800;
  assert.equal(resultOf(await d.write("still the holder", first))["outcome"], "done");

  r.clock.now += 1200;
  const second = await d.acquire("driver-b");
  assert.equal(second, first + 1, "the expired lease was freed for the next driver");
  assert.equal((await d.write("late write", first)).error?.code, "LEASE_STALE_TOKEN");
  assert.equal(docText(r), "still the holder");
  assert.equal(resultOf(await d.write("new holder", second))["outcome"], "done");
});

void test("E5: a wedged session is fenced and reaped by the daemon; the receipt is in the audit chain and in status, and the old driver stays out of the next session", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());
  const token = await d.acquire("driver-a");
  assert.equal(resultOf(await d.write("before the wedge", token))["outcome"], "done");

  // The runner stops answering and the driver stops heartbeating: the clock passes the 2 s wedge bound.
  const container = r.exec.resources()[0]?.containerId;
  assert.ok(container !== undefined, "the session has a container");
  r.exec.setHealth(container, "unhealthy");
  r.clock.now += 5000;
  await pollUntil(() => daemon.session(r.sessionId) === undefined, "the wedged session is reaped by the detector", { timeoutMs: 10_000 });
  assert.equal(r.exec.callCount("destroy"), 1, "the reap went through the controller's destroy, once");

  const status = resultOf(await d.status());
  assert.equal(recordOf(status["snapshot"])["state"], "unbound");
  const lease = recordOf(status["lease"]);
  assert.equal(lease["state"], "free");
  const receipt = lease["lastReap"] as ReapReceipt;
  assert.equal(receipt.holder, "driver-a");
  assert.equal(receipt.previousToken, token);
  assert.equal(receipt.fencedToken, token + 1);
  assert.equal(receipt.stateAfter, "unbound");

  const reapLine = auditLines(r).find((line) => line["tool"] === "session.reap");
  assert.ok(reapLine !== undefined, "the receipt landed in the audit chain");
  assert.equal(reapLine["sha256"], receipt.digest);
  const lines = auditLines(r).map((line) => line["tool"]);
  assert.ok(lines.indexOf("session.destroy") < lines.indexOf("session.reap"), "the destroy line precedes the receipt");
  assert.equal(verifyReapReceipt(receipt, { sessionId: r.sessionId, auditDigest: reapLine["sha256"] }).accepted, true);
  assert.equal(verifyReapReceipt({ ...receipt, holder: "someone-else" }, { auditDigest: reapLine["sha256"] }).accepted, false);

  // The reap did not stop the daemon: the workspace comes up again as a new session.
  assert.equal(recordOf(resultOf(await d.up())["snapshot"])["state"], "active");
  assert.equal((await d.write("stale driver", token)).error?.code, "LEASE_STALE_TOKEN", "the old driver's token is stale in the new session");
  assert.equal(docText(r), "before the wedge", "and its write landed nothing");
  assert.equal(resultOf(await d.write("a tokenless caller is unaffected", undefined))["outcome"], "done", "a new session starts unfenced");
});

void test("E5: an overdue heartbeat on a runner that still answers is not reaped", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());
  await d.acquire("driver-a");
  r.clock.now += 5000;
  // Give the detector several ticks (250 ms each) to act: it probes the healthy runner and leaves the session alone.
  await pollUntil(() => r.exec.callCount("probe") > 0, "the detector probed the runner", { timeoutMs: 10_000 });
  await boundedWait(new Promise<void>((resolve) => setTimeout(resolve, 600)), "a settle window", 5_000);
  assert.ok(daemon.session(r.sessionId) !== undefined, "the session is still admitted");
  assert.equal(r.exec.callCount("destroy"), 0);
  assert.equal(resultOf(await d.write("alive", undefined))["outcome"], "done", "the lapsed lease no longer holds anyone back");
});

void test("E5: the fencing counter survives a daemon restart: the next driver gets a higher token", async (t) => {
  const r = rig();
  const first = await r.start(t);
  const d1 = new Driver(r, first);
  resultOf(await d1.up());
  const token = await d1.acquire("driver-a");
  // A down, not a bare stop: a stopped daemon keeps its session's workspace binding, and this process is still alive to hold
  // it against the second daemon's up (a real restart is a new process, whose predecessor's binding is stale). The down
  // ends the session and clears its lease; the fencing counter is what must outlive it.
  resultOf(await d1.down());
  await boundedWait(first.done, "the first daemon stops");

  const second = await r.start(t);
  const d2 = new Driver(r, second);
  resultOf(await d2.up());
  const next = await d2.acquire("driver-b");
  assert.ok(next > token, `the restarted daemon issued ${String(next)} after ${String(token)}`);
});

void test("E5: the lease method is refused for a session that is not running, status needs none, and a malformed request is SCHEMA_INVALID", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  assert.equal((await d.lease("acquire", { holder: "driver-a" })).error?.code, "REALM_NOT_ACTIVE");
  assert.equal(recordOf(recordOf(resultOf(await d.lease("status"))["lease"]))["state"], "free");
  resultOf(await d.up());
  for (const bad of [{ op: "acquire" }, { op: "acquire", holder: "bad holder" }, { op: "renew", holder: "driver-a" }, { op: "release", holder: "driver-a", token: 0 }]) {
    const reply = await sendRequest(daemon.socketPath, { id: "bad", method: "lease", params: { selection: selectionOf(r.ws), ...bad } }, { timeoutMs: 10_000 });
    assert.equal(reply.error?.code, "SCHEMA_INVALID", JSON.stringify(bad));
  }
  const unknownOp = await sendRequest(daemon.socketPath, { id: "op", method: "lease", params: { selection: selectionOf(r.ws), op: "teleport" } }, { timeoutMs: 10_000 });
  assert.equal(unknownOp.error?.code, "SCHEMA_INVALID");
  const extraKey = await sendRequest(daemon.socketPath, { id: "key", method: "lease", params: { selection: selectionOf(r.ws), op: "status", holder: "x" } }, { timeoutMs: 10_000 });
  assert.equal(extraKey.error?.code, "SCHEMA_INVALID");
});

void test("E5: a tool frame carries a fence only as a positive integer", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());
  for (const fence of [0, -1, 1.5, "1", null]) {
    const reply = await sendRequest(
      daemon.socketPath,
      { id: "fence", method: "tool", params: { selection: selectionOf(r.ws), tool: { status: {} }, fence } },
      { timeoutMs: 10_000 },
    );
    assert.equal(reply.error?.code, "SCHEMA_INVALID", JSON.stringify(fence));
  }
});

void test("E5: two drivers acquiring at once over the socket leave exactly one holder; the other is refused LEASE_HELD", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());
  const [first, second] = await Promise.all([d.lease("acquire", { holder: "driver-a" }), d.lease("acquire", { holder: "driver-b" })]);
  const replies = [first, second];
  assert.equal(replies.filter((reply) => reply.error === undefined).length, 1, "exactly one acquire wins");
  assert.deepEqual(
    replies.flatMap((reply) => (reply.error === undefined ? [] : [reply.error.code])),
    ["LEASE_HELD"],
  );
  const status = recordOf(recordOf(resultOf(await d.status())["lease"]));
  assert.equal(status["state"], "held");
});

void test("FF-L-3: a rollback replay on a leased session runs only under the holder's token; the fence travels in the frame", async (t) => {
  const r = rig();
  const daemon = await r.start(t);
  const d = new Driver(r, daemon);
  resultOf(await d.up());
  const token = await d.acquire("driver-a");

  assert.equal((await d.rollbackExecute()).error?.code, "LEASE_HELD", "a tokenless replay cannot run under a live lease");
  assert.equal((await d.rollbackExecute(token + 5)).error?.code, "LEASE_STALE_TOKEN", "a stale driver's replay is refused");
  const admitted = (await d.rollbackExecute(token)).error?.code;
  assert.ok(admitted !== undefined && !["LEASE_HELD", "LEASE_STALE_TOKEN", "SESSION_FENCED"].includes(admitted), `the holder passed the fence and met the replay's own checks (${String(admitted)})`);
  const rejected = auditLines(r).filter((line) => line["tool"] === "lease.reject");
  assert.deepEqual(rejected.map((line) => line["outcome"]), ["LEASE_HELD", "LEASE_STALE_TOKEN"]);
  assert.deepEqual(rejected.map((line) => line["path"]), ["tool:rollback", "tool:rollback"]);
});

// The replay runs newest first, so the last write of each case is the step that lands before the takeover and the first
// write is the step the superseded holder must no longer reach: a delete (held by the mutation gate) or a restore (held by
// the replay's own write call).
for (const next of ["delete", "restore"] as const) {
  void test(`FF-L-8: a lease taken over mid-replay stops rollback-execute before the next ${next} step`, async (t) => {
    const r = rig();
    const path = next === "delete" ? "new.txt" : "other.txt";
    if (next === "restore") {
      writeFileSync(join(r.ws, path), "other original");
    }
    const daemon = await r.start(t);
    const d = new Driver(r, daemon);
    resultOf(await d.up());
    const token = await d.acquire("driver-a");
    assert.equal(resultOf(await d.tool({ write: { path, content: "from driver a" } }, token))["outcome"], "done");
    assert.equal(resultOf(await d.write("from driver a", token))["outcome"], "done");
    const digest = resultOf(await d.rollbackPlan())["digest"];
    assert.ok(typeof digest === "string", "the plan carries a digest");

    const dispatcher = daemon.session(r.sessionId)?.handle.dispatcher;
    assert.ok(dispatcher !== undefined, "the session is admitted");
    const call = dispatcher.call.bind(dispatcher);
    const takeover: { token?: number } = {};
    t.mock.method(dispatcher, "call", async (...args: Parameters<typeof call>) => {
      const outcome = await call(...args);
      if (takeover.token === undefined) {
        r.clock.now += 1200;
        takeover.token = await d.acquire("driver-b");
      }
      return outcome;
    });

    const receipt = resultOf(await d.rollbackExecute(token, digest));
    assert.ok(takeover.token !== undefined && takeover.token > token, "driver-b took the lease over during the replay");
    assert.equal((receipt["done"] as unknown[]).length, 1, "only the step before the takeover ran");
    assert.equal(recordOf(receipt["blockedAt"])["reason"], ERROR_CATALOGUE.LEASE_STALE_TOKEN.reason);
    assert.equal(docText(r), "original", "the step admitted under the live lease landed");
    assert.equal(readFileSync(join(r.ws, path), "utf8"), "from driver a", "the superseded holder wrote nothing further");
    assert.equal(auditLines(r).find((line) => line["tool"] === "lease.reject")?.["outcome"], "LEASE_STALE_TOKEN");
  });
}
