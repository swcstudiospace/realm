import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { CheckResult } from "../../src/doctor/checks.js";
import { eventSpoolFinding, withEventSpoolFinding } from "../../src/doctor/event-spool-check.js";
import { quotaCheck } from "../../src/doctor/quota-check.js";
import { SPOOL_FILE, createSpoolSink, eventsDirOf, writeSpoolHealth } from "../../src/events/spool.js";
import type { StateInventory } from "../../src/quotas/inventory.js";

type EventSpoolFinding = NonNullable<ReturnType<typeof eventSpoolFinding>>;

const DROP = "2026-12-19T10:00:00.000Z";
const LATER = "2026-12-19T10:05:00.000Z";

function newStateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-spool-doctor-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// A spool created by the real sink, so the permissions are the ones production produces.
function healthySpool(stateDir: string): string {
  const dir = eventsDirOf(stateDir);
  const sink = createSpoolSink({ dir });
  try {
    const result = sink.deliver({
      name: "realm.reap.completed",
      sessionId: "daemon",
      correlationId: "corr-1",
      ts: DROP,
      payload: {},
    });
    assert.equal(result.ok, true);
  } finally {
    sink.close();
  }
  return dir;
}

function emptyInventory(stateDir: string): () => Promise<StateInventory> {
  return () => Promise.resolve({ stateDir, sessions: [], stacks: {}, totalBytes: 0 });
}

void test("eventSpoolFinding: no events directory is no finding", (t) => {
  assert.equal(eventSpoolFinding(newStateDir(t)), undefined);
});

void test("eventSpoolFinding: a healthy spool written by the real sink is no finding", (t) => {
  const dir = newStateDir(t);
  healthySpool(dir);
  assert.equal(eventSpoolFinding(dir), undefined);
});

void test("eventSpoolFinding: a file or a link at the events path fails", (t) => {
  const asFile = newStateDir(t);
  writeFileSync(join(asFile, "events"), "occupied");
  const fileFinding = eventSpoolFinding(asFile);
  assert.equal(fileFinding?.status, "fail");
  assert.match(fileFinding.detail, /not a plain directory/);

  const asLink = newStateDir(t);
  mkdirSync(join(asLink, "elsewhere"));
  symlinkSync(join(asLink, "elsewhere"), join(asLink, "events"));
  assert.equal(eventSpoolFinding(asLink)?.status, "fail");
});

void test("eventSpoolFinding: a drop with no delivery since fails and names the category", (t) => {
  const dir = newStateDir(t);
  assert.equal(writeSpoolHealth(eventsDirOf(dir), { schema: 1, droppedTotal: 3, lastDropAt: DROP, lastDropCategory: "lock" }), true);
  const finding = eventSpoolFinding(dir);
  assert.equal(finding?.status, "fail");
  assert.match(finding.detail, /lock/);
  assert.match(finding.detail, /3 so far/);
  assert.notEqual(finding.fix, "");
});

void test("eventSpoolFinding: a delivery older than the last drop still fails", (t) => {
  const dir = newStateDir(t);
  writeSpoolHealth(eventsDirOf(dir), { schema: 1, droppedTotal: 1, lastDropAt: LATER, lastDropCategory: "write", lastOkAt: DROP });
  assert.equal(eventSpoolFinding(dir)?.status, "fail");
});

void test("eventSpoolFinding: a delivery at or after the last drop is no finding", (t) => {
  const later = newStateDir(t);
  writeSpoolHealth(eventsDirOf(later), { schema: 1, droppedTotal: 1, lastDropAt: DROP, lastDropCategory: "write", lastOkAt: LATER });
  assert.equal(eventSpoolFinding(later), undefined);
  const same = newStateDir(t);
  writeSpoolHealth(eventsDirOf(same), { schema: 1, droppedTotal: 1, lastDropAt: DROP, lastDropCategory: "write", lastOkAt: DROP });
  assert.equal(eventSpoolFinding(same), undefined);
});

void test("eventSpoolFinding: a directory or file open to other users warns", (t) => {
  const dirOpen = newStateDir(t);
  chmodSync(healthySpool(dirOpen), 0o755);
  const dirFinding = eventSpoolFinding(dirOpen);
  assert.equal(dirFinding?.status, "warn");
  assert.match(dirFinding.detail, /accessible/);

  const fileOpen = newStateDir(t);
  chmodSync(join(healthySpool(fileOpen), SPOOL_FILE), 0o644);
  const fileFinding = eventSpoolFinding(fileOpen);
  assert.equal(fileFinding?.status, "warn");
  assert.match(fileFinding.detail, /accessible/);
});

void test(
  "quotaCheck: an events directory that cannot be searched warns instead of rejecting",
  { skip: process.getuid?.() === 0 ? "root searches any directory" : false },
  async (t) => {
    const dir = newStateDir(t);
    const events = healthySpool(dir);
    chmodSync(events, 0o000);
    try {
      const result = await quotaCheck({ stateDir: dir, inventory: emptyInventory(dir) });
      assert.equal(result.status, "warn");
      assert.match(result.detail, /events directory cannot be inspected/);
    } finally {
      // The state directory removal cannot delete an unsearchable directory.
      chmodSync(events, 0o700);
    }
  },
);

const PASS: CheckResult = { id: "disk-quotas", status: "pass", detail: "state total: 0 B", fix: null };
const WARN_FINDING: EventSpoolFinding = { status: "warn", detail: "event spool: open", fix: "chmod it" };
const FAIL_FINDING: EventSpoolFinding = { status: "fail", detail: "event spool: dropping", fix: "free space" };

void test("withEventSpoolFinding: no finding returns the base unchanged", () => {
  assert.equal(withEventSpoolFinding(PASS, undefined), PASS);
});

void test("withEventSpoolFinding: a warn over a pass warns with the details joined and the finding's fix", () => {
  assert.deepEqual(withEventSpoolFinding(PASS, WARN_FINDING), {
    id: "disk-quotas",
    status: "warn",
    detail: "state total: 0 B; event spool: open",
    fix: "chmod it",
  });
});

void test("withEventSpoolFinding: the worse status wins and both fixes are kept", () => {
  const warned: CheckResult = { id: "disk-quotas", status: "warn", detail: "near cap", fix: "prune" };
  assert.deepEqual(withEventSpoolFinding(warned, FAIL_FINDING), {
    id: "disk-quotas",
    status: "fail",
    detail: "near cap; event spool: dropping",
    fix: "prune; free space",
  });
  const failed: CheckResult = { id: "disk-quotas", status: "fail", detail: "over cap", fix: "prune" };
  const folded = withEventSpoolFinding(failed, WARN_FINDING);
  assert.equal(folded.status, "fail");
  assert.equal(folded.fix, "prune; chmod it");
});

void test("quotaCheck: a failing spool fails the disk-quotas item and names the event spool", async (t) => {
  const dir = newStateDir(t);
  writeFileSync(join(dir, "events"), "occupied");
  const result = await quotaCheck({ stateDir: dir, inventory: emptyInventory(dir) });
  assert.equal(result.id, "disk-quotas");
  assert.equal(result.status, "fail");
  assert.match(result.detail, /event spool/);
  assert.match(result.detail, /state total/);
  assert.notEqual(result.fix, null);
});

void test("quotaCheck: with no spool the item keeps its pass shape", async (t) => {
  const dir = newStateDir(t);
  const result = await quotaCheck({ stateDir: dir, inventory: emptyInventory(dir) });
  assert.equal(result.id, "disk-quotas");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /^state total: /);
  assert.equal(result.detail.includes("event spool"), false);
});

void test("quotaCheck: a healthy spool leaves the item's text unchanged", async (t) => {
  const bare = newStateDir(t);
  const withSpool = newStateDir(t);
  healthySpool(withSpool);
  const expected = await quotaCheck({ stateDir: bare, inventory: emptyInventory(bare) });
  const actual = await quotaCheck({ stateDir: withSpool, inventory: emptyInventory(withSpool) });
  assert.deepEqual(actual, expected);
});
