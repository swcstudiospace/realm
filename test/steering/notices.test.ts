// Live steering notice pins (FAB-10, FAB-11): a reconciliation posts one notice per other
// live thread of the project through the fake Substrate steering_queue endpoint naming the
// file, editing thread and one-line summary; unconfigured sends nothing; the same edit is
// never announced twice; a delivery failure is degraded, audited and never thrown.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { makeRealmError } from "../../src/core/errors.js";
import { notifyReconciliation } from "../../src/steering/notices.js";
import { registerThread } from "../../src/session/thread-registry.js";
import { substrateServer } from "../knowledge/substrate-server.js";

interface Fixture {
  readonly stateDir: string;
  readonly firstThread: string;
  readonly firstSession: string;
  readonly secondThread: string;
  readonly secondSession: string;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-steering-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const w1 = join(base, "wt1");
  const w2 = join(base, "wt2");
  mkdirSync(stateDir);
  mkdirSync(w1);
  mkdirSync(w2);
  const first = registerThread(stateDir, w1, "project-1", "runtime-1");
  const second = registerThread(stateDir, w2, "project-1", "runtime-1");
  return {
    stateDir,
    firstThread: first.threadId,
    firstSession: first.sessionId,
    secondThread: second.threadId,
    secondSession: second.sessionId,
  };
}

function auditSink(): { readonly entries: Array<AuditEntryInput & { readonly threadId?: string }>; readonly audit: (entry: AuditEntryInput & { readonly threadId?: string }) => void } {
  const entries: Array<AuditEntryInput & { readonly threadId?: string }> = [];
  return {
    entries,
    audit: (entry) => {
      entries.push(entry);
    },
  };
}

void test("two sessions on one project: the other session receives one steering notice naming file and editing thread (FAB-10, FAB-11)", async (t) => {
  const f = fixture(t);
  const { config, calls } = await substrateServer(t, () => ({ status: "queued", directive_id: "directive-1" }));
  const sink = auditSink();
  const input = {
    stateDir: f.stateDir,
    graphId: "project-1",
    file: "src/doc.ts",
    editingThread: f.firstThread,
    summary: "landed 2 edit(s) from thread(s) " + f.firstThread,
    editKey: "reconcile-edit-0001",
  };

  const deliveries = await notifyReconciliation({ config, audit: sink.audit }, input);
  assert.equal(deliveries.length, 1);
  const firstDelivery = deliveries[0];
  assert.ok(firstDelivery !== undefined, "expected one steering delivery");
  assert.equal(firstDelivery.targetSession, f.secondSession);
  assert.equal(firstDelivery.delivered, true);

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.name, "steering_queue");
  assert.equal(call.args["target_session_id"], f.secondSession);
  assert.equal(call.args["action"], "annotate");
  assert.equal(call.args["priority"], "normal");
  assert.equal(call.args["conflicts_with_active_plan"], false);
  assert.equal(call.args["idempotency_key"], "reconcile-edit-0001");
  const body = call.args["body"];
  assert.equal(typeof body, "string");
  assert.ok(typeof body === "string" && body.includes("src/doc.ts"));
  assert.ok(typeof body === "string" && body.includes(f.firstThread));
  assert.ok(typeof body === "string" && body.includes(input.summary));

  assert.equal(sink.entries.length, 1);
  const audited = sink.entries[0];
  assert.ok(audited !== undefined, "expected one steering notice audit entry");
  assert.equal(audited.tool, "thread.reconcile.notice");
  assert.equal(audited.sessionId, f.secondSession);
  assert.equal(audited.outcome, "ok");
  assert.equal(audited.path, "src/doc.ts");
  assert.equal(audited.graphId, "project-1");
  assert.equal(audited.threadId, f.firstThread);

  // The same edit is never announced twice to one session.
  const replay = await notifyReconciliation({ config, audit: sink.audit }, input);
  assert.deepEqual(replay, []);
  assert.equal(calls.length, 1);
  // A different edit on the same file is announced once more.
  const next = await notifyReconciliation({ config, audit: sink.audit }, { ...input, editKey: "reconcile-edit-0002" });
  assert.equal(next.length, 1);
  assert.equal(calls.length, 2);
});

void test("an unconfigured daemon makes zero steering calls (FAB-10)", async (t) => {
  const f = fixture(t);
  const sink = auditSink();
  let calls = 0;
  const transport = () => {
    calls += 1;
    return Promise.resolve();
  };
  const input = {
    stateDir: f.stateDir,
    graphId: "project-1",
    file: "src/doc.ts",
    editingThread: f.firstThread,
    summary: "landed 1 edit",
    editKey: "reconcile-edit-0003",
  };
  assert.deepEqual(await notifyReconciliation({ audit: sink.audit, transport }, input), []);
  assert.deepEqual(await notifyReconciliation({ config: { url: "http://127.0.0.1:7410/mcp" }, audit: sink.audit, transport }, input), []);
  assert.equal(calls, 0);
  assert.equal(sink.entries.length, 0);
});

void test("a steering delivery failure is degraded, audited and never thrown (FAB-11)", async (t) => {
  const f = fixture(t);
  const sink = auditSink();
  const warnings: string[] = [];
  const logger = {
    warn: (event: string) => {
      warnings.push(event);
    },
  };
  const failing = () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED"));
  const input = {
    stateDir: f.stateDir,
    graphId: "project-1",
    file: "src/doc.ts",
    editingThread: f.firstThread,
    summary: "landed 1 edit",
    editKey: "reconcile-edit-0004",
  };
  const deliveries = await notifyReconciliation(
    { config: { url: "http://127.0.0.1:1/mcp", token: "test-token" }, audit: sink.audit, logger, transport: failing },
    input,
  );
  assert.equal(deliveries.length, 1);
  const failedDelivery = deliveries[0];
  assert.ok(failedDelivery !== undefined, "expected one degraded delivery record");
  assert.equal(failedDelivery.delivered, false);
  assert.equal(failedDelivery.code, "REALM_NOT_ACTIVE");
  assert.equal(sink.entries.length, 1);
  const failedAudit = sink.entries[0];
  assert.ok(failedAudit !== undefined, "expected one failed-notice audit entry");
  assert.equal(failedAudit.tool, "thread.reconcile.notice");
  assert.equal(failedAudit.outcome, "REALM_NOT_ACTIVE");
  assert.ok(warnings.includes("thread.reconcile.notice_failed"));

  // The failed edit is not announced again to the same session.
  const again = await notifyReconciliation(
    { config: { url: "http://127.0.0.1:1/mcp", token: "test-token" }, audit: sink.audit, logger, transport: failing },
    input,
  );
  assert.deepEqual(again, []);
  assert.equal(sink.entries.length, 1);
});

void test("a fake Substrate endpoint error is degraded and audited (FAB-11)", async (t) => {
  const f = fixture(t);
  const { config, calls } = await substrateServer(t, () => ({ isError: true, content: [{ type: "text", text: "refused" }] }));
  const sink = auditSink();
  const deliveries = await notifyReconciliation(
    { config, audit: sink.audit },
    {
      stateDir: f.stateDir,
      graphId: "project-1",
      file: "src/doc.ts",
      editingThread: f.firstThread,
      summary: "landed 1 edit",
      editKey: "reconcile-edit-0005",
    },
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.delivered, false);
  assert.equal(calls.length, 1);
  assert.equal(sink.entries[0]?.outcome, "REALM_NOT_ACTIVE");
});
