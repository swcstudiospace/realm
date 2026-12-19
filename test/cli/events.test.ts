import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { runEventsCommand } from "../../src/cli/events.js";
import { ERROR_CATALOGUE, type ErrorCode } from "../../src/core/errors.js";
import { parseEventLine, type EventDraft, type EventEnvelope } from "../../src/events/envelope.js";
import { SPOOL_FILE, createSpoolSink, eventsDirOf } from "../../src/events/spool.js";

const T1 = "2026-12-19T10:00:01.000Z";
const T2 = "2026-12-19T10:00:02.000Z";
const T3 = "2026-12-19T10:00:03.000Z";

function newStateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-events-cli-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function draft(name: EventDraft["name"], sessionId: string, ts: string, n: number): EventDraft {
  return { name, sessionId, correlationId: `corr-${String(n)}`, ts, payload: { n } };
}

// Three events in append order: session-1 #1, session-2 #1, session-1 #2.
function seed(stateDir: string): readonly EventEnvelope[] {
  const sink = createSpoolSink({ dir: eventsDirOf(stateDir) });
  try {
    return [
      draft("realm.reap.completed", "session-1", T1, 1),
      draft("realm.reconcile.completed", "session-2", T2, 2),
      draft("realm.reap.completed", "session-1", T3, 3),
    ].map((entry) => {
      const result = sink.deliver(entry);
      if (!result.ok) {
        throw new Error(`seeding failed: ${result.category}`);
      }
      return result.envelope;
    });
  } finally {
    sink.close();
  }
}

const HUMAN = {
  s1n1: `${T1} session-1 #1 realm.reap.completed {"n":1}`,
  s2n1: `${T2} session-2 #1 realm.reconcile.completed {"n":2}`,
  s1n2: `${T3} session-1 #2 realm.reap.completed {"n":3}`,
};

function run(words: readonly string[], stateDir: string): ReturnType<typeof runEventsCommand> {
  return runEventsCommand(words, () => ({ stateDir }));
}

void test("events tail: prints every retained event oldest first in the human format", (t) => {
  const dir = newStateDir(t);
  seed(dir);
  const result = run(["tail"], dir);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, `${HUMAN.s1n1}\n${HUMAN.s2n1}\n${HUMAN.s1n2}\n`);
});

void test("events tail --json: one parseable envelope per line, exactly as spooled", (t) => {
  const dir = newStateDir(t);
  const envelopes = seed(dir);
  const result = run(["tail", "--json"], dir);
  assert.equal(result.exitCode, 0);
  const lines = result.stdout.split("\n");
  assert.equal(lines.pop(), "", "the output ends with a newline");
  assert.equal(lines.length, 3);
  const parsed = lines.map((line) => {
    const entry = parseEventLine(line);
    assert.equal(entry.kind, "event");
    return entry.envelope;
  });
  assert.deepEqual(parsed, [...envelopes]);
});

void test("events tail --since: only events with a later seq", (t) => {
  const dir = newStateDir(t);
  seed(dir);
  assert.equal(run(["tail", "--since", "1"], dir).stdout, `${HUMAN.s1n2}\n`);
  assert.equal(run(["tail", "--since", "0"], dir).stdout, `${HUMAN.s1n1}\n${HUMAN.s2n1}\n${HUMAN.s1n2}\n`);
  const none = run(["tail", "--since", "2"], dir);
  assert.equal(none.exitCode, 0);
  assert.equal(none.stdout, "");
});

void test("events tail --session: only that session, and combined with --since", (t) => {
  const dir = newStateDir(t);
  seed(dir);
  assert.equal(run(["tail", "--session", "session-2"], dir).stdout, `${HUMAN.s2n1}\n`);
  assert.equal(run(["tail", "--session", "session-1"], dir).stdout, `${HUMAN.s1n1}\n${HUMAN.s1n2}\n`);
  assert.equal(run(["tail", "--session", "session-1", "--since", "1"], dir).stdout, `${HUMAN.s1n2}\n`);
  assert.equal(run(["tail", "--since", "1", "--json", "--session", "session-2"], dir).stdout, "");
  assert.equal(run(["tail", "--session", "session-3"], dir).stdout, "");
});

void test("events tail: an absent spool is an empty reading with exit 0", (t) => {
  const dir = newStateDir(t);
  const result = run(["tail"], dir);
  assert.deepEqual(result, { exitCode: 0, stdout: "", stderr: "" });
});

void test("events tail: torn and newer-schema lines are counted on stderr and never printed", (t) => {
  const dir = newStateDir(t);
  seed(dir);
  const live = join(eventsDirOf(dir), SPOOL_FILE);
  appendFileSync(live, `${JSON.stringify({ schemaVersion: 2, name: "realm.future.thing", marker: "FUTURE-MARKER" })}\n`);
  appendFileSync(live, '{"schemaVersion":1,"eventId":"TORN-MARKER\n');
  const result = run(["tail"], dir);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, `${HUMAN.s1n1}\n${HUMAN.s2n1}\n${HUMAN.s1n2}\n`);
  assert.match(result.stderr, /skipped 1 line\(s\) of a newer schema version and 1 line\(s\) that are not envelopes/);
  assert.equal(result.stdout.includes("FUTURE-MARKER"), false);
  assert.equal(result.stdout.includes("TORN-MARKER"), false);
  assert.equal(run(["tail", "--json"], dir).stdout.includes("MARKER"), false);
});

void test("events: usage errors exit 2 with the usage text and never resolve the state directory", () => {
  const cases: readonly (readonly string[])[] = [
    [],
    ["head"],
    ["tail", "extra"],
    ["tail", "--bogus"],
    ["tail", "--json", "--json"],
    ["tail", "--since", "1", "--since", "2"],
    ["tail", "--since", "abc"],
    ["tail", "--since", "-1"],
    ["tail", "--since", "1.5"],
    ["tail", "--since"],
    ["tail", "--session", "bad/id"],
    ["tail", "--session"],
    ["tail", "--session", "a", "--session", "b"],
  ];
  for (const words of cases) {
    let resolved = 0;
    const result = runEventsCommand(words, () => {
      resolved += 1;
      return { stateDir: "unused" };
    });
    assert.equal(result.exitCode, 2, `exit for ${words.join(" ")}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm events tail /);
    assert.equal(resolved, 0, `state directory resolved for ${words.join(" ")}`);
  }
});

void test("events tail: an unresolvable state directory exits 2 naming the catalogue code", () => {
  const code: ErrorCode = "SCHEMA_INVALID";
  const result = runEventsCommand(["tail"], () => ({ code }));
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(code));
  assert.ok(result.stderr.includes(ERROR_CATALOGUE[code].reason));
});

void test("events tail: a spool path that cannot be read exits 1 with a stderr note and no stdout", (t) => {
  const dir = newStateDir(t);
  writeFileSync(join(dir, "events"), "occupied");
  const result = run(["tail"], dir);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /could not be read/);
});
