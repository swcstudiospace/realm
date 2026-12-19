// realm verify-clean CLI tests (Realm 20, E14): argument parsing, the request it sends, the exit contract, and the check that a
// daemon reply is a valid receipt before it is relayed. No daemon, socket or sandbox: the send function is a fake.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVerifyCleanCommand } from "../../src/cli/verify-clean.js";
import { issueCleanRoomReceipt, type CleanRoomReceipt } from "../../src/core/clean-room-receipt.js";
import { CONTROL_TIMEOUT_MS, type ControlReply, type ControlRequest } from "../../src/daemon/channel.js";

type VerifyCleanDeps = Parameters<typeof runVerifyCleanCommand>[1];

function workspace(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-verify-clean-cli-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function receiptOf(outcome: "exited" | "timeout", exitCode: number | null): CleanRoomReceipt {
  return issueCleanRoomReceipt({
    workspaceSessionId: "pc12306457de6",
    roomId: "c0123456789ab",
    source: { kind: "ref", ref: "main", digest: "a".repeat(64) },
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
  const down = await runVerifyCleanCommand(["--workspace", ws, "--ref", "main", "--", "x"], deps(Object.assign(new Error("connect ENOENT"), { code: "ENOENT" })).deps);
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
  ];
  for (const words of cases) {
    const { deps: d, sent } = deps({ id: 1, result: receiptOf("exited", 0) });
    const result = await runVerifyCleanCommand(words, d);
    assert.equal(result.exitCode, 2, JSON.stringify(words));
    assert.match(result.stderr, /^Usage: realm verify-clean --workspace <absolute path> \(--checkpoint <id> \| --ref <git ref>\)/);
    assert.equal(sent.length, 0);
  }
});

void test("E14: --verify recomputes a receipt's digest: valid exits 0, a tampered or malformed one exits 1", async () => {
  const receipt = receiptOf("exited", 0);
  const read = (text: string): Partial<VerifyCleanDeps> => ({ readReceiptFile: () => text });
  const valid = await runVerifyCleanCommand(["--verify", "r.json"], deps({ id: 1 }, read(JSON.stringify(receipt))).deps);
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
