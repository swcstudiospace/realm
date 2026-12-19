// Loop crews through the real daemon (Realm 20, E13): the `crew` control method over a live Unix socket, a handoff that moves a
// workspace between two stopped member sandboxes, and the lease of a member surviving its own stop and start so the holder's token is
// still the proof at the handoff. The daemon runs with the fake execution service and no container runtime; the daemon's clock is a
// variable, so no case waits for a lease to expire. Nothing here is a live container: that proof is the owner's.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyHandoffReceipt, type HandoffReceipt } from "../../src/core/crew-contract.js";
import { sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { startDaemon, type StartedDaemon, type StartDaemonOptions } from "../../src/daemon/daemon.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import type { SessionContainers } from "../../src/runtime/session-execution.js";
import { FakeExecutionService } from "../support/fake-execution.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const START = Date.parse("2026-12-01T00:00:00.000Z");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const EMPTY_LIBPOD: SessionContainers = {
  info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
  listContainersByLabel: () => Promise.resolve([]),
  inspectContainer: () => Promise.resolve(null),
  stopContainer: () => Promise.resolve(),
  removeContainer: () => Promise.resolve(),
};

interface Rig {
  readonly plan: string;
  readonly build: string;
  // A third session that is not a member: it keeps the daemon alive while a member is down.
  readonly keeper: string;
  readonly stateDir: string;
  readonly clock: { now: number };
  start(t: TestContext): Promise<StartedDaemon>;
}

function rig(crews: Record<string, unknown> = { enabled: true, maxMembers: 3 }): Rig {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-daemon-")));
  const policyDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-daemon-policy-")));
  scratch.push(base, policyDir);
  const work = join(base, "work");
  const dirs = ["plan", "build", "keeper"].map((name) => join(work, name));
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
  }
  const [plan = "", build = "", keeper = ""] = dirs;
  writeFileSync(join(plan, "doc.txt"), "original plan");
  writeFileSync(join(build, "doc.txt"), "stale build");
  const stateDir = join(base, "state");
  const policyPath = join(policyDir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      workspaceRoots: [work],
      capabilityTokens: { mode: "off" },
      leases: { mode: "enforce", ttlMs: 1000, heartbeatMs: 250, wedgeAfterMs: 2000 },
      crews,
    }),
  );
  const clock = { now: START };
  const options: StartDaemonOptions = {
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: work },
    policyPath,
    exec: new FakeExecutionService(),
    libpod: EMPTY_LIBPOD,
    clock: () => new Date(clock.now),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
  };
  return {
    plan,
    build,
    keeper,
    stateDir,
    clock,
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
  constructor(private readonly daemon: StartedDaemon) {}

  send(method: string, params: Record<string, unknown>): Promise<ControlReply> {
    return sendRequest(this.daemon.socketPath, { id: method, method, params }, { timeoutMs: 20_000 });
  }

  up(workspace: string): Promise<ControlReply> {
    return this.send("up", { workspaceRoot: workspace });
  }

  down(workspace: string): Promise<ControlReply> {
    return this.send("down", { selection: selectionOf(workspace) });
  }

  write(workspace: string, content: string, fence?: number): Promise<ControlReply> {
    return this.send("tool", { selection: selectionOf(workspace), tool: { write: { path: "doc.txt", content } }, ...(fence === undefined ? {} : { fence }) });
  }

  lease(workspace: string): Promise<ControlReply> {
    return this.send("lease", { selection: selectionOf(workspace), op: "status" });
  }

  crew(params: Record<string, unknown>): Promise<ControlReply> {
    return this.send("crew", params);
  }

  async leaseState(workspace: string): Promise<unknown> {
    return recordOf(resultOf(await this.lease(workspace))["lease"])["state"];
  }
}

void test("E13: a crew hands a workspace from one stopped member to the next through the daemon, under the holder's token, and fences the old holder", async (t) => {
  const r = rig();
  const d = new Driver(await r.start(t));
  resultOf(await d.up(r.keeper));

  const created = resultOf(await d.crew({ op: "create", members: [{ role: "plan", workspaceRoot: r.plan }, { role: "build", workspaceRoot: r.build }] }));
  const crew = recordOf(created["crew"]);
  const crewId = crew["crewId"] as string;
  const planToken = recordOf(created["grant"])["token"] as number;
  assert.equal(recordOf(crew["holder"])["role"], "plan");

  // The holder works under its token.
  resultOf(await d.up(r.plan));
  assert.equal(resultOf(await d.write(r.plan, "the plan, final", planToken))["outcome"], "done");
  assert.equal((await d.write(r.plan, "tokenless")).error?.code, "LEASE_HELD", "the crew's lease fences the holder's session");

  // A running sandbox cannot be snapshotted: the handoff waits for the member to stop.
  assert.equal((await d.crew({ op: "handoff", crewId, token: planToken })).error?.code, "LOCK_CONFLICT");
  resultOf(await d.down(r.plan));
  assert.equal(await d.leaseState(r.plan), "held", "the member's lease outlives its sandbox's stop, so the token is still the proof");

  const handed = resultOf(await d.crew({ op: "handoff", crewId, token: planToken }));
  const receipt = handed["receipt"] as HandoffReceipt;
  const grant = recordOf(handed["grant"]);
  assert.equal(verifyHandoffReceipt(receipt, { crewId }).accepted, true);
  assert.equal(receipt.fromToken, planToken);
  assert.ok((grant["token"] as number) > planToken);
  assert.equal(readFileSync(join(r.build, "doc.txt"), "utf8"), "the plan, final", "the next member holds exactly what the holder wrote");
  assert.equal(readFileSync(join(r.plan, "doc.txt"), "utf8"), "the plan, final");

  // The old holder stays out, even after its sandbox starts again; the new holder works under its token.
  assert.equal(await d.leaseState(r.plan), "fenced");
  resultOf(await d.up(r.plan));
  assert.equal((await d.write(r.plan, "late write", planToken)).error?.code, "LEASE_STALE_TOKEN");
  assert.equal((await d.write(r.plan, "tokenless late write")).error?.code, "SESSION_FENCED");
  assert.equal(readFileSync(join(r.plan, "doc.txt"), "utf8"), "the plan, final");
  resultOf(await d.up(r.build));
  assert.equal(resultOf(await d.write(r.build, "built on the plan", grant["token"] as number))["outcome"], "done");

  const status = resultOf(await d.crew({ op: "status", crewId }));
  assert.equal(recordOf(recordOf(status["crew"])["holder"])["role"], "build");
  assert.equal(JSON.stringify(status).includes('"token"'), false, "status never carries a fencing token");

  // A dissolve ends the crew's leases and keeps its record.
  const dissolved = resultOf(await d.crew({ op: "dissolve", crewId }));
  assert.equal((dissolved["released"] as string[]).length, 2);
  assert.equal(await d.leaseState(r.build), "free");
  assert.equal(recordOf(recordOf(resultOf(await d.crew({ op: "status", crewId }))["crew"]))["status"], "dissolved");
});

void test("E13: with the crews policy absent the daemon refuses every crew create, and a malformed frame is a schema refusal", async (t) => {
  const r = rig({ enabled: false });
  const d = new Driver(await r.start(t));
  resultOf(await d.up(r.keeper));
  const refused = await d.crew({ op: "create", members: [{ role: "plan", workspaceRoot: r.plan }, { role: "build", workspaceRoot: r.build }] });
  assert.equal(refused.error?.code, "CREW_REFUSED");
  assert.equal(refused.error?.causeCode, "POLICY_DENIED");
  assert.equal((await d.crew({ op: "teleport" })).error?.code, "SCHEMA_INVALID");
  assert.equal((await d.crew({ op: "handoff", crewId: "crew-0123456789ab" })).error?.code, "SCHEMA_INVALID");
  assert.equal((await d.send("crew", { nope: true })).error?.code, "SCHEMA_INVALID");
});
