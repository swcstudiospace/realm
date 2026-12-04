// Phase 64 U5: the audit layer keeps the join key contract. Admission and
// result lines share the caller's id; an id redaction would rewrite is stored
// hashed so the pair still joins; upId, host and kid are written only when
// supplied-and-valid, and anything else is refused with nothing written.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { appendAudit } from "../../src/audit/log.js";

const SESSION = "sess-log-corr";

function stateDirOf(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-log-corr-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

function auditFile(stateDir: string): string {
  return join(stateDir, "audit", `${SESSION}.jsonl`);
}

function readLines(stateDir: string): Record<string, unknown>[] {
  return readFileSync(auditFile(stateDir), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("U5: admission and result share the caller id", (t) => {
  const stateDir = stateDirOf(t);
  appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok", phase: "admission", correlationId: "log-1" });
  appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok", phase: "result", correlationId: "log-1" });
  const lines = readLines(stateDir);
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.map((line) => line["correlationId"]),
    ["log-1", "log-1"],
  );
});

void test("U5: an id redaction would rewrite is stored hashed on both lines", (t) => {
  const stateDir = stateDirOf(t);
  const secretShaped = "sk-abcdefghijklmnopqrst";
  appendAudit(stateDir, {
    sessionId: SESSION,
    tool: "write",
    outcome: "ok",
    phase: "admission",
    path: "a.txt",
    correlationId: secretShaped,
  });
  appendAudit(stateDir, {
    sessionId: SESSION,
    tool: "write",
    outcome: "ok",
    phase: "result",
    path: "a.txt",
    correlationId: secretShaped,
  });
  const expected = createHash("sha256").update(secretShaped, "utf8").digest("hex");
  const lines = readLines(stateDir);
  assert.deepEqual(
    lines.map((line) => line["correlationId"]),
    [expected, expected],
  );
});

void test("U5: a malformed correlation id is refused with nothing written", (t) => {
  const stateDir = stateDirOf(t);
  assert.throws(
    () => {
      appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok", phase: "admission", correlationId: "not valid!!" });
    },
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(existsSync(auditFile(stateDir)), false);
});

void test("U5: upId, host and kid are written only when valid", (t) => {
  const stateDir = stateDirOf(t);
  appendAudit(stateDir, {
    sessionId: SESSION,
    tool: "status",
    outcome: "ok",
    phase: "admission",
    correlationId: "log-2",
    upId: "up-1",
    host: "claude",
    kid: "k1",
  });
  const lines = readLines(stateDir);
  const first = lines[0];
  assert.ok(first);
  assert.equal(first["upId"], "up-1");
  assert.equal(first["host"], "claude");
  assert.equal(first["kid"], "k1");
});

void test("U5: an invalid upId, host or kid is refused with nothing further written", (t) => {
  const stateDir = stateDirOf(t);
  appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok", phase: "admission", correlationId: "log-3" });
  for (const extra of [{ upId: "bad up!!" }, { host: "Claude" }, { kid: "K 1" }] as const) {
    assert.throws(
      () => {
        appendAudit(stateDir, { sessionId: SESSION, tool: "status", outcome: "ok", phase: "result", correlationId: "log-3", ...extra });
      },
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      JSON.stringify(extra),
    );
  }
  assert.equal(readLines(stateDir).length, 1);
});
