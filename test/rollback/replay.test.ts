import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { appendAudit } from "../../src/audit/log.js";
import { buildAnchorRecord, splitAuditLines } from "../../src/audit/anchor.js";
import type { LockTable } from "../../src/fs/locks.js";
import { LockTable as RealLocks } from "../../src/fs/locks.js";
import { bindRoot } from "../../src/fs/root.js";
import type { PinnedRoot } from "../../src/fs/root.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import type { GateOutcome } from "../../src/lifecycle/mutation-gate.js";
import { CheckpointLedger, writeCallDigestOf } from "../../src/audit/checkpoint-chain.js";
import { capturePreImage } from "../../src/rollback/store.js";
import {
  assertRollbackAuditVerified,
  executeRollback,
  planRollback,
  type ReplayDeps,
  ROLLBACK_EXECUTE_MAX_STEPS,
} from "../../src/rollback/replay.js";
import { makeHarness, SESSION as DISPATCH_SESSION } from "../support/fake-tools.js";

const SESSION = "sess-rollback";
const GENESIS = "0".repeat(64);

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface Fixture {
  readonly base: string;
  readonly stateDir: string;
  readonly ws: string;
  readonly pinned: PinnedRoot;
  readonly locks: LockTable;
  readonly audit: AuditEntryInput[];
}

function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-rollback-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  return {
    base,
    stateDir: join(base, "state"),
    ws,
    pinned: bindRoot(ws),
    locks: new RealLocks(),
    audit: [],
  };
}

interface ChainEntry {
  readonly tool: string;
  readonly correlationId: string;
  readonly outcome?: string;
  // The content the audited write left at the path: the call digest the record carries is the one of this write.
  readonly wrote?: { readonly path: string; readonly content: string };
}

// Writes a valid hash-chained ledger for the session. Records are seq 1..N in
// array order; prev links each raw line to the last.
function writeChain(f: Fixture, entries: readonly ChainEntry[]): void {
  const dir = join(f.stateDir, "ledger");
  mkdirSync(dir, { recursive: true });
  let prev = GENESIS;
  const lines: string[] = [];
  entries.forEach((entry, index) => {
    const record = {
      at: "2026-01-01T00:00:00.000Z",
      sessionId: SESSION,
      correlationId: entry.correlationId,
      tool: entry.tool,
      outcome: entry.outcome ?? "ok",
      call:
        entry.wrote === undefined
          ? sha256Hex(entry.correlationId)
          : writeCallDigestOf(entry.wrote.path, Buffer.byteLength(entry.wrote.content, "utf8"), sha256Hex(entry.wrote.content)),
      auditSeq: index + 1,
      seq: index + 1,
      prev,
    };
    const text = JSON.stringify(record);
    lines.push(text);
    prev = sha256Hex(text);
  });
  writeFileSync(join(dir, `${SESSION}.chain.jsonl`), lines.map((line) => `${line}\n`).join(""), "utf8");
}

function depsFor(f: Fixture, writes: Map<string, string>, calls: string[]): ReplayDeps {
  return {
    pinned: f.pinned,
    locks: f.locks,
    credentialAllow: [],
    audit: (entry) => {
      f.audit.push(entry);
    },
    mutationGate: (): GateOutcome => ({ outcome: "proceed" }),
    dispatcherCall: (tool: unknown, correlationId: string) => {
      calls.push(correlationId);
      if (typeof tool !== "object" || tool === null || !("write" in tool)) {
        return Promise.reject(new Error("replay test double handles writes only"));
      }
      const params = tool.write;
      if (typeof params !== "object" || params === null || !("path" in params) || !("content" in params)) {
        return Promise.reject(new Error("replay test double handles writes only"));
      }
      const path = params.path;
      const content = params.content;
      if (typeof path !== "string" || typeof content !== "string") {
        return Promise.reject(new Error("replay test double handles writes only"));
      }
      writes.set(path, content);
      writeFileSync(join(f.ws, path), content, "utf8");
      return Promise.resolve({ outcome: "done", tool: "write", value: { sha256: "x", bytes: 1, warning: null } } satisfies ToolOutcome);
    },
  };
}

function captureWrite(
  f: Fixture,
  correlationId: string,
  path: string,
  preImage: Buffer | null,
  existed: boolean,
  tooLarge = false,
): void {
  capturePreImage({ stateDir: f.stateDir, sessionId: SESSION, correlationId, path, preImage, existed, tooLarge });
}

function assertRefuses(action: () => unknown, code: string): void {
  assert.throws(
    action,
    (error: unknown) => error instanceof RealmError && error.code === code,
  );
}

void test("plan refuses a broken chain", (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  writeFileSync(join(f.stateDir, "ledger", `${SESSION}.chain.jsonl`), "not-json\n", "utf8");
  assertRefuses(() => planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 }), "ROLLBACK_REFUSED");
});

void test("plan refuses an empty range", (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("old"), true);
  assertRefuses(() => planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 1 }), "ROLLBACK_REFUSED");
});

void test("plan restores newest first, then stops at exec with the rest pending", (t) => {
  const f = makeFixture(t);
  writeChain(f, [
    { tool: "write", correlationId: "c1" },
    { tool: "write", correlationId: "c2" },
    { tool: "exec", correlationId: "c3" },
    { tool: "write", correlationId: "c4" },
  ]);
  captureWrite(f, "c1", "a.txt", Buffer.from("a-old"), true);
  captureWrite(f, "c2", "b.txt", null, false);
  captureWrite(f, "c4", "d.txt", Buffer.from("d-old"), true);
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  // Newest first: c4 restore, then c3 stops the walk; c2 and c1 are pending.
  assert.deepEqual(
    plan.steps.map((step) => [step.seq, step.kind]),
    [[4, "restore"]],
  );
  assert.equal(plan.steps[0]?.path, "d.txt");
  assert.ok(plan.blockedAt);
  assert.equal(plan.blockedAt.seq, 3);
  assert.equal(plan.blockedAt.tool, "exec");
  assert.deepEqual(plan.pending, [2, 1]);
  assert.equal(typeof plan.digest, "string");
  assert.equal(plan.digest.length, 64);
});

void test("execute restores bytes and emits a receipt with an audit line", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1", wrote: { path: "doc.txt", content: "changed" } }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "changed", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const writes = new Map<string, string>();
  const calls: string[] = [];
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: depsFor(f, writes, calls),
  });
  assert.equal(receipt.done.length, 1);
  assert.equal(receipt.done[0]?.seq, 1);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "original");
  assert.equal(calls.length, 1);
  // The receipt itself is audited.
  assert.ok(f.audit.some((line) => line.tool === "rollback"));
});

void test("execute refuses a stale digest", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const first = plan.digest[0] === "0" ? "1" : "0";
  const stale = `${first}${plan.digest.slice(1)}`;
  const writes = new Map<string, string>();
  await assert.rejects(
    executeRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0, planDigest: stale, deps: depsFor(f, writes, []) }),
    (error: unknown) => error instanceof RealmError && error.code === "ROLLBACK_REFUSED",
  );
  assert.equal(writes.size, 0);
});

void test("execute deletes a created file and treats an absent target as done", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [
    { tool: "write", correlationId: "c1", wrote: { path: "gone.txt", content: "created" } },
    { tool: "write", correlationId: "c2" },
  ]);
  captureWrite(f, "c1", "gone.txt", null, false);
  captureWrite(f, "c2", "also-gone.txt", null, false);
  writeFileSync(join(f.ws, "gone.txt"), "created", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  assert.deepEqual(
    plan.steps.map((step) => step.kind),
    ["delete-created", "delete-created"],
  );
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: depsFor(f, new Map(), []),
  });
  assert.equal(receipt.done.length, 2);
  assert.equal(existsSync(join(f.ws, "gone.txt")), false);
});

void test("execute stops at the first failure with a receipt", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [
    { tool: "write", correlationId: "c1", wrote: { path: "a.txt", content: "a-new" } },
    { tool: "write", correlationId: "c2", wrote: { path: "b.txt", content: "b-new" } },
  ]);
  captureWrite(f, "c1", "a.txt", Buffer.from("a-old"), true);
  captureWrite(f, "c2", "b.txt", Buffer.from("b-old"), true);
  writeFileSync(join(f.ws, "a.txt"), "a-new", "utf8");
  writeFileSync(join(f.ws, "b.txt"), "b-new", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  let calls = 0;
  const deps = depsFor(f, new Map(), []);
  const failing: ReplayDeps = {
    ...deps,
    dispatcherCall: () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({ outcome: "refused", tool: "write", code: "LOCK_CONFLICT", retryable: true } satisfies ToolOutcome);
      }
      return Promise.reject(new Error("must not run past the first failure"));
    },
  };
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: failing,
  });
  assert.equal(receipt.done.length, 0);
  assert.equal(receipt.blockedAt?.seq, 2);
  assert.deepEqual(receipt.pending, [1]);
});

void test("a max-steps plan refuses instead of running unbounded", (t) => {
  const f = makeFixture(t);
  const entries = Array.from({ length: ROLLBACK_EXECUTE_MAX_STEPS + 1 }, (_, index) => ({
    tool: "write" as const,
    correlationId: `c${String(index + 1)}`,
  }));
  writeChain(f, entries);
  for (const entry of entries) {
    captureWrite(f, entry.correlationId, `${entry.correlationId}.txt`, Buffer.from("old"), true);
  }
  assertRefuses(() => planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 }), "ROLLBACK_REFUSED");
});

// --- Anchor-verified execution gate (Phase 92) -------------------------------------------

function writeAuditLines(f: Fixture): string {
  appendAudit(f.stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "admission", correlationId: "c1", path: "doc.txt" });
  appendAudit(f.stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", correlationId: "c1", path: "doc.txt" });
  return join(f.stateDir, "audit", `${SESSION}.jsonl`);
}

function writeAnchorQueue(f: Fixture, record: unknown, state: "pending" | "anchored" = "pending"): void {
  const dir = join(f.stateDir, "ledger");
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ kind: "created", receiptId: "anc-gate", at: "2026-01-01T00:00:00.000Z", record }),
  ];
  if (state === "anchored") {
    lines.push(JSON.stringify({ kind: "anchored", receiptId: "anc-gate", at: "2026-01-01T00:01:00.000Z", signature: "sig-1" }));
  }
  writeFileSync(join(dir, `${SESSION}.anchors.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

function anchorRecordOver(file: string, tamperRoot = false): unknown {
  const lines = splitAuditLines(readFileSync(file));
  const record = buildAnchorRecord({ sessionId: SESSION, lines, createdAt: new Date("2026-01-01T00:00:00.000Z") });
  return tamperRoot ? { ...record, rootSha256: "0".repeat(64) } : record;
}

void test("execute passes the gate with a valid chain and a matching anchor, then restores", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1", wrote: { path: "doc.txt", content: "changed" } }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "changed", "utf8");
  const file = writeAuditLines(f);
  writeAnchorQueue(f, anchorRecordOver(file), "anchored");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const writes = new Map<string, string>();
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: depsFor(f, writes, []),
  });
  assert.equal(receipt.done.length, 1);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "original");
});

void test("execute refuses a tampered anchor root before touching any file; the plan is unaffected", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "changed", "utf8");
  const file = writeAuditLines(f);
  writeAnchorQueue(f, anchorRecordOver(file, true), "anchored");
  // Dry-run planning does not consult the anchor: it still produces the plan.
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const writes = new Map<string, string>();
  const calls: string[] = [];
  await assert.rejects(
    executeRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0, planDigest: plan.digest, deps: depsFor(f, writes, calls) }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(writes.size, 0);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "changed");
});

void test("execute refuses a tampered audit line (broken chain) before touching any file", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "changed", "utf8");
  const file = writeAuditLines(f);
  writeAnchorQueue(f, anchorRecordOver(file), "anchored");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  // Flip one character inside the first line's path value: the chain link to line 2 breaks.
  const tampered = readFileSync(file, "utf8").replace("doc.txt", "poc.txt");
  writeFileSync(file, tampered, "utf8");
  const writes = new Map<string, string>();
  await assert.rejects(
    executeRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0, planDigest: plan.digest, deps: depsFor(f, writes, []) }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(writes.size, 0);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "changed");
});

void test("the gate passes with no audit file and no jobs, and refuses an anchored job with a missing audit file", (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  assert.doesNotThrow(() => {
    assertRollbackAuditVerified({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  });
  writeAnchorQueue(f, anchorRecordOver(writeAuditLines(f)), "anchored");
  rmSync(join(f.stateDir, "audit", `${SESSION}.jsonl`), { force: true });
  assertRefuses(() => {
    assertRollbackAuditVerified({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  }, "SCHEMA_INVALID");
});

// --- Replay verifies the audited post-write state (FF-S-11) ---------------------------------

void test("execute stops at a file changed after its audited write and restores nothing over the edit", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1", wrote: { path: "doc.txt", content: "agent text" } }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "human edit after the audited write", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const calls: string[] = [];
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: depsFor(f, new Map(), calls),
  });
  assert.equal(receipt.done.length, 0);
  assert.equal(receipt.blockedAt?.seq, 1);
  assert.match(receipt.blockedAt.reason, /audited write/u);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "human edit after the audited write");
});

void test("execute keeps a created file that was rewritten after its audited write", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1", wrote: { path: "made.txt", content: "created" } }]);
  captureWrite(f, "c1", "made.txt", null, false);
  writeFileSync(join(f.ws, "made.txt"), "someone rewrote it", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const receipt = await executeRollback({
    stateDir: f.stateDir,
    sessionId: SESSION,
    toSeq: 0,
    planDigest: plan.digest,
    deps: depsFor(f, new Map(), []),
  });
  assert.equal(receipt.done.length, 0);
  assert.equal(receipt.blockedAt?.seq, 1);
  assert.equal(readFileSync(join(f.ws, "made.txt"), "utf8"), "someone rewrote it");
});

void test("execute restores a file that still holds its audited write, conditional on that content", async (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1", wrote: { path: "doc.txt", content: "agent text" } }]);
  captureWrite(f, "c1", "doc.txt", Buffer.from("original"), true);
  writeFileSync(join(f.ws, "doc.txt"), "agent text", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const tools: unknown[] = [];
  const deps = depsFor(f, new Map(), []);
  const recording: ReplayDeps = {
    ...deps,
    dispatcherCall: (tool, correlationId) => {
      tools.push(tool);
      return deps.dispatcherCall(tool, correlationId);
    },
  };
  const receipt = await executeRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0, planDigest: plan.digest, deps: recording });
  assert.equal(receipt.done.length, 1);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "original");
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0], { write: { path: "doc.txt", content: "original", ifMatchSha256: sha256Hex("agent text") } });
});

void test("execute verifies audit anchor jobs only: a cadence job's digest root does not refuse it", (t) => {
  const f = makeFixture(t);
  writeChain(f, [{ tool: "write", correlationId: "c1" }]);
  writeAuditLines(f);
  const ledger = new CheckpointLedger({ stateDir: f.stateDir, sessionId: SESSION });
  assert.ok(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: sha256Hex("tick"), pseudonym: "0123456789abcdef" }));
  assert.doesNotThrow(() => {
    assertRollbackAuditVerified({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  });
});

// --- The replay keeps its own pre-images --------------------------------------------------

void test("a replay over a full store restores every step: its own captures cannot evict what it still needs", async (t) => {
  const f = makeFixture(t);
  const versions = ["v0", "v1", "v2", "v3", "v4"];
  writeChain(
    f,
    versions.slice(1).map((content, index) => ({ tool: "write", correlationId: `c${String(index + 1)}`, wrote: { path: "doc.txt", content } })),
  );
  // Four 2-byte pre-images exactly fill an 8-byte store.
  const capture = (correlationId: string, text: string, at?: string): void => {
    capturePreImage(
      { stateDir: f.stateDir, sessionId: SESSION, correlationId, path: "doc.txt", preImage: Buffer.from(text), existed: true, tooLarge: false },
      at,
      8,
    );
  };
  versions.slice(0, 4).forEach((text, index) => {
    capture(`c${String(index + 1)}`, text, `2026-01-01T00:00:0${String(index)}.000Z`);
  });
  writeFileSync(join(f.ws, "doc.txt"), "v4", "utf8");
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0 });
  const deps = depsFor(f, new Map(), []);
  const capturing: ReplayDeps = {
    ...deps,
    dispatcherCall: (tool, correlationId) => {
      capture(correlationId, readFileSync(join(f.ws, "doc.txt"), "utf8"));
      return deps.dispatcherCall(tool, correlationId);
    },
  };
  const receipt = await executeRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 0, planDigest: plan.digest, deps: capturing });
  assert.equal(receipt.done.length, 4);
  assert.equal(receipt.blockedAt, null);
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "v0");
});

// --- Reused correlation ids ---------------------------------------------------------------

void test("plan stops at a step whose correlation id another write used: a created file is not deleted", (t) => {
  const f = makeFixture(t);
  writeChain(f, [
    { tool: "write", correlationId: "x", wrote: { path: "f.txt", content: "A" } },
    { tool: "write", correlationId: "x", wrote: { path: "f.txt", content: "B" } },
  ]);
  captureWrite(f, "x", "f.txt", null, false);
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 1 });
  assert.deepEqual(plan.steps, []);
  assert.match(plan.blockedAt?.reason ?? "", /ambiguous/u);
});

void test("plan counts a failed write under the same correlation id: its capture may be stale", (t) => {
  const f = makeFixture(t);
  writeChain(f, [
    { tool: "write", correlationId: "x", outcome: "LOCK_CONFLICT" },
    { tool: "write", correlationId: "x", wrote: { path: "f.txt", content: "E" } },
  ]);
  captureWrite(f, "x", "f.txt", Buffer.from("C"), true);
  const plan = planRollback({ stateDir: f.stateDir, sessionId: SESSION, toSeq: 1 });
  assert.deepEqual(plan.steps, []);
  assert.match(plan.blockedAt?.reason ?? "", /ambiguous/u);
});

// --- Rollback calls on the chain (real dispatcher and ledger) -----------------------------

function makeLedgeredDispatcher(t: Parameters<typeof makeHarness>[0]) {
  const h = makeHarness(t, {
    onAuditLine: () => {
      ledger.syncNow();
    },
  });
  const ledger = new CheckpointLedger({ stateDir: h.stateDir, sessionId: DISPATCH_SESSION });
  const rollback = async (params: { readonly seq?: number; readonly correlationId?: string; readonly dryRun?: boolean }) => {
    const outcome = await h.dispatcher.call({ rollback: params });
    assert.ok(outcome.outcome === "done" && outcome.tool === "rollback");
    return outcome.value;
  };
  return { h, rollback };
}

void test("a dry run, a refused rollback and an executed one do not block later rollbacks", async (t) => {
  const { h, rollback } = makeLedgeredDispatcher(t);
  await h.dispatcher.call({ write: { path: "doc.txt", content: "changed" } });
  await rollback({ seq: 0, dryRun: true });
  const refused = await h.dispatcher.call({ rollback: { correlationId: "nope" } });
  assert.equal(refused.outcome, "refused");

  const first = await rollback({ seq: 0 });
  assert.ok(!first.dryRun);
  assert.deepEqual(first.receipt.done, [{ seq: 1, kind: "restore" }]);
  assert.equal(h.doc(), "original");

  // Undo of the undo: chain seq 3 is the refused call, so the range holds the restore write and the rollback's own record.
  const undo = await rollback({ seq: 3 });
  assert.ok(!undo.dryRun);
  assert.equal(undo.receipt.done.length, 1);
  assert.equal(undo.receipt.blockedAt, null);
  assert.equal(h.doc(), "changed");
});

void test("a delete made by a rollback is chained and ends a later replay", async (t) => {
  const { h, rollback } = makeLedgeredDispatcher(t);
  await h.dispatcher.call({ write: { path: "made.txt", content: "created" } });
  await rollback({ seq: 0 });
  assert.equal(existsSync(join(h.ws, "made.txt")), false);
  await h.dispatcher.call({ write: { path: "doc.txt", content: "later" } });

  const later = await rollback({ seq: 0, dryRun: true });
  assert.ok(later.dryRun);
  // Seq 1 the create, 2 the delete pair, 3 the rollback call, 4 the later write.
  assert.equal(later.plan.headSeq, 4);
  assert.deepEqual(later.plan.steps.map((step) => step.seq), [4]);
  assert.equal(later.plan.blockedAt?.seq, 2);
  assert.equal(later.plan.blockedAt.tool, "rollback");
  assert.deepEqual(later.plan.pending, [1]);
});
