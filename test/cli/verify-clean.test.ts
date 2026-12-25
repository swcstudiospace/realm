// realm verify-clean CLI tests (Realm 20, E14): argument parsing, the request it sends, the exit contract, and the check that a
// daemon reply is a valid receipt before it is relayed. No daemon, socket or sandbox: the send function is a fake.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import { runVerifyCleanCommand } from "../../src/cli/verify-clean.js";
import { CLEAN_ROOM_ISOLATION, issueCleanRoomReceipt, type CleanRoomReceipt } from "../../src/core/clean-room-receipt.js";
import { CONTROL_TIMEOUT_MS, type ControlReply, type ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";

type VerifyCleanDeps = Parameters<typeof runVerifyCleanCommand>[1];

function workspace(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-verify-clean-cli-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function receiptOf(outcome: "exited" | "timeout", exitCode: number | null, builder?: { readonly exitCode: number }): CleanRoomReceipt {
  return issueCleanRoomReceipt({
    workspaceSessionId: "pc12306457de6",
    roomId: "c0123456789ab",
    source: { kind: "ref", ref: "main", commit: "b".repeat(40), digest: "a".repeat(64) },
    isolation: CLEAN_ROOM_ISOLATION,
    ...(builder === undefined ? {} : { builder }),
    argv: ["npm", "test"],
    outcome,
    exitCode,
    stdout: "out",
    stderr: "",
    outputTruncated: false,
    durationMs: 10,
    startedAt: new Date("2026-12-19T10:00:00.000Z"),
    finishedAt: new Date("2026-12-19T10:00:01.000Z"),
  });
}

interface Sent {
  readonly socketPath: string;
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

function deps(reply: ControlReply | Error, extra: Partial<VerifyCleanDeps> = {}): { readonly deps: VerifyCleanDeps; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    deps: {
      socketPath: "/run/realm/control.sock",
      stateDir: "/run/realm/state-absent",
      timeoutMs: undefined,
      send: (socketPath, request, timeoutMs) => {
        sent.push({ socketPath, request, timeoutMs });
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
      ...extra,
    },
  };
}

void test("E14: a run sends the selection, the source and the argv after --, defaults the bound, and prints the receipt on a passing command", async (t) => {
  const ws = workspace(t);
  const receipt = receiptOf("exited", 0);
  const { deps: d, sent } = deps({ id: 1, result: receipt });
  const result = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "npm", "test", "--", "--grep", "x"], d);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(receipt)));
  assert.equal(sent.length, 1);
  const first = sent[0];
  assert.ok(first);
  assert.equal(first.request.method, "verify-clean");
  assert.equal(first.timeoutMs, CONTROL_TIMEOUT_MS["verify-clean"]);
  assert.deepEqual(first.request.params, {
    selection: { workspaceRoot: ws, sessionId: (first.request.params as { selection: { sessionId: string } }).selection.sessionId },
    source: { kind: "ref", ref: "main" },
    argv: ["npm", "test", "--", "--grep", "x"],
  });
});

void test("E14: a checkpoint source and an explicit bound are carried to the daemon", async (t) => {
  const ws = workspace(t);
  const { deps: d, sent } = deps({ id: 1, result: receiptOf("exited", 0) });
  await runVerifyCleanCommand(["--checkpoint", "cp-9", "--workspace", ws, "--timeout-ms", "5000", "--", "true"], d);
  const params = sent[0]?.request.params as { source: unknown; timeoutMs: unknown; argv: unknown };
  assert.deepEqual(params.source, { kind: "checkpoint", id: "cp-9" });
  assert.equal(params.timeoutMs, 5000);
  assert.deepEqual(params.argv, ["true"]);
});

void test("E14: a failing command and a timeout exit 1 with the receipt still printed", async (t) => {
  const ws = workspace(t);
  const failing = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "false"], deps({ id: 1, result: receiptOf("exited", 2) }).deps);
  assert.equal(failing.exitCode, 1);
  assert.equal((JSON.parse(failing.stdout) as { exitCode: number }).exitCode, 2);
  assert.match(failing.stderr, /exited 2/);
  const timedOut = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "sleep", "99"], deps({ id: 1, result: receiptOf("timeout", null) }).deps);
  assert.equal(timedOut.exitCode, 1);
  assert.match(timedOut.stderr, /timed out/);
  assert.equal((JSON.parse(timedOut.stdout) as { outcome: string }).outcome, "timeout");
});

void test("E14: a daemon refusal prints its catalogue code and exits 1, and an unreachable daemon is REALM_NOT_ACTIVE", async (t) => {
  const ws = workspace(t);
  const refused = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "x"], deps({ id: 1, error: { code: "POLICY_DENIED" } }).deps);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stdout, "POLICY_DENIED\n");
  const down = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "x"], deps(new DaemonAbsentError()).deps);
  assert.equal(down.exitCode, 1);
  assert.equal(down.stdout, "REALM_NOT_ACTIVE\n");
});

void test("E14: a reply that is not a valid receipt is never printed as one", async (t) => {
  const ws = workspace(t);
  const forged = { ...receiptOf("exited", 0), exitCode: 5 };
  for (const result of [forged, {}, "receipt", null]) {
    const out = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "x"], deps({ id: 1, result }).deps);
    assert.equal(out.exitCode, 1);
    assert.equal(out.stdout, "SCHEMA_INVALID\n");
  }
});

void test("E14: a malformed command line is a usage error with exit 2 and sends nothing", async (t) => {
  const ws = workspace(t);
  const cases: ReadonlyArray<readonly string[]> = [
    [],
    ["--workspace", ws, "--ref", "main"],
    ["--workspace", ws, "--", "x"],
    ["--ref", "main", "--", "x"],
    ["--workspace", ws, "--ref", "main", "--checkpoint", "cp", "--", "x"],
    ["--workspace", "relative", "--ref", "main", "--", "x"],
    ["--workspace", ws, "--ref", "--bad", "--", "x"],
    ["--workspace", ws, "--checkpoint", "../x", "--", "x"],
    ["--workspace", ws, "--ref", "main", "--timeout-ms", "soon", "--", "x"],
    ["--workspace", ws, "--ref", "main", "--workspace", ws, "--", "x"],
    ["--workspace", ws, "--ref", "main", "--frobnicate", "1", "--", "x"],
    ["--workspace", ws, "--ref"],
    ["--verify", "r.json", "--workspace", ws],
    ["--verify", "r.json", "--", "x"],
    ["--verify", "r.json", "--fence", "3"],
    ["--workspace", ws, "--ref", "main", "--offline", "--", "x"],
    ["--workspace", ws, "--ref", "main", "--fence", "0", "--", "x"],
  ];
  for (const words of cases) {
    const { deps: d, sent } = deps({ id: 1, result: receiptOf("exited", 0) });
    const result = await runVerifyCleanCommand(words, d);
    assert.equal(result.exitCode, 2, JSON.stringify(words));
    assert.match(result.stderr, /^Usage: realm verify-clean --workspace <absolute path> \(--checkpoint <id> \| --ref <git ref>\)/);
    assert.equal(sent.length, 0);
  }
});

void test("--verify of a file that cannot be read says so and exits 2, never that the realm is not active", async () => {
  const unreadable = (): string => {
    throw Object.assign(new Error("open ENOENT"), { code: "ENOENT" });
  };
  const result = await runVerifyCleanCommand(["--verify", "gone.json"], deps({ id: 1 }, { readReceiptFile: unreadable }).deps);
  assert.deepEqual(result, { exitCode: 2, stdout: "", stderr: "realm verify-clean: the receipt file could not be read: gone.json\n" });
});

void test("E14: --verify recomputes a receipt's digest: valid exits 0, a tampered or malformed one exits 1", async () => {
  const receipt = receiptOf("exited", 0);
  const read = (text: string): Partial<VerifyCleanDeps> => ({ readReceiptFile: () => text });
  const valid = await runVerifyCleanCommand(["--verify", "r.json", "--offline"], deps({ id: 1 }, read(JSON.stringify(receipt))).deps);
  assert.equal(valid.exitCode, 0);
  assert.equal((JSON.parse(valid.stdout) as { valid: boolean }).valid, true);
  const tampered = await runVerifyCleanCommand(["--verify", "r.json"], deps({ id: 1 }, read(JSON.stringify({ ...receipt, exitCode: 9 }))).deps);
  assert.equal(tampered.exitCode, 1);
  assert.equal((JSON.parse(tampered.stdout) as { reason: string }).reason, "digest-mismatch");
  const garbage = await runVerifyCleanCommand(["--verify", "r.json"], deps({ id: 1 }, read("not json")).deps);
  assert.equal(garbage.exitCode, 1);
  assert.equal(garbage.stdout, "SCHEMA_INVALID\n");
  const shaped = await runVerifyCleanCommand(["--verify", "r.json"], deps({ id: 1 }, read("{}")).deps);
  assert.equal((JSON.parse(shaped.stdout) as { reason: string }).reason, "malformed");
});

void test("FF-K-3: --host attaches as that host and presents its token; with tokens off no token is sent", async (t) => {
  const ws = workspace(t);
  const sent: ControlRequest[] = [];
  const replies = new Map<string, ControlReply>([
    ["capability-attach", { id: 1, result: { mode: "enforce", token: "rcap1.tok", expiresAt: 1 } }],
    ["verify-clean", { id: 1, result: receiptOf("exited", 0) }],
  ]);
  const d = (attach: ControlReply): VerifyCleanDeps => ({
    socketPath: "/run/realm/control.sock",
    stateDir: "/run/realm/state-absent",
    timeoutMs: undefined,
    send: (_socket, request) => {
      sent.push(request);
      return Promise.resolve(request.method === "capability-attach" ? attach : (replies.get(request.method) as ControlReply));
    },
  });
  const enforced = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--host", "claude", "--", "npm", "test"], d(replies.get("capability-attach") as ControlReply));
  assert.equal(enforced.exitCode, 0);
  assert.deepEqual(sent.map((request) => request.method), ["capability-attach", "verify-clean"]);
  assert.equal((sent[0]?.params as { host: string }).host, "claude");
  assert.equal((sent[1]?.params as { token?: string }).token, "rcap1.tok");
  assert.ok(!enforced.stdout.includes("rcap1.tok") && !enforced.stderr.includes("rcap1.tok"), "the token is never printed");

  sent.length = 0;
  await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--host", "claude", "--", "x"], d({ id: 1, result: { mode: "off" } }));
  assert.equal("token" in (sent[1]?.params as object), false);

  sent.length = 0;
  await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "x"], d(replies.get("capability-attach") as ControlReply));
  assert.deepEqual(sent.map((request) => request.method), ["verify-clean"], "no host, no attach");
  assert.equal("token" in (sent[0]?.params as object), false);

  const refused = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--host", "claude", "--", "x"], d({ id: 1, error: { code: "POLICY_DENIED" } }));
  assert.equal(refused.stdout, "POLICY_DENIED\n");
});

void test("FF-K-4: --gate and the builder claim are carried, and a disagreement with the builder exits 1 with the receipt printed", async (t) => {
  const ws = workspace(t);
  const matching = deps({ id: 1, result: receiptOf("exited", 0, { exitCode: 0 }) });
  const ok = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--gate", "--builder-exit", "0", "--builder-output-digest", "c".repeat(64), "--", "make"], matching.deps);
  const params = matching.sent[0]?.request.params as { gate: unknown; builder: unknown };
  assert.equal(params.gate, true);
  assert.deepEqual(params.builder, { exitCode: 0, outputDigest: "c".repeat(64) });
  assert.equal(ok.exitCode, 0);
  const disagreeing = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--builder-exit", "1", "--", "make"], deps({ id: 1, result: receiptOf("exited", 0, { exitCode: 1 }) }).deps);
  assert.equal(disagreeing.exitCode, 1);
  assert.match(disagreeing.stderr, /differs from the builder/);
  assert.equal((JSON.parse(disagreeing.stdout) as { comparison: { matches: boolean } }).comparison.matches, false);
  for (const words of [
    ["--workspace", ws, "--ref", "main", "--builder-output-digest", "c".repeat(64), "--", "make"],
    ["--workspace", ws, "--ref", "main", "--builder-exit", "soon", "--", "make"],
    ["--workspace", ws, "--ref", "main", "--builder-exit", "0", "--builder-output-digest", "xyz", "--", "make"],
    ["--workspace", ws, "--ref", "main", "--gate", "--gate", "--", "make"],
    ["--workspace", ws, "--ref", "main", "--host", "Bad Host", "--", "make"],
  ]) {
    const refused = await runVerifyCleanCommand(words, deps({ id: 1 }).deps);
    assert.equal(refused.exitCode, 2, words.join(" "));
  }
});

void test("E5: a fence is carried to the daemon beside the selection, the source and the argv", async (t) => {
  const ws = workspace(t);
  const { deps: d, sent } = deps({ id: 1, result: receiptOf("exited", 0) });
  await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--fence", "7", "--", "npm", "test"], d);
  const params = sent[0]?.request.params as { fence?: number; argv: string[] };
  assert.equal(params.fence, 7);
  assert.deepEqual(params.argv, ["npm", "test"]);
});

void test("FF-R-5: --verify accepts a receipt only when its workspace session's audit chain holds the daemon's result line", async (t) => {
  const stateDir = workspace(t);
  const receipt = receiptOf("exited", 0);
  // A hand-made receipt the daemon never issued: well formed, and its digest recomputes over its own body.
  const forgedReceipt = issueCleanRoomReceipt({
    workspaceSessionId: receipt.workspaceSessionId,
    roomId: receipt.roomId,
    source: receipt.source,
    isolation: receipt.isolation,
    argv: ["npm", "test"],
    outcome: "exited",
    exitCode: 0,
    stdout: "forged",
    stderr: "",
    outputTruncated: false,
    durationMs: 10,
    startedAt: new Date("2026-12-19T10:00:00.000Z"),
    finishedAt: new Date("2026-12-19T10:00:01.000Z"),
  });
  const verify = (content: CleanRoomReceipt): ReturnType<typeof runVerifyCleanCommand> =>
    runVerifyCleanCommand(["--verify", "r.json"], deps({ id: 1 }, { readReceiptFile: () => JSON.stringify(content), stateDir }).deps);

  const noChain = await verify(receipt);
  assert.equal(noChain.exitCode, 1);
  assert.equal((JSON.parse(noChain.stdout) as { reason: string }).reason, "unanchored:no-chain");

  appendAudit(stateDir, { sessionId: receipt.workspaceSessionId, tool: "verify.clean", outcome: "ok", phase: "result", sha256: receipt.digest });
  const anchored = await verify(receipt);
  assert.equal(anchored.exitCode, 0, anchored.stdout);
  assert.equal((JSON.parse(anchored.stdout) as { anchor: string }).anchor, "anchored");

  const forgery = await verify(forgedReceipt);
  assert.equal(forgery.exitCode, 1, "a re-digested forged body verifies by digest but the chain never named it");
  assert.equal((JSON.parse(forgery.stdout) as { reason: string }).reason, "unanchored:not-anchored");
});
