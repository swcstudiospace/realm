import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { EventDraft, EventEnvelope } from "../../src/events/envelope.js";
import type { SinkResult } from "../../src/events/sink.js";
import {
  HEALTH_FILE,
  SEQ_FILE,
  SPOOL_FILE,
  SPOOL_ROTATED_FILE,
  createSpoolSink,
  readSpool,
  readSpoolHealth,
  writeSpoolHealth,
} from "../../src/events/spool.js";

const TS = "2026-12-19T10:00:00.000Z";

// A fresh state root removed after the test; the spool directory is <root>/events, created by the first delivery.
function spoolDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "realm-spool-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return join(root, "events");
}

function draft(sessionId = "session-a", payload: Readonly<Record<string, unknown>> = { n: 1 }): EventDraft {
  return { name: "realm.reap.completed", sessionId, correlationId: "corr-1", ts: TS, payload };
}

function delivered(result: SinkResult): EventEnvelope {
  if (!result.ok) {
    throw new Error(`delivery failed: ${result.category}`);
  }
  return result.envelope;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function sizeOf(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

void test("spool: the first delivery creates the directory 0700 and the files 0600", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  const envelope = delivered(sink.deliver(draft()));
  assert.equal(envelope.seq, 1);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(join(dir, SPOOL_FILE)), 0o600);
  assert.equal(mode(join(dir, SEQ_FILE)), 0o600);
  assert.equal(existsSync(join(dir, ".lock")), false);
});

void test("spool: the sequence is monotonic per session and independent across sessions", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  const seqs = [
    delivered(sink.deliver(draft("session-a"))).seq,
    delivered(sink.deliver(draft("session-a"))).seq,
    delivered(sink.deliver(draft("session-b"))).seq,
    delivered(sink.deliver(draft("session-a"))).seq,
    delivered(sink.deliver(draft("session-b"))).seq,
  ];
  assert.deepEqual(seqs, [1, 2, 1, 3, 2]);
  const reading = readSpool(dir);
  assert.deepEqual(
    reading.events.map((event) => `${event.sessionId}#${String(event.seq)}`),
    ["session-a#1", "session-a#2", "session-b#1", "session-a#3", "session-b#2"],
  );
  assert.equal(reading.invalid, 0);
  assert.equal(reading.unsupported, 0);
});

void test("spool: the sequence survives a restart", (t) => {
  const dir = spoolDir(t);
  const first = createSpoolSink({ dir });
  delivered(first.deliver(draft()));
  delivered(first.deliver(draft()));
  first.close();
  const second = createSpoolSink({ dir });
  t.after(() => {
    second.close();
  });
  assert.equal(delivered(second.deliver(draft())).seq, 3);
  assert.deepEqual(readSpool(dir).events.map((event) => event.seq), [1, 2, 3]);
});

void test("spool: a missing seq.json is rebuilt from the retained spool", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  delivered(sink.deliver(draft("session-a")));
  delivered(sink.deliver(draft("session-a")));
  delivered(sink.deliver(draft("session-b")));
  rmSync(join(dir, SEQ_FILE));
  assert.equal(delivered(sink.deliver(draft("session-a"))).seq, 3);
  assert.equal(delivered(sink.deliver(draft("session-b"))).seq, 2);
});

void test("spool: a corrupt seq.json is rebuilt from the retained spool", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  delivered(sink.deliver(draft()));
  delivered(sink.deliver(draft()));
  writeFileSync(join(dir, SEQ_FILE), "{not json");
  assert.equal(delivered(sink.deliver(draft())).seq, 3);
  writeFileSync(join(dir, SEQ_FILE), JSON.stringify({ "session-a": -4 }));
  assert.equal(delivered(sink.deliver(draft())).seq, 4);
  writeFileSync(join(dir, SEQ_FILE), JSON.stringify([1, 2]));
  assert.equal(delivered(sink.deliver(draft())).seq, 5);
});

void test("spool: rotation keeps both files within the cap, leaves only the two files, and keeps the newest events", (t) => {
  const dir = spoolDir(t);
  const cap = 32_768;
  const sink = createSpoolSink({ dir, maxBytes: cap });
  t.after(() => {
    sink.close();
  });
  const allowed = new Set([SPOOL_FILE, SPOOL_ROTATED_FILE, SEQ_FILE]);
  const total = 40;
  for (let index = 1; index <= total; index += 1) {
    const envelope = delivered(sink.deliver(draft("session-a", { index, blob: "x".repeat(2000) })));
    assert.equal(envelope.seq, index);
    const retained = sizeOf(join(dir, SPOOL_FILE)) + sizeOf(join(dir, SPOOL_ROTATED_FILE));
    assert.ok(retained <= cap, `retained ${String(retained)} bytes after event ${String(index)}`);
    for (const name of readdirSync(dir)) {
      assert.ok(allowed.has(name), `unexpected file ${name}`);
    }
  }
  assert.equal(existsSync(join(dir, SPOOL_ROTATED_FILE)), true, "the spool rotated");
  const seqs = readSpool(dir).events.map((event) => event.seq);
  assert.ok(seqs.length > 0 && seqs.length < total, "older events were dropped by rotation");
  assert.equal(seqs[seqs.length - 1], total);
  assert.deepEqual(
    seqs,
    Array.from({ length: seqs.length }, (_, offset) => total - seqs.length + 1 + offset),
    "the retained events are the newest ones, contiguous",
  );
  // A lost seq.json is rebuilt from both files, so the sequence still continues.
  rmSync(join(dir, SEQ_FILE));
  assert.equal(delivered(sink.deliver(draft("session-a"))).seq, total + 1);
});

void test("spool: a delivery after a torn tail starts on its own line and the torn line is only counted", (t) => {
  const dir = spoolDir(t);
  const first = createSpoolSink({ dir });
  delivered(first.deliver(draft()));
  first.close();
  appendFileSync(join(dir, SPOOL_FILE), '{"schemaVersion":1,"eventId":"evt_');
  const second = createSpoolSink({ dir });
  t.after(() => {
    second.close();
  });
  delivered(second.deliver(draft()));
  const reading = readSpool(dir);
  assert.deepEqual(reading.events.map((event) => event.seq), [1, 2]);
  assert.equal(reading.invalid, 1);
});

void test("readSpool: sinceSeq and sessionId filter the retained events", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  for (let index = 0; index < 3; index += 1) {
    delivered(sink.deliver(draft("session-a")));
  }
  for (let index = 0; index < 2; index += 1) {
    delivered(sink.deliver(draft("session-b")));
  }
  const label = (events: readonly EventEnvelope[]): string[] => events.map((event) => `${event.sessionId}#${String(event.seq)}`);
  assert.deepEqual(label(readSpool(dir, { sinceSeq: 1 }).events), ["session-a#2", "session-a#3", "session-b#2"]);
  assert.deepEqual(label(readSpool(dir, { sinceSeq: 3 }).events), []);
  assert.deepEqual(label(readSpool(dir, { sessionId: "session-b" }).events), ["session-b#1", "session-b#2"]);
  assert.deepEqual(label(readSpool(dir, { sessionId: "session-a", sinceSeq: 2 }).events), ["session-a#3"]);
  assert.deepEqual(label(readSpool(dir, { sessionId: "session-c" }).events), []);
});

void test("readSpool: a line appended twice is returned once, and torn and newer-schema lines are counted", (t) => {
  const dir = spoolDir(t);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  delivered(sink.deliver(draft()));
  const live = join(dir, SPOOL_FILE);
  const line = readFileSync(live, "utf8").trimEnd();
  appendFileSync(live, `${line}\n`);
  appendFileSync(live, `${line.slice(0, 40)}\n`);
  appendFileSync(live, `${JSON.stringify({ schemaVersion: 2, anything: true })}\n`);
  appendFileSync(live, "not json at all\n\n");
  const reading = readSpool(dir);
  assert.equal(reading.events.length, 1);
  assert.equal(reading.events[0]?.seq, 1);
  assert.equal(reading.invalid, 2);
  assert.equal(reading.unsupported, 1);
});

void test("readSpool: a missing directory is an empty reading", (t) => {
  const dir = spoolDir(t);
  assert.deepEqual(readSpool(dir), { events: [], unsupported: 0, invalid: 0 });
});

void test("spool: a stale lock directory is taken over", (t) => {
  const dir = spoolDir(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, ".lock");
  mkdirSync(lock);
  const past = new Date(Date.now() - 60_000);
  utimesSync(lock, past, past);
  const sink = createSpoolSink({ dir, lockStaleMs: 1_000, lockWaitMs: 500 });
  t.after(() => {
    sink.close();
  });
  assert.equal(delivered(sink.deliver(draft())).seq, 1);
  assert.equal(existsSync(lock), false);
});

void test("spool: a fresh lock held by another process fails the delivery with the lock category and is left alone", (t) => {
  const dir = spoolDir(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, ".lock");
  mkdirSync(lock);
  const sink = createSpoolSink({ dir, lockWaitMs: 10, lockStaleMs: 600_000 });
  t.after(() => {
    sink.close();
  });
  assert.deepEqual(sink.deliver(draft()), { ok: false, category: "lock" });
  assert.equal(existsSync(lock), true, "the other holder's lock is not removed");
  assert.equal(sizeOf(join(dir, SPOOL_FILE)), 0);
  rmSync(lock, { recursive: true });
  assert.equal(delivered(sink.deliver(draft())).seq, 1);
});

void test("spool: a regular file where the events directory belongs fails with the dir category and never throws", (t) => {
  const dir = spoolDir(t);
  mkdirSync(join(dir, ".."), { recursive: true });
  writeFileSync(dir, "occupied");
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  assert.deepEqual(sink.deliver(draft()), { ok: false, category: "dir" });
  assert.deepEqual(sink.deliver(draft()), { ok: false, category: "dir" });
  assert.equal(readFileSync(dir, "utf8"), "occupied");
});

void test("spool: a symlink where the events directory belongs is refused with the dir category", (t) => {
  const dir = spoolDir(t);
  const elsewhere = join(dir, "..", "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  symlinkSync(elsewhere, dir);
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  assert.deepEqual(sink.deliver(draft()), { ok: false, category: "dir" });
  assert.deepEqual(readdirSync(elsewhere), []);
});

void test("spool health: a record round trips through write and read", (t) => {
  const dir = spoolDir(t);
  assert.equal(readSpoolHealth(dir), undefined);
  const health = {
    schema: 1,
    droppedTotal: 2,
    lastDropAt: "2026-12-19T10:00:00.000Z",
    lastDropCategory: "lock",
    lastOkAt: "2026-12-19T10:05:00.000Z",
  } as const;
  assert.equal(writeSpoolHealth(dir, health), true);
  assert.deepEqual(readSpoolHealth(dir), health);
  assert.equal(mode(join(dir, HEALTH_FILE)), 0o600);
  assert.equal(writeSpoolHealth(dir, { schema: 1, droppedTotal: 3 }), true);
  assert.deepEqual(readSpoolHealth(dir), { schema: 1, droppedTotal: 3 });
});

void test("spool health: garbage is rejected and an unknown category is dropped", (t) => {
  const dir = spoolDir(t);
  mkdirSync(dir, { recursive: true });
  const health = join(dir, HEALTH_FILE);
  for (const garbage of [
    "not json",
    "",
    "[]",
    "null",
    JSON.stringify({ schema: 2, droppedTotal: 1 }),
    JSON.stringify({ schema: 1 }),
    JSON.stringify({ schema: 1, droppedTotal: -1 }),
    JSON.stringify({ schema: 1, droppedTotal: 1.5 }),
    JSON.stringify({ schema: 1, droppedTotal: "1" }),
  ]) {
    writeFileSync(health, garbage);
    assert.equal(readSpoolHealth(dir), undefined, `accepted ${garbage}`);
  }
  writeFileSync(health, JSON.stringify({ schema: 1, droppedTotal: 1, lastDropCategory: "weird", lastDropAt: 7 }));
  assert.deepEqual(readSpoolHealth(dir), { schema: 1, droppedTotal: 1 });
});

void test("spool health: writing under a path that is a file reports false instead of throwing", (t) => {
  const dir = spoolDir(t);
  mkdirSync(join(dir, ".."), { recursive: true });
  writeFileSync(dir, "occupied");
  assert.equal(writeSpoolHealth(dir, { schema: 1, droppedTotal: 1 }), false);
});
