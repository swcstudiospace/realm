// realm break-glass (Realm 20, E20): the words it accepts, the control frames it sends (approve is its own method and never
// carries a token), and how a refusal or an absent daemon is reported.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBreakGlassCommand } from "../../src/cli/break-glass.js";
import type { ControlReply, ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";

const ID = "bg-0123456789ab";

interface Sent {
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

interface Scratch {
  readonly dir: string;
  readonly deps: Parameters<typeof runBreakGlassCommand>[1];
  readonly sent: Sent[];
}

function scratch(t: TestContext, reply: (request: ControlRequest) => Promise<ControlReply> = (request) => Promise.resolve({ id: request.id, result: { id: ID } })): Scratch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-cli-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const sent: Sent[] = [];
  return {
    dir,
    sent,
    deps: {
      socketPath: join(dir, "control.sock"),
      send: (_socketPath, request, timeoutMs) => {
        sent.push({ request, timeoutMs });
        return reply(request);
      },
      timeoutMs: undefined,
      cwd: dir,
      stdinIsTty: () => true,
    },
  };
}

void test("E20: request sends the grant, the reason and the lifetime as a break-glass request and prints the answer", async (t) => {
  const s = scratch(t);
  const result = await runBreakGlassCommand(["request", "--grant", "registry.npmjs.org:443", "--reason", "fetch the lockfile", "--ttl", "300"], s.deps);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { id: ID });
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0]?.request.method, "break-glass");
  assert.deepEqual(s.sent[0].request.params, {
    selection: selectionOf(s.dir),
    op: "request",
    grant: "registry.npmjs.org:443",
    reason: "fetch the lockfile",
    ttlSeconds: 300,
  });
  assert.equal(s.sent[0].timeoutMs, 5_000);
});

void test("E20: the flags of a request may come in any order, and --workspace names the session", async (t) => {
  const s = scratch(t);
  const other = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-cli-other-")));
  t.after(() => {
    rmSync(other, { recursive: true, force: true });
  });
  await runBreakGlassCommand(["request", "--ttl", "60", "--workspace", other, "--reason", "r", "--grant", other], s.deps);
  assert.deepEqual(s.sent[0]?.request.params, { selection: selectionOf(other), op: "request", grant: other, reason: "r", ttlSeconds: 60 });
});

void test("E20: approve is its own control method, sends the request id and an optional lifetime, and never a token or an op", async (t) => {
  const s = scratch(t);
  await runBreakGlassCommand(["approve", ID], s.deps);
  await runBreakGlassCommand(["approve", ID, "--ttl", "120"], s.deps);
  assert.deepEqual(s.sent.map((entry) => entry.request.method), ["break-glass-approve", "break-glass-approve"]);
  assert.deepEqual(s.sent[0]?.request.params, { selection: selectionOf(s.dir), requestId: ID });
  assert.deepEqual(s.sent[1]?.request.params, { selection: selectionOf(s.dir), requestId: ID, ttlSeconds: 120 });
  for (const entry of s.sent) {
    assert.equal(Object.hasOwn(entry.request.params as object, "token"), false);
    assert.equal(Object.hasOwn(entry.request.params as object, "op"), false);
  }
});

void test("E20: list, status and revoke send their operation under the break-glass method", async (t) => {
  const s = scratch(t);
  await runBreakGlassCommand(["list"], s.deps);
  await runBreakGlassCommand(["status", "--workspace", s.dir], s.deps);
  await runBreakGlassCommand(["revoke", ID], s.deps);
  assert.deepEqual(s.sent.map((entry) => entry.request.method), ["break-glass", "break-glass", "break-glass"]);
  assert.deepEqual(s.sent.map((entry) => (entry.request.params as { op: string }).op), ["list", "status", "revoke"]);
  assert.equal((s.sent[2]?.request.params as { requestId: string }).requestId, ID);
});

void test("E20: words it does not understand are a usage error that contacts no daemon", async (t) => {
  const s = scratch(t);
  const cases: readonly (readonly string[])[] = [
    [],
    ["grant"],
    ["request"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason", "r"],
    ["request", "--grant", "registry.npmjs.org:443", "--ttl", "60"],
    ["request", "--reason", "r", "--ttl", "60"],
    ["request", "--grant", "a:1", "--grant", "b:2", "--reason", "r", "--ttl", "60"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason", "r", "--ttl", "0"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason", "r", "--ttl", "soon"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason", "r", "--ttl", "9999999999"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason", "r", "--ttl", "60", "--token", "t"],
    ["request", "--grant", "registry.npmjs.org:443", "--reason"],
    ["approve"],
    ["approve", "nope"],
    ["approve", ID, "--ttl"],
    ["approve", ID, "--ttl", "x"],
    ["approve", ID, "--grant", "a:1"],
    ["approve", ID, "--token", "t"],
    ["revoke"],
    ["revoke", ID, "--ttl", "60"],
    ["list", "extra"],
    ["status", "--json", "x"],
  ];
  for (const words of cases) {
    const result = await runBreakGlassCommand(words, s.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm break-glass /);
  }
  assert.deepEqual(s.sent, []);
});

void test("E20: a daemon refusal prints its catalogue code and exits 1, and an absent daemon is REALM_NOT_ACTIVE", async (t) => {
  const refused = scratch(t, (request) => Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } }));
  assert.deepEqual(await runBreakGlassCommand(["approve", ID], refused.deps), { exitCode: 1, stdout: "POLICY_DENIED\n", stderr: "realm break-glass: POLICY_DENIED\n" });
  const absent = scratch(t, () => Promise.reject(new DaemonAbsentError()));
  assert.deepEqual(await runBreakGlassCommand(["list"], absent.deps), { exitCode: 1, stdout: "REALM_NOT_ACTIVE\n", stderr: "realm break-glass: REALM_NOT_ACTIVE\n" });
  const missing = scratch(t);
  assert.deepEqual(await runBreakGlassCommand(["list", "--workspace", join(missing.dir, "nowhere")], missing.deps), {
    exitCode: 1,
    stdout: "POLICY_DENIED\n",
    stderr: "realm break-glass: POLICY_DENIED\n",
  });
});

void test("E20: approve is refused with POLICY_DENIED and a clear hint, and sends nothing, unless stdin is a terminal", async (t) => {
  const s = scratch(t);
  const piped = { ...s.deps, stdinIsTty: () => false };
  const result = await runBreakGlassCommand(["approve", ID], piped);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.match(result.stderr, /^realm break-glass: POLICY_DENIED \(approve needs an interactive terminal: stdin is not a TTY/);
  assert.equal(s.sent.length, 0);
  const interactive = await runBreakGlassCommand(["approve", ID], s.deps);
  assert.equal(interactive.exitCode, 0);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]?.request.method, "break-glass-approve");
});

void test("E20: the terminal rule binds approve alone: request, list, status and revoke run without a terminal", async (t) => {
  const s = scratch(t);
  const piped = { ...s.deps, stdinIsTty: () => false };
  for (const words of [["request", "--grant", "registry.npmjs.org:443", "--reason", "r", "--ttl", "60"], ["list"], ["status"], ["revoke", ID]]) {
    assert.equal((await runBreakGlassCommand(words, piped)).exitCode, 0, words.join(" "));
  }
  assert.equal(s.sent.length, 4);
});

void test("E20: an approve that names a token is a usage error even at a terminal, and sends nothing", async (t) => {
  const s = scratch(t);
  const result = await runBreakGlassCommand(["approve", ID, "--token", "rcap1.payload.mac"], s.deps);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(s.sent, []);
});
