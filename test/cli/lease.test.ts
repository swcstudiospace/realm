import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import { runLeaseCommand } from "../../src/cli/lease.js";
import { makeRealmError } from "../../src/core/errors.js";
import { issueReapReceipt, reapReceiptDigest, type ReapReceipt } from "../../src/core/lease-contract.js";
import type { ControlReply, ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";

type LeaseDeps = Parameters<typeof runLeaseCommand>[1];

function workspace(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-cli-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

interface Sent {
  readonly socketPath: string;
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

function deps(reply: ControlReply | Error, extra: Partial<LeaseDeps> = {}): { readonly deps: LeaseDeps; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    deps: {
      socketPath: "/run/realm.sock",
      stateDir: "/run/realm-state-absent",
      timeoutMs: undefined,
      send: (socketPath, request, timeoutMs) => {
        sent.push({ socketPath, request, timeoutMs });
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
      ...extra,
    },
  };
}

function receipt(): ReapReceipt {
  return issueReapReceipt({
    sessionId: "p0123456789ab",
    holder: "driver-a",
    previousToken: 1,
    fencedToken: 2,
    lastHeartbeatAt: "2026-12-01T00:00:00.000Z",
    overdueMs: 70_000,
    stateBefore: "error",
    reapedAt: "2026-12-01T00:01:10.000Z",
  });
}

function reasonOf(stdout: string): string {
  return (JSON.parse(stdout) as { reason: string }).reason;
}

function fileOf(content: unknown): Partial<LeaseDeps> {
  return { readReceiptFile: () => JSON.stringify(content) };
}

void test("E5: lease sends the lease control request for the workspace's session and prints the daemon's reply as one JSON line", async (t) => {
  const ws = workspace(t);
  const selection = selectionOf(ws);
  const cases: readonly (readonly [readonly string[], Record<string, unknown>])[] = [
    [["status", "--workspace", ws], { op: "status" }],
    [["acquire", "--holder", "driver-a", "--workspace", ws], { op: "acquire", holder: "driver-a" }],
    [["renew", "--workspace", ws, "--token", "7", "--holder", "driver-a"], { op: "renew", holder: "driver-a", token: 7 }],
    [["release", "--holder", "driver-a", "--token", "7", "--workspace", ws], { op: "release", holder: "driver-a", token: 7 }],
    [["recover", "--workspace", ws], { op: "recover" }],
  ];
  for (const [words, params] of cases) {
    const d = deps({ id: 1, result: { op: params["op"], ok: true } });
    const result = await runLeaseCommand(words, d.deps);
    assert.equal(result.exitCode, 0, words.join(" "));
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { op: params["op"], ok: true });
    assert.equal(result.stdout.endsWith("\n"), true);
    assert.equal(d.sent.length, 1);
    assert.deepEqual(d.sent[0]?.request, { id: 1, method: "lease", params: { selection, ...params } });
    assert.equal(d.sent[0].timeoutMs, 5_000, "the lease bound of the control channel");
  }
});

void test("E5: lease refuses a malformed command line with usage and exit 2, sending nothing", async (t) => {
  const ws = workspace(t);
  const d = deps({ id: 1, result: {} });
  for (const words of [
    [],
    ["teleport"],
    ["status"],
    ["status", "--workspace", "relative/path"],
    ["status", "--workspace", ws, "--workspace", ws],
    ["status", "--workspace", ws, "--holder", "driver-a"],
    ["recover", "--workspace", ws, "--holder", "driver-a"],
    ["recover"],
    ["acquire", "--workspace", ws],
    ["acquire", "--holder", "bad holder!", "--workspace", ws],
    ["renew", "--holder", "driver-a", "--workspace", ws],
    ["renew", "--holder", "driver-a", "--token", "0", "--workspace", ws],
    ["renew", "--holder", "driver-a", "--token", "-3", "--workspace", ws],
    ["release", "--holder", "driver-a", "--token", "x", "--workspace", ws],
    ["verify"],
    ["verify", "--audit-digest", "a".repeat(64)],
    ["verify", "receipt.json", "--audit-digest", "short"],
    ["verify", "receipt.json", "--bogus", "1"],
    ["verify", "receipt.json", "--offline", "--offline"],
  ]) {
    const result = await runLeaseCommand(words, d.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm lease status --workspace <absolute path> \| /);
    assert.equal(result.stderr.endsWith("\n"), true);
  }
  assert.equal(d.sent.length, 0);
});

void test("E5: a daemon refusal exits 1 with its catalogue code on stdout; a missing daemon is REALM_NOT_ACTIVE", async (t) => {
  const ws = workspace(t);
  const held = await runLeaseCommand(["acquire", "--holder", "driver-b", "--workspace", ws], deps({ id: 1, error: { code: "LEASE_HELD" } }).deps);
  assert.equal(held.exitCode, 1);
  assert.equal(held.stdout, "LEASE_HELD\n");
  assert.match(held.stderr, /^realm lease: /);
  const refused = await runLeaseCommand(["release", "--holder", "driver-b", "--token", "2", "--workspace", ws], deps({ id: 1, error: { code: "LEASE_STALE_TOKEN" } }).deps);
  assert.equal(refused.stdout, "LEASE_STALE_TOKEN\n");
  const down = await runLeaseCommand(["status", "--workspace", ws], deps(new DaemonAbsentError()).deps);
  assert.equal(down.exitCode, 1);
  assert.equal(down.stdout, "REALM_NOT_ACTIVE\n");
  const missing = await runLeaseCommand(["status", "--workspace", join(ws, "absent")], deps({ id: 1, result: {} }).deps);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.stdout, "POLICY_DENIED\n", "a workspace that does not exist cannot name a session");
  const typed = await runLeaseCommand(["status", "--workspace", ws], deps(makeRealmError("TOOL_TIMEOUT")).deps);
  assert.equal(typed.stdout, "TOOL_TIMEOUT\n");
});

void test("E5: verify accepts a genuine receipt, and prints the recomputed digest to compare with the audit chain line", async () => {
  const genuine = receipt();
  const result = await runLeaseCommand(["verify", "receipt.json", "--offline"], deps({ id: 1, result: {} }, fileOf(genuine)).deps);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    accepted: true,
    contractId: "realm-session-lease",
    contractVersion: "1.0",
    reason: "accepted",
    anchor: "skipped",
    recomputedDigest: genuine.digest,
  });
  const matched = await runLeaseCommand(["verify", "receipt.json", "--audit-digest", genuine.digest], deps({ id: 1, result: {} }, fileOf(genuine)).deps);
  assert.equal(matched.exitCode, 0);
});

void test("E5: verify refuses a tampered receipt, a re-digested one against the chain digest, and a malformed file, each with exit 1", async () => {
  const genuine = receipt();
  const tampered: ReapReceipt = { ...genuine, holder: "someone-else" };
  const digestMismatch = await runLeaseCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, fileOf(tampered)).deps);
  assert.equal(digestMismatch.exitCode, 1);
  assert.equal(reasonOf(digestMismatch.stdout), "digest-mismatch");
  const redigested: ReapReceipt = { ...tampered, digest: reapReceiptDigest(tampered) };
  const auditMismatch = await runLeaseCommand(["verify", "receipt.json", "--audit-digest", genuine.digest], deps({ id: 1, result: {} }, fileOf(redigested)).deps);
  assert.equal(auditMismatch.exitCode, 1);
  assert.equal(reasonOf(auditMismatch.stdout), "audit-mismatch");
  const malformed = await runLeaseCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, { readReceiptFile: () => "not json" }).deps);
  assert.equal(malformed.exitCode, 1);
  assert.deepEqual(JSON.parse(malformed.stdout), { accepted: false, contractId: "realm-session-lease", contractVersion: "1.0", reason: "malformed", anchor: "skipped" });
});

void test("E5: verify reads the named file, and an unreadable file is a usage-class failure that sends nothing", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "reap.json");
  writeFileSync(path, JSON.stringify(receipt()));
  const d = deps({ id: 1, result: {} });
  const fromDisk = await runLeaseCommand(["verify", path, "--offline"], d.deps);
  assert.equal(fromDisk.exitCode, 0, fromDisk.stderr);
  const absent = await runLeaseCommand(["verify", join(dir, "absent.json")], d.deps);
  assert.equal(absent.exitCode, 2);
  assert.match(absent.stderr, /could not be read/);
  assert.equal(d.sent.length, 0, "verify is offline");
});

void test("FF-R-5: verify accepts a receipt only when the session's audit chain holds the daemon's result line for it", async (t) => {
  const stateDir = workspace(t);
  const genuine = receipt();
  const forged: ReapReceipt = { ...genuine, holder: "someone-else" };
  const redigested: ReapReceipt = { ...forged, digest: reapReceiptDigest(forged) };
  const verify = (content: ReapReceipt): ReturnType<typeof runLeaseCommand> =>
    runLeaseCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, { ...fileOf(content), stateDir }).deps);

  const noChain = await verify(genuine);
  assert.equal(noChain.exitCode, 1, "a receipt with no audit chain is not anchored");
  assert.equal(reasonOf(noChain.stdout), "unanchored:no-chain");

  appendAudit(stateDir, { sessionId: genuine.sessionId, tool: "session.reap.intent", outcome: "ok", phase: "result", sha256: genuine.digest });
  assert.equal((await verify(genuine)).exitCode, 1, "an intent line is not the anchor");
  appendAudit(stateDir, { sessionId: genuine.sessionId, tool: "session.reap", outcome: "TOOL_TIMEOUT", phase: "result", sha256: genuine.digest });
  assert.equal((await verify(genuine)).exitCode, 1, "a failed reap anchors nothing");

  appendAudit(stateDir, { sessionId: genuine.sessionId, tool: "session.reap", outcome: "ok", phase: "result", sha256: genuine.digest });
  const anchored = await verify(genuine);
  assert.equal(anchored.exitCode, 0, anchored.stdout);
  assert.equal((JSON.parse(anchored.stdout) as { anchor: string }).anchor, "anchored");

  const forgery = await verify(redigested);
  assert.equal(forgery.exitCode, 1, "a re-digested forged body is self-consistent but the chain never named its digest");
  assert.equal(reasonOf(forgery.stdout), "unanchored:not-anchored");
});
