// The break-glass store (Realm 20, E20): records round-trip through a 0600 file in a 0700 directory, and a file that does not
// parse is SCHEMA_INVALID so the caller fails closed.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BreakGlassRecord } from "../../src/core/break-glass.js";
import { breakGlassDirOf, breakGlassFileOf } from "../../src/session/paths.js";
import { BreakGlassStore } from "../../src/session/break-glass-store.js";

const SESSION = "p0123456789ab";

function stateDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-store-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const PENDING: BreakGlassRecord = {
  id: "bg-0123456789ab",
  sessionId: SESSION,
  kind: "egress",
  grant: "registry.npmjs.org:443",
  reason: "fetch the lockfile",
  requestedTtlSeconds: 600,
  requestedAt: "2026-12-19T10:00:00.000Z",
  requestedBy: 1000,
  status: "pending",
};

const ACTIVE: BreakGlassRecord = {
  ...PENDING,
  id: "bg-ba9876543210",
  kind: "path",
  grant: "/srv/shared",
  status: "active",
  approvedAt: "2026-12-19T10:01:00.000Z",
  approvedBy: 1000,
  ttlSeconds: 300,
  expiresAt: "2026-12-19T10:06:00.000Z",
};

function refuses(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof Error && "code" in error && error.code === "SCHEMA_INVALID");
}

void test("E20: a session with no file has no records and no session is listed", (t) => {
  const store = new BreakGlassStore(stateDir(t));
  assert.deepEqual(store.load(SESSION), []);
  assert.deepEqual(store.sessions(), []);
});

void test("E20: records round-trip in order through a 0600 file in a 0700 directory", (t) => {
  const dir = stateDir(t);
  const store = new BreakGlassStore(dir);
  store.save(SESSION, [PENDING, ACTIVE]);
  assert.deepEqual(store.load(SESSION), [PENDING, ACTIVE]);
  assert.deepEqual(store.sessions(), [SESSION]);
  assert.equal(statSync(breakGlassDirOf(dir)).mode & 0o777, 0o700);
  assert.equal(statSync(breakGlassFileOf(dir, SESSION)).mode & 0o777, 0o600);
  store.save(SESSION, [ACTIVE]);
  assert.deepEqual(store.load(SESSION), [ACTIVE], "a save replaces the session's records");
});

void test("E20: a file that is not a valid store is SCHEMA_INVALID, never a partial read", (t) => {
  const dir = stateDir(t);
  const store = new BreakGlassStore(dir);
  store.save(SESSION, [ACTIVE]);
  const file = breakGlassFileOf(dir, SESSION);
  const good = readFileSync(file, "utf8");
  const mutations: readonly string[] = [
    "not json",
    JSON.stringify({ version: 2, sessionId: SESSION, records: [] }),
    JSON.stringify({ version: 1, sessionId: "pffffffffffff", records: [] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [], extra: true }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, extra: 1 }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, id: "bg-short" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, sessionId: "pffffffffffff" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, status: "approved" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, kind: "egress" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, grant: "/srv/../etc" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, requestedBy: -1 }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, requestedAt: "yesterday" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, expiresAt: undefined }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...ACTIVE, approvedBy: undefined }] }),
  ];
  for (const text of mutations) {
    writeFileSync(file, text);
    refuses(() => store.load(SESSION));
  }
  writeFileSync(file, good);
  assert.deepEqual(store.load(SESSION), [ACTIVE]);
});

void test("E20: a session id outside the safe set names no file", (t) => {
  const store = new BreakGlassStore(stateDir(t));
  refuses(() => store.load("../escape"));
  refuses(() => {
    store.save("../escape", []);
  });
});

void test("E20: only well-named files of the directory are sessions", (t) => {
  const dir = stateDir(t);
  const store = new BreakGlassStore(dir);
  store.save("pbbbbbbbbbbbb", []);
  store.save(SESSION, []);
  mkdirSync(join(breakGlassDirOf(dir), "nested.json"));
  writeFileSync(join(breakGlassDirOf(dir), "stray.txt"), "x");
  writeFileSync(join(breakGlassDirOf(dir), ".hidden.json"), "x");
  assert.deepEqual(store.sessions(), [SESSION, "pbbbbbbbbbbbb"].sort());
});
