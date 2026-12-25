// realm broker list: the declared brokered capabilities and decision counts, fetched from the daemon's `broker` control
// method. A recording send stands in for the daemon; no socket is opened.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROKER_USAGE, runBrokerCommand } from "../../src/cli/broker.js";
import { runCli } from "../../src/cli/main.js";
import { CONTROL_TIMEOUT_MS, type ControlReply } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";

function workspace(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-broker-cli-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function sendFor(reply: ControlReply | Error) {
  const seen: { readonly socketPath: string; readonly request: unknown; readonly timeoutMs: number }[] = [];
  return {
    seen,
    send: (socketPath: string, request: unknown, timeoutMs: number): Promise<ControlReply> => {
      seen.push({ socketPath, request, timeoutMs });
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
  };
}

const STATUS = {
  capabilities: [
    {
      id: "npm",
      kind: "file-token",
      source: "file-token",
      hosts: ["registry.npmjs.org"],
      paths: ["/@acme/"],
      ttlSeconds: 90,
      rate: { requests: 5, windowSeconds: 30 },
      granted: 2,
      refused: 1,
      lastOutcome: "POLICY_DENIED",
    },
  ],
  unattributedRefused: 0,
};

void test("broker without a valid form prints usage with exit 2 and sends nothing", async (t) => {
  const ws = workspace(t);
  const { send, seen } = sendFor({ id: 1, result: STATUS });
  for (const words of [[], ["list"], ["--workspace", ws], ["list", "--workspace"], ["list", "--workspace", "relative/path"], ["list", "--workspace", "/"], ["list", "--workspace", "/a/../b"], ["list", "--workspace", ws, "extra"], ["show", "--workspace", ws]]) {
    const result = await runBrokerCommand(words, { socketPath: "/tmp/s.sock", send, timeoutMs: undefined });
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `${BROKER_USAGE}\n`);
  }
  assert.deepEqual(seen, []);
});

void test("broker list asks the daemon for the workspace's selection under the broker bound and prints the status as JSON", async (t) => {
  const ws = workspace(t);
  const { send, seen } = sendFor({ id: 1, result: STATUS });
  const result = await runBrokerCommand(["list", "--workspace", ws], { socketPath: "/tmp/s.sock", send, timeoutMs: undefined });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), STATUS);
  assert.deepEqual(seen, [
    { socketPath: "/tmp/s.sock", request: { id: 1, method: "broker", params: { selection: selectionOf(ws) } }, timeoutMs: CONTROL_TIMEOUT_MS.broker },
  ]);
});

void test("broker list honours an explicit timeout, and refusals name the catalogue code on stdout and exit 1", async (t) => {
  const ws = workspace(t);
  const timed = sendFor({ id: 1, result: STATUS });
  await runBrokerCommand(["list", "--workspace", ws], { socketPath: "/tmp/s.sock", send: timed.send, timeoutMs: 1234 });
  assert.equal(timed.seen[0]?.timeoutMs, 1234);
  const refused = sendFor({ id: 1, error: { code: "REALM_NOT_ACTIVE" } });
  const result = await runBrokerCommand(["list", "--workspace", ws], { socketPath: "/tmp/s.sock", send: refused.send, timeoutMs: undefined });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "REALM_NOT_ACTIVE\n");
  assert.match(result.stderr, /^realm broker: /);
});

void test("broker list with no daemon listening reports REALM_NOT_ACTIVE, and a workspace that cannot be resolved is refused", async (t) => {
  const ws = workspace(t);
  const absent = sendFor(new DaemonAbsentError());
  const result = await runBrokerCommand(["list", "--workspace", ws], { socketPath: "/tmp/s.sock", send: absent.send, timeoutMs: undefined });
  assert.deepEqual([result.exitCode, result.stdout], [1, "REALM_NOT_ACTIVE\n"]);
  const { send, seen } = sendFor({ id: 1, result: STATUS });
  const missing = await runBrokerCommand(["list", "--workspace", join(ws, "does-not-exist")], { socketPath: "/tmp/s.sock", send, timeoutMs: undefined });
  assert.deepEqual([missing.exitCode, missing.stdout], [1, "POLICY_DENIED\n"]);
  assert.deepEqual(seen, []);
});

void test("the realm CLI names broker in its usage text and routes `broker list` to the daemon's broker method", async (t) => {
  const ws = workspace(t);
  const env = { PATH: "/usr/bin", HOME: "/root", XDG_CONFIG_HOME: "/tmp/realm-broker-cli-config" };
  const readConfig = (): unknown => ({
    image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
    stateDir: "/tmp/realm-broker-cli-state",
    workspaceRoot: "/srv/realm-ws",
  });
  const usage = await runCli([], { env, readConfig });
  assert.equal(usage.exitCode, 2);
  assert.ok(usage.stderr.includes("realm broker list --workspace <absolute path>"), usage.stderr);
  const bad = await runCli(["broker"], { env, readConfig });
  assert.equal(bad.exitCode, 2);
  assert.equal(bad.stderr, `${BROKER_USAGE}\n`);
  const { send, seen } = sendFor({ id: 1, result: STATUS });
  const routed = await runCli(["broker", "list", "--workspace", ws], { env, readConfig, send });
  assert.equal(routed.exitCode, 0);
  assert.deepEqual(JSON.parse(routed.stdout), STATUS);
  assert.deepEqual(
    seen.map((call) => (call.request as { readonly method: string }).method),
    ["broker"],
  );
});
