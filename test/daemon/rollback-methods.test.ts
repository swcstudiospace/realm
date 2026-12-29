import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCallDigestOf } from "../../src/audit/checkpoint-chain.js";
import type { Policy } from "../../src/contract/validate.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import type { ControlReply } from "../../src/daemon/channel.js";
import { rollbackExecuteReply, rollbackPlanReply, type RollbackMethodContext } from "../../src/daemon/rollback-methods.js";
import type { ResolvedSelection } from "../../src/daemon/sessions.js";
import { LockTable } from "../../src/fs/locks.js";
import { bindRoot } from "../../src/fs/root.js";
import { createLogger } from "../../src/observe/logger.js";
import { capturePreImage } from "../../src/rollback/store.js";

const SESSION = "sess-rollback";
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// One audited write of doc.txt (seq 1, "original" before it) and a session handle that replays it.
function rolledBack(t: TestContext, dataplane?: Record<string, unknown>, ledger: { fails: boolean } = { fails: false }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-rollback-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  const stateDir = join(base, "state");
  mkdirSync(ws);
  mkdirSync(join(stateDir, "ledger"), { recursive: true });
  writeFileSync(join(ws, "doc.txt"), "changed");
  const record = {
    at: "2026-01-01T00:00:00.000Z",
    sessionId: SESSION,
    correlationId: "c1",
    tool: "write",
    outcome: "ok",
    call: writeCallDigestOf("doc.txt", Buffer.byteLength("changed"), sha("changed")),
    auditSeq: 1,
    seq: 1,
    prev: "0".repeat(64),
  };
  writeFileSync(join(stateDir, "ledger", `${SESSION}.chain.jsonl`), `${JSON.stringify(record)}\n`);
  capturePreImage({ stateDir, sessionId: SESSION, correlationId: "c1", path: "doc.txt", preImage: Buffer.from("original"), existed: true, tooLarge: false });

  const enqueued: unknown[] = [];
  const handle = {
    locks: new LockTable(),
    controller: { mutationGate: () => ({ outcome: "proceed" }) },
    dispatcher: {
      call: (tool: { write: { path: string; content: string } }) => {
        writeFileSync(join(ws, tool.write.path), tool.write.content);
        return Promise.resolve({ outcome: "done", tool: "write", value: { sha256: "x", bytes: 1, warning: null } });
      },
    },
    ledger: {
      enqueueAnchorDigest: (digest: unknown) => {
        if (ledger.fails) {
          throw new Error("ledger unavailable");
        }
        enqueued.push(digest);
        return "receipt-1";
      },
    },
    ...(dataplane === undefined ? {} : { dataplane }),
  };
  const lines: string[] = [];
  const context: RollbackMethodContext = {
    stateDir,
    policy: { credentialAllow: [] } as unknown as Policy,
    pseudonymOf: () => "0123456789abcdef",
    logger: createLogger({
      sink: {
        write: (line: string) => {
          lines.push(line);
          return true;
        },
      },
      level: "info",
      now: () => new Date(0),
    }),
  };
  const resolved = { sessionId: SESSION, pinned: bindRoot(ws), entry: { handle } } as unknown as ResolvedSelection;
  const doc = (): string => readFileSync(join(ws, "doc.txt"), "utf8");
  return { context, resolved, enqueued, lines, doc };
}

function resultOf(reply: ControlReply): Record<string, unknown> {
  assert.ok("result" in reply, JSON.stringify(reply));
  return reply.result as Record<string, unknown>;
}

const codeOf = (reply: ControlReply): string | undefined => ("error" in reply ? reply.error.code : undefined);

async function digestOf(context: RollbackMethodContext, resolved: ResolvedSelection): Promise<string> {
  return String(resultOf(await rollbackPlanReply(context, 1, resolved, { toSeq: 0 }))["digest"]);
}

void test("a session that is not admitted, or a frame without its values, is refused", async (t) => {
  const { context, resolved, doc } = rolledBack(t);
  const notAdmitted = { ...resolved, entry: null };
  const inactive = (error: unknown): boolean => error instanceof RealmError && error.code === "REALM_NOT_ACTIVE";
  await assert.rejects(rollbackPlanReply(context, 1, notAdmitted, { toSeq: 0 }), inactive);
  await assert.rejects(rollbackExecuteReply(context, 1, notAdmitted, { toSeq: 0, planDigest: "d" }), inactive);
  assert.equal(codeOf(await rollbackPlanReply(context, 1, resolved, undefined)), "SCHEMA_INVALID");
  await assert.rejects(rollbackExecuteReply(context, 1, resolved, { toSeq: 0 }), (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
  assert.equal(codeOf(await rollbackExecuteReply(context, 1, resolved, { toSeq: 0, planDigest: "0".repeat(64) })), "ROLLBACK_REFUSED");
  assert.equal(doc(), "changed");
});

void test("a plan changes nothing, and execute restores the bytes and enqueues the receipt digest", async (t) => {
  const { context, resolved, enqueued, doc } = rolledBack(t);
  const planDigest = await digestOf(context, resolved);
  assert.equal(doc(), "changed");
  const receipt = resultOf(await rollbackExecuteReply(context, 2, resolved, { toSeq: 0, planDigest }));
  assert.equal(doc(), "original");
  assert.equal(receipt["planDigest"], planDigest);
  assert.equal("compensated" in receipt, false);
  assert.equal(enqueued.length, 1);
});

void test("the fence is asked with the frame's token before anything is restored", async (t) => {
  const { context, resolved, doc } = rolledBack(t);
  const planDigest = await digestOf(context, resolved);
  const asked: unknown[] = [];
  const fenced: RollbackMethodContext = {
    ...context,
    fenceGuard: (sessionId, fence) => {
      asked.push([sessionId, fence]);
      throw makeRealmError("LOCK_CONFLICT");
    },
  };
  assert.equal(codeOf(await rollbackExecuteReply(fenced, 2, resolved, { toSeq: 0, planDigest, fence: 7 })), "LOCK_CONFLICT");
  assert.deepEqual(asked, [[SESSION, 7]]);
  assert.equal(doc(), "changed");
});

void test("a failed digest enqueue is warned about and the rollback still returns its receipt", async (t) => {
  const { context, resolved, lines, doc } = rolledBack(t, undefined, { fails: true });
  const planDigest = await digestOf(context, resolved);
  resultOf(await rollbackExecuteReply(context, 2, resolved, { toSeq: 0, planDigest }));
  assert.equal(doc(), "original");
  assert.ok(lines.some((line) => line.includes("rollback.anchor-enqueue-failed")));
});

void test("external effects are listed with the plan and compensated after execution", async (t) => {
  const effects = [{ callSeq: 1, effect: "git push", state: "journalled", compensator: null }];
  const { context, resolved } = rolledBack(t, {
    externalEffects: () => Promise.resolve(effects),
    compensateEffects: (toSeq: number) => Promise.resolve([{ toSeq }]),
  });
  const plan = resultOf(await rollbackPlanReply(context, 1, resolved, { toSeq: 0 }));
  assert.deepEqual(plan["externalEffects"], effects);
  const receipt = resultOf(await rollbackExecuteReply(context, 2, resolved, { toSeq: 0, planDigest: String(plan["digest"]) }));
  assert.deepEqual(receipt["compensated"], [{ toSeq: 0 }]);
});

void test("when substrate cannot be asked, the plan is refused but an executed rollback reports compensated null", async (t) => {
  let listable = true;
  const down = (): Promise<never> => Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  const { context, resolved, doc } = rolledBack(t, { externalEffects: () => (listable ? Promise.resolve([]) : down()), compensateEffects: down });
  const planDigest = await digestOf(context, resolved);
  listable = false;
  assert.equal(codeOf(await rollbackPlanReply(context, 1, resolved, { toSeq: 0 })), "REALM_NOT_ACTIVE");
  const receipt = resultOf(await rollbackExecuteReply(context, 2, resolved, { toSeq: 0, planDigest }));
  assert.equal(receipt["compensated"], null);
  assert.equal(doc(), "original");
});
