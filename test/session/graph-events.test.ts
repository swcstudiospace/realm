// Graph event log pins (SPE-40639). Hermetic pins over the observable behaviour:
// per-worktree monotonic seqs with file order preserved, illegal transitions
// rejected with zero bytes written, the read-model derivation for every root,
// and crash safety when a torn line sits at the tail.

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { appendEvent, readLoopContext, type GraphEventInput } from "../../src/session/graph-events.js";
import { testTimeout } from "../support/timing.js";

function makeState(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-graph-events-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function eventsFile(stateDir: string, graphId: string): string {
  return join(stateDir, "graph-events", `${graphId}.jsonl`);
}

function assertSchemaInvalid(fn: () => unknown): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
}

// Reads one log line as untyped fields: narrowing only, no shape assertion.
function lineRecord(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    assert.fail("log line is not a JSON object");
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value;
  }
  return record;
}

// Unknown state names reach the validator as strings; the double cast keeps the
// runtime value while satisfying the GraphState parameter type.
function illegalInput(worktreeId: string, from: string, to: string): GraphEventInput {
  return { worktreeId, from, to } as unknown as GraphEventInput;
}

void test(
  "appends assign per-worktree monotonic seqs and preserve file order",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const first = appendEvent(stateDir, "g1", { worktreeId: "w-a", from: "queued", to: "running" });
    assert.equal(first.seq, 1);
    const second = appendEvent(stateDir, "g1", { worktreeId: "w-b", from: "queued", to: "running" });
    assert.equal(second.seq, 1);
    const third = appendEvent(stateDir, "g1", { worktreeId: "w-a", from: "running", to: "waiting" });
    assert.equal(third.seq, 2);
    const fourth = appendEvent(stateDir, "g1", {
      worktreeId: "w-a",
      from: "waiting",
      to: "running",
      cause: "retry",
    });
    assert.equal(fourth.seq, 3);
    assert.equal(fourth.cause, "retry");
    assert.equal(typeof fourth.at, "string");

    const lines = readFileSync(eventsFile(stateDir, "g1"), "utf8").trim().split("\n");
    assert.equal(lines.length, 4);
    assert.deepEqual(
      lines.map((line) => lineRecord(line)["seq"]),
      [1, 1, 2, 3],
    );
    assert.deepEqual(
      lines.map((line) => lineRecord(line)["worktreeId"]),
      ["w-a", "w-b", "w-a", "w-a"],
    );
    assert.equal(lineRecord(lines[3] ?? "")["cause"], "retry");

    const context = readLoopContext(stateDir, "g1");
    assert.deepEqual(context.worktrees, { "w-a": "running", "w-b": "running" });
    assert.equal(context.lastSeq, 3);
    assert.equal(context.root, "progressing");

    // The log file is owner-only, like the audit log.
    assert.equal(statSync(eventsFile(stateDir, "g1")).mode & 0o777, 0o600);
  },
);

void test(
  "an illegal transition is rejected with zero bytes written",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    // completed is terminal; failed retries only through queued.
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g9", { worktreeId: "w-a", from: "completed", to: "running" }),
    );
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g9", { worktreeId: "w-a", from: "failed", to: "running" }),
    );
    assertSchemaInvalid(() => appendEvent(stateDir, "g9", illegalInput("w-a", "bogus", "running")));
    assertSchemaInvalid(() => appendEvent(stateDir, "g9", illegalInput("w-a", "queued", "bogus")));
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g9", { worktreeId: "w-a", from: "queued", to: "queued" }),
    );
    // Nothing was created: validation runs before any directory or file touch.
    assert.deepEqual(readdirSync(stateDir), []);

    // A rejected append after valid ones leaves the file byte-identical.
    appendEvent(stateDir, "g9", { worktreeId: "w-a", from: "queued", to: "running" });
    const before = statSync(eventsFile(stateDir, "g9")).size;
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g9", { worktreeId: "w-a", from: "running", to: "queued" }),
    );
    assert.equal(statSync(eventsFile(stateDir, "g9")).size, before);
  },
);

void test(
  "unsafe ids and causes are rejected with zero bytes written",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "../evil", { worktreeId: "w-a", from: "queued", to: "running" }),
    );
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g1", { worktreeId: "w/a", from: "queued", to: "running" }),
    );
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g1", { worktreeId: "", from: "queued", to: "running" }),
    );
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g1", { worktreeId: "w-a", from: "queued", to: "running", cause: "" }),
    );
    assertSchemaInvalid(() =>
      appendEvent(stateDir, "g1", {
        worktreeId: "w-a",
        from: "queued",
        to: "running",
        cause: "x".repeat(1025),
      }),
    );
    assertSchemaInvalid(() => readLoopContext(stateDir, "../evil"));
    assert.deepEqual(readdirSync(stateDir), []);
  },
);

void test(
  "a missing log reads as the valid empty loop context and writes nothing",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    assert.deepEqual(readLoopContext(stateDir, "never-written"), {
      graphId: "never-written",
      root: "idle",
      worktrees: {},
      lastSeq: 0,
    });
    assert.deepEqual(readdirSync(stateDir), []);
  },
);

void test(
  "the read model derives progressing for active worktrees",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    appendEvent(stateDir, "g2", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(stateDir, "g2", { worktreeId: "w-b", from: "queued", to: "paused" });
    appendEvent(stateDir, "g2", { worktreeId: "w-b", from: "paused", to: "running" });
    const context = readLoopContext(stateDir, "g2");
    assert.equal(context.root, "progressing");
    assert.deepEqual(context.worktrees, { "w-a": "running", "w-b": "running" });
    assert.equal(context.lastSeq, 2);
  },
);

void test(
  "the read model derives conflicted when any worktree is conflicted",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    appendEvent(stateDir, "g3", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(stateDir, "g3", { worktreeId: "w-b", from: "queued", to: "running" });
    appendEvent(stateDir, "g3", { worktreeId: "w-a", from: "running", to: "conflicted" });
    const context = readLoopContext(stateDir, "g3");
    assert.equal(context.root, "conflicted");
    assert.deepEqual(context.worktrees, { "w-a": "conflicted", "w-b": "running" });
    assert.equal(context.lastSeq, 2);
  },
);

void test(
  "the read model derives reconciled only when every worktree completed",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    appendEvent(stateDir, "g4", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(stateDir, "g4", { worktreeId: "w-b", from: "queued", to: "running" });
    appendEvent(stateDir, "g4", { worktreeId: "w-a", from: "running", to: "completed" });
    assert.equal(readLoopContext(stateDir, "g4").root, "progressing");
    appendEvent(stateDir, "g4", { worktreeId: "w-b", from: "running", to: "completed" });
    const context = readLoopContext(stateDir, "g4");
    assert.equal(context.root, "reconciled");
    assert.deepEqual(context.worktrees, { "w-a": "completed", "w-b": "completed" });
    assert.equal(context.lastSeq, 2);
  },
);

void test(
  "the read model derives degraded for a paused marker, never for failed",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    appendEvent(stateDir, "g5", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(stateDir, "g5", { worktreeId: "w-a", from: "running", to: "paused" });
    appendEvent(stateDir, "g5", { worktreeId: "w-b", from: "queued", to: "running" });
    appendEvent(stateDir, "g5", { worktreeId: "w-b", from: "running", to: "completed" });
    // A paused marker outranks completed work: the loop still needs attention.
    assert.equal(readLoopContext(stateDir, "g5").root, "degraded");

    const failedDir = makeState(t);
    appendEvent(failedDir, "g6", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(failedDir, "g6", { worktreeId: "w-a", from: "running", to: "failed" });
    // failed is per-worktree: it must not read as degraded.
    const failed = readLoopContext(failedDir, "g6");
    assert.equal(failed.root, "progressing");
    assert.deepEqual(failed.worktrees, { "w-a": "failed" });

    // A retry back through queued is still outstanding work, never idle.
    appendEvent(failedDir, "g6", { worktreeId: "w-a", from: "failed", to: "queued" });
    const queued = readLoopContext(failedDir, "g6");
    assert.equal(queued.root, "progressing");
    assert.deepEqual(queued.worktrees, { "w-a": "queued" });
    assert.equal(queued.lastSeq, 3);
  },
);

void test(
  "a torn tail line is ignored on read and repaired on the next append",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    appendEvent(stateDir, "g7", { worktreeId: "w-a", from: "queued", to: "running" });
    appendEvent(stateDir, "g7", { worktreeId: "w-a", from: "running", to: "waiting" });
    // Simulate a crash mid-append: bytes with no trailing newline.
    appendFileSync(eventsFile(stateDir, "g7"), '{"seq":3,"graphId":"g7","worktreeId":"w-a","fro');
    const torn = readLoopContext(stateDir, "g7");
    assert.deepEqual(torn.worktrees, { "w-a": "waiting" });
    assert.equal(torn.lastSeq, 2);

    // The next append prefixes a newline so the torn bytes stay one skippable
    // line, then assigns the seq the torn write never completed.
    const repaired = appendEvent(stateDir, "g7", { worktreeId: "w-a", from: "waiting", to: "running" });
    assert.equal(repaired.seq, 3);
    const context = readLoopContext(stateDir, "g7");
    assert.deepEqual(context.worktrees, { "w-a": "running" });
    assert.equal(context.lastSeq, 3);
    assert.equal(context.root, "progressing");
  },
);
