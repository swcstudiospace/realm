// The `broker` control method end to end (Realm 20, E9): a real daemon in this process over the existing fakes and raw
// control requests over the socket. The handle of an admitted session carries the broker the composition root built; here a
// recording stand-in is wrapped on, so the test covers the control method's routing, its selection rules and its answer
// when the session has no broker, not the broker's decisions (test/daemon/broker-core.test.ts covers those).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { buildDaemonHandle, startDaemon } from "../../src/daemon/daemon.js";
import type { Broker } from "../../src/daemon/broker-core.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import { FakeExecutionService } from "../support/fake-execution.js";

type BrokerStatus = ReturnType<Broker["describe"]>;

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const CLOCK_ISO = "2026-12-19T09:30:00.000Z";
const CONTROL_BOUND_MS = 5000;

const STATUS: BrokerStatus = {
  capabilities: [
    {
      id: "npm",
      kind: "file-token",
      source: "file-token",
      hosts: ["registry.npmjs.org"],
      paths: ["/@acme/"],
      ttlSeconds: 90,
      rate: { requests: 5, windowSeconds: 30 },
      granted: 3,
      refused: 1,
      lastOutcome: "ok",
    },
  ],
  unattributedRefused: 2,
};

interface Rig {
  readonly workspace: string;
  send(method: string, params?: unknown): Promise<ControlReply>;
  up(): Promise<ControlReply>;
}

async function startRig(t: TestContext, withBroker: boolean): Promise<Rig> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-broker-ctl-")));
  const workspace = join(base, "ws");
  const stateDir = join(base, "state");
  mkdirSync(workspace, { recursive: true });
  const policyPath = join(base, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ mode: "advisory", workspaceRoots: [workspace] }));
  const daemon = await startDaemon({
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: workspace },
    policyPath,
    exec: new FakeExecutionService(),
    clock: () => new Date(CLOCK_ISO),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    // A libpod double whose realm listing is empty, so the startup reap removes nothing.
    libpod: {
      info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
      listContainersByLabel: () => Promise.resolve([]),
      inspectContainer: () => Promise.resolve(null),
      stopContainer: () => Promise.resolve(),
      removeContainer: () => Promise.resolve(),
    },
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
    buildHandle: (options) => {
      const handle = buildDaemonHandle(options);
      return withBroker ? { ...handle, broker: { describe: () => STATUS } } : handle;
    },
  });
  t.after(async () => {
    try {
      await daemon.stop();
      await daemon.done;
    } catch {
      // The test already stopped the daemon, or it never served.
    }
    rmSync(base, { recursive: true, force: true });
  });
  let requests = 0;
  const send = (method: string, params?: unknown): Promise<ControlReply> => {
    requests += 1;
    return sendRequest(
      daemon.socketPath,
      { id: `broker-ctl-${String(requests)}`, method, ...(params === undefined ? {} : { params }) },
      { timeoutMs: CONTROL_BOUND_MS },
    );
  };
  return {
    workspace,
    send,
    up: () => send("up", { workspaceRoot: workspace }),
  };
}

void test("broker for a workspace with no admitted session is refused REALM_NOT_ACTIVE", async (t) => {
  const rig = await startRig(t, true);
  const reply = await rig.send("broker", { selection: selectionOf(rig.workspace) });
  assert.equal(reply.error?.code, "REALM_NOT_ACTIVE");
  assert.equal(reply.result, undefined);
});

void test("broker answers an admitted session with its broker's declared capabilities and decision counts", async (t) => {
  const rig = await startRig(t, true);
  assert.equal((await rig.up()).error, undefined);
  const reply = await rig.send("broker", { selection: selectionOf(rig.workspace) });
  assert.equal(reply.error, undefined);
  assert.deepEqual(reply.result, STATUS);
});

void test("broker answers an admitted session that has no broker with an empty status, not an error", async (t) => {
  const rig = await startRig(t, false);
  assert.equal((await rig.up()).error, undefined);
  const reply = await rig.send("broker", { selection: selectionOf(rig.workspace) });
  assert.equal(reply.error, undefined);
  assert.deepEqual(reply.result, { capabilities: [], unattributedRefused: 0 });
});

void test("broker refuses a request with no selection or with any other member as SCHEMA_INVALID", async (t) => {
  const rig = await startRig(t, true);
  assert.equal((await rig.send("broker", {})).error?.code, "SCHEMA_INVALID");
  assert.equal((await rig.send("broker")).error?.code, "SCHEMA_INVALID");
  const extra = await rig.send("broker", { selection: selectionOf(rig.workspace), capability: "npm" });
  assert.equal(extra.error?.code, "SCHEMA_INVALID");
});
