// refusalReply tests (Phase 90): the daemon-side reply builder forwards a refusal detail only when it is a
// bounded printable-ASCII string, so the admission counts reach the operator without letting arbitrary text
// cross the control socket.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { refusalReply, sessionQuotaUsage } from "../../src/daemon/seams.js";
import type { DirEntry, FileStat, FsSeams } from "../../src/quotas/inventory.js";

class DetailedRefusal extends RealmError {
  readonly detail: string;

  constructor(detail: string) {
    super("POLICY_DENIED");
    this.detail = detail;
    this.message = `${this.reason} ${detail}`;
  }
}

void test("refusalReply carries a valid detail beside the catalogue code", () => {
  const reply = refusalReply(1, new DetailedRefusal("(2 of 2 sandboxes active)"));
  assert.deepEqual(reply, { id: 1, error: { code: "POLICY_DENIED", detail: "(2 of 2 sandboxes active)" } });
});

void test("refusalReply omits an invalid detail and keeps the code (fail-safe)", () => {
  for (const detail of ["line\nbreak", "x".repeat(201), ""]) {
    const reply = refusalReply(2, new DetailedRefusal(detail));
    assert.deepEqual(reply, { id: 2, error: { code: "POLICY_DENIED" } });
    assert.equal(Object.hasOwn(reply.error, "detail"), false);
  }
  const nonString = makeRealmError("POLICY_DENIED");
  Object.defineProperty(nonString, "detail", { value: 7, enumerable: true });
  assert.deepEqual(refusalReply(3, nonString), { id: 3, error: { code: "POLICY_DENIED" } });
  const plain = new Error("boom");
  Object.defineProperty(plain, "detail", { value: "(2 of 2 sandboxes active)", enumerable: true });
  assert.deepEqual(refusalReply(4, plain), { id: 4, error: { code: "INTERNAL_ERROR" } });
});

void test("refusalReply carries causeCode and detail together", () => {
  const refused = makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN");
  Object.defineProperty(refused, "detail", { value: "(1 of 1 sandboxes active)", enumerable: true });
  assert.deepEqual(refusalReply(5, refused), {
    id: 5,
    error: { code: "OPENSHELL_START_FAILED", causeCode: "PODMAN_MACHINE_DOWN", detail: "(1 of 1 sandboxes active)" },
  });
});

// Status usage walk (SPE-51270): the status reply must never wait on the usage walk. The
// seams below serve one checkpoint of 100 bytes; a gate promise holds the walk open at the
// session directory listing so a test can watch a caller return while the walk is still
// running. nowMs is the function's own parameter, so the cooldown is driven by the test.

interface UsageGate {
  current: Promise<void> | null;
}

function usageSeams(root: string, sessionId: string, gate: UsageGate, reads: { sessionDir: number }): FsSeams {
  const sessionDir = join(root, "checkpoints", sessionId);
  const cpDir = join(sessionDir, "cp1");
  const entries = new Map<string, readonly DirEntry[]>([
    [sessionDir, [{ name: "cp1", isDirectory: true }]],
    [
      cpDir,
      [
        { name: "manifest.json", isDirectory: false },
        { name: "data.bin", isDirectory: false },
      ],
    ],
  ]);
  const stats = new Map<string, FileStat>([
    [join(cpDir, "manifest.json"), { bytes: 10, mtimeMs: 1_000 }],
    [join(cpDir, "data.bin"), { bytes: 90, mtimeMs: 1_000 }],
    [cpDir, { bytes: 0, mtimeMs: 1_000 }],
  ]);
  return {
    readdir: async (dir) => {
      if (dir === sessionDir) {
        reads.sessionDir += 1;
        if (gate.current !== null) {
          await gate.current;
        }
      }
      return entries.get(dir) ?? [];
    },
    stat: (path) => Promise.resolve(stats.get(path)),
    removeDir: () => Promise.resolve(),
  };
}

function requireUsage(usage: Awaited<ReturnType<typeof sessionQuotaUsage>>): NonNullable<Awaited<ReturnType<typeof sessionQuotaUsage>>> {
  if (usage === undefined) {
    throw new Error("expected the status usage to be served");
  }
  return usage;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    promise,
    release: () => {
      release?.();
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

void test("SPE-51270: a status caller never waits on the usage walk, and the completed walk serves the next caller", async () => {
  const gate = deferred();
  const gateRef: UsageGate = { current: gate.promise };
  const reads = { sessionDir: 0 };
  const seams = usageSeams("/state-wait", "sess-walk", gateRef, reads);
  // The walk is gated open: this call must return (with no usage) while the walk is still
  // running. If the caller waited on the walk, this await would never resolve.
  const first = await sessionQuotaUsage("/state-wait", {}, "sess-walk", 1_000_000, seams);
  assert.equal(first, undefined, "no completed walk exists yet, so usage is omitted");
  gate.release();
  gateRef.current = null;
  await settle();
  const second = await sessionQuotaUsage("/state-wait", {}, "sess-walk", 1_001_000, seams);
  assert.equal(requireUsage(second).checkpoints, 1);
  assert.equal(requireUsage(second).checkpointBytes, 100);
});

void test("SPE-51270: an in-flight walk is never replaced, however old it is", async () => {
  const gate = deferred();
  const gateRef: UsageGate = { current: gate.promise };
  const reads = { sessionDir: 0 };
  const seams = usageSeams("/state-flight", "sess-walk", gateRef, reads);
  const first = await sessionQuotaUsage("/state-flight", {}, "sess-walk", 1_000_000, seams);
  assert.equal(first, undefined);
  assert.equal(reads.sessionDir, 2, "one walk reads the session directory twice (records and bytes)");
  // Past the cooldown, with the first walk still in flight: no second walk may start.
  const second = await sessionQuotaUsage("/state-flight", {}, "sess-walk", 1_120_000, seams);
  assert.equal(second, undefined, "still no completed walk to serve");
  assert.equal(reads.sessionDir, 2, "the in-flight walk was not replaced");
  gate.release();
  gateRef.current = null;
  await settle();
  const third = await sessionQuotaUsage("/state-flight", {}, "sess-walk", 1_030_000, seams);
  assert.equal(requireUsage(third).checkpointBytes, 100);
  assert.equal(reads.sessionDir, 2, "the completed walk is served from the entry, not re-walked");
});

void test("SPE-51270: a caller whose refresh walk is slow is served the last completed walk", async () => {
  const gateRef: UsageGate = { current: null };
  const reads = { sessionDir: 0 };
  const seams = usageSeams("/state-fallback", "sess-walk", gateRef, reads);
  const first = await sessionQuotaUsage("/state-fallback", {}, "sess-walk", 1_000_000, seams);
  assert.equal(requireUsage(first).checkpointBytes, 100);
  assert.equal(reads.sessionDir, 2);
  // Past the cooldown a refresh walk starts; gate it open. The caller must be served the
  // previous walk's result instead of waiting or omitting.
  const gate = deferred();
  gateRef.current = gate.promise;
  const second = await sessionQuotaUsage("/state-fallback", {}, "sess-walk", 1_120_000, seams);
  assert.equal(requireUsage(second).checkpoints, 1, "the last completed walk serves the caller");
  assert.equal(requireUsage(second).checkpointBytes, 100);
  assert.equal(reads.sessionDir, 4, "the refresh walk did start — it is the wait that changed");
  gate.release();
  gateRef.current = null;
  await settle();
});
