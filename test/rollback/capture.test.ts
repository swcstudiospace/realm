import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LockTable } from "../../src/fs/locks.js";
import { bindRoot } from "../../src/fs/root.js";
import { readPreImage, readPreImageBytes } from "../../src/rollback/store.js";
import { writeWorkspaceFile, type PreWriteObservation } from "../../src/tools/workspace.js";
import { makeHarness, SESSION } from "../support/fake-tools.js";

function directDeps(ws: string, preWrite?: (observation: PreWriteObservation) => void) {
  return {
    sessionId: SESSION,
    boundRoot: bindRoot(ws),
    locks: new LockTable(),
    credentialAllow: [] as readonly string[],
    audit: () => {},
    mutationGate: () => ({ outcome: "proceed" }) as const,
    ...(preWrite === undefined ? {} : { preWrite }),
  };
}

void test("Rollback: a throwing hook never fails the write", (t) => {
  const h = makeHarness(t);
  writeFileSync(join(h.ws, "doc.txt"), "before", "utf8");
  const outcome = writeWorkspaceFile(
    directDeps(h.ws, () => {
      throw new Error("hook defect");
    }),
    { path: "doc.txt", content: "after" },
  );
  assert.equal(outcome.bytes, 5);
  assert.equal(readFileSync(join(h.ws, "doc.txt"), "utf8"), "after");
});

void test("Rollback: a directory target records tooLarge before the write fails", (t) => {
  const h = makeHarness(t);
  mkdirSync(join(h.ws, "targetdir"));
  const seen: PreWriteObservation[] = [];
  assert.throws(
    () => writeWorkspaceFile(directDeps(h.ws, (observation) => seen.push(observation)), { path: "targetdir", content: "x" }),
  );
  assert.equal(seen.length, 1);
  const [first] = seen;
  assert.ok(first);
  assert.equal(first.existed, true);
  assert.equal(first.tooLarge, true);
  assert.equal(first.preImage, null);
});

function admissionIds(harness: { stateDir: string }): string[] {
  const auditFile = join(harness.stateDir, "audit", `${SESSION}.jsonl`);
  return readFileSync(auditFile, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { correlationId?: unknown; phase?: unknown })
    .filter((line) => line.phase === "admission")
    .map((line) => line.correlationId)
    .filter((id): id is string => typeof id === "string");
}

void test("Rollback: an admitted write captures its pre-image under the call id", async (t) => {
  const h = makeHarness(t);
  writeFileSync(join(h.ws, "doc.txt"), "before", "utf8");
  const outcome = await h.dispatcher.call({ write: { path: "doc.txt", content: "after" } });
  assert.equal(outcome.outcome, "done");
  const ids = admissionIds(h);
  assert.ok(ids.length >= 1);
  const last = ids[ids.length - 1] as string;
  const record = readPreImage(h.stateDir, SESSION, last);
  assert.ok(record);
  assert.equal(record.path, "doc.txt");
  assert.equal(record.existed, true);
  assert.equal(record.status, "stored");
  assert.deepEqual(readPreImageBytes(h.stateDir, SESSION, last), Buffer.from("before"));
});

void test("Rollback: a write that creates its file captures a created record", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ write: { path: "new.txt", content: "hello" } });
  assert.equal(outcome.outcome, "done");
  assert.equal(readFileSync(join(h.ws, "new.txt"), "utf8"), "hello");
  const ids = admissionIds(h);
  const last = ids[ids.length - 1] as string;
  const created = readPreImage(h.stateDir, SESSION, last);
  assert.ok(created);
  assert.equal(created.status, "created");
});
