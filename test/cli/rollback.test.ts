import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlReply } from "../../src/daemon/channel.js";
import { runRollbackCommand, ROLLBACK_USAGE } from "../../src/cli/rollback.js";

const DIGEST = "b".repeat(64);

function makeWorkspace(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-rollback-cli-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function sendFor(reply: ControlReply) {
  const seen: unknown[] = [];
  return {
    seen,
    send: (socketPath: string, request: unknown, timeoutMs: number) => {
      seen.push({ socketPath, request, timeoutMs });
      return Promise.resolve(reply);
    },
  };
}

void test("rollback without words prints usage with exit 2", async () => {
  const { send } = sendFor({ id: 1, result: {} });
  const result = await runRollbackCommand([], { socketPath: "/tmp/s.sock", send, timeoutMs: undefined });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, `${ROLLBACK_USAGE}\n`);
});

void test("rollback refuses a relative workspace and a bad seq", async (t) => {
  const ws = makeWorkspace(t);
  const { send } = sendFor({ id: 1, result: {} });
  const relative = await runRollbackCommand(["--workspace", "rel/path", "--to", "0"], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(relative.exitCode, 2);
  const badSeq = await runRollbackCommand(["--workspace", ws, "--to", "-1"], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(badSeq.exitCode, 2);
});

void test("rollback plan prints the steps and the digest", async (t) => {
  const ws = makeWorkspace(t);
  const plan = {
    sessionId: "sess",
    toSeq: 0,
    headSeq: 2,
    steps: [{ kind: "restore", seq: 2, correlationId: "c2", path: "doc.txt" }],
    blockedAt: null,
    pending: [],
    sessionFields: "none in range",
    digest: DIGEST,
  };
  const { send, seen } = sendFor({ id: 1, result: plan });
  const result = await runRollbackCommand(["--workspace", ws, "--to", "0"], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /rollback plan for sess: head 2 to 0/);
  assert.match(result.stdout, /seq 2 restore doc\.txt/);
  assert.match(result.stdout, new RegExp(`digest: ${DIGEST}`));
  assert.equal(seen.length, 1);
});

void test("rollback execute prints the receipt", async (t) => {
  const ws = makeWorkspace(t);
  const receipt = { planDigest: DIGEST, done: [{ seq: 2, kind: "restore" }], blockedAt: null, pending: [], completedAt: "t" };
  const { send } = sendFor({ id: 1, result: receipt });
  const result = await runRollbackCommand(["--workspace", ws, "--to", "0", "--yes", DIGEST], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /rollback receipt .*1 done/);
});

void test("rollback surfaces a daemon refusal with exit 1", async (t) => {
  const ws = makeWorkspace(t);
  const { send } = sendFor({ id: 1, error: { code: "ROLLBACK_REFUSED" } });
  const result = await runRollbackCommand(["--workspace", ws, "--to", "0"], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /realm rollback:/);
});

void test("FF-L-3: rollback --yes --fence sends the lease holder's token with the execute request", async (t) => {
  const ws = makeWorkspace(t);
  const receipt = { planDigest: DIGEST, done: [], blockedAt: null, pending: [], completedAt: "t" };
  const { send, seen } = sendFor({ id: 1, result: receipt });
  const result = await runRollbackCommand(["--workspace", ws, "--to", "0", "--yes", DIGEST, "--fence", "7"], {
    socketPath: "/tmp/s.sock",
    send,
    timeoutMs: undefined,
  });
  assert.equal(result.exitCode, 0);
  const sent = seen[0] as { request: { method: string; params: Record<string, unknown> } };
  assert.equal(sent.request.method, "rollback-execute");
  assert.equal(sent.request.params["fence"], 7);
});

void test("FF-L-3: rollback --fence is usage error without --yes, repeated, or not a positive integer", async (t) => {
  const ws = makeWorkspace(t);
  const { send, seen } = sendFor({ id: 1, result: {} });
  for (const words of [
    ["--to", "0", "--fence", "7"],
    ["--to", "0", "--yes", DIGEST, "--fence", "7", "--fence", "8"],
    ["--to", "0", "--yes", DIGEST, "--fence", "0"],
    ["--to", "0", "--yes", DIGEST, "--fence", "x"],
    ["--to", "0", "--yes", DIGEST, "--fence"],
  ]) {
    const result = await runRollbackCommand(["--workspace", ws, ...words], { socketPath: "/tmp/s.sock", send, timeoutMs: undefined });
    assert.equal(result.exitCode, 2, words.join(" "));
  }
  assert.equal(seen.length, 0, "nothing was sent");
});
