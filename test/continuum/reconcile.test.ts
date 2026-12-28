import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { reconcileDeltas, type DeltaEdit } from "../../src/continuum/reconcile.js";
import { assertProperty } from "../support/property.js";

const refused = (code: ErrorCode) => (error: unknown) => error instanceof RealmError && error.code === code;

const edit = (threadId: string, seq: number, start: number, end: number, text: string): DeltaEdit => ({
  threadId,
  seq,
  start,
  end,
  text,
});

void test("disjoint edits all apply in base order and make no notice", () => {
  const edits = [edit("t1", 2, 0, 2, "XX"), edit("t2", 1, 7, 10, "YYY")];
  const result = reconcileDeltas("abcdefghij", edits);
  assert.equal(result.text, "XXcdefgYYY");
  assert.deepEqual(result.applied, [edits[0], edits[1]]);
  assert.deepEqual(result.notices, []);
});

void test("overlapping edits combine in arrival order with one notice naming both threads", () => {
  const first = edit("t1", 1, 2, 6, "AAA");
  const second = edit("t2", 2, 4, 8, "BBB");
  const result = reconcileDeltas("abcdefghij", [first, second]);
  assert.equal(result.text, "abAAABBBij");
  assert.deepEqual(result.applied, [first, second]);
  assert.deepEqual(result.notices, [{ kind: "overlap", threads: ["t1", "t2"], start: 2, end: 8 }]);

  // Arrival order decides the combined text, not the order the edits sit in the input array.
  const late = edit("t1", 2, 2, 6, "AAA");
  const early = edit("t2", 1, 4, 8, "BBB");
  const reversed = reconcileDeltas("abcdefghij", [late, early]);
  assert.equal(reversed.text, "abBBBAAAij");
  assert.deepEqual(reversed.notices, [{ kind: "overlap", threads: ["t2", "t1"], start: 2, end: 8 }]);
});

void test("two insertions at one point both land in arrival order and make no overlap notice", () => {
  const late = edit("t1", 2, 1, 1, "X");
  const early = edit("t2", 1, 1, 1, "Y");
  const result = reconcileDeltas("ab", [late, early]);
  assert.equal(result.text, "aYXb");
  assert.deepEqual(result.applied, [early, late]);
  assert.deepEqual(result.notices, []);
});

void test("an insertion inside a replaced span joins the span and keeps its text", () => {
  const replace = edit("t1", 1, 1, 3, "REPL");
  const insert = edit("t2", 2, 2, 2, "INS");
  const result = reconcileDeltas("abcd", [replace, insert]);
  assert.equal(result.text, "aREPLINSd");
  assert.deepEqual(result.applied, [replace, insert]);
  assert.deepEqual(result.notices, [{ kind: "overlap", threads: ["t1", "t2"], start: 1, end: 3 }]);
});

void test("adjacent edits and a single insertion stay separate", () => {
  const left = edit("t1", 1, 0, 2, "X");
  const right = edit("t2", 2, 2, 4, "Y");
  const result = reconcileDeltas("abcdef", [left, right]);
  assert.equal(result.text, "XYef");
  assert.deepEqual(result.notices, []);

  const inserted = reconcileDeltas("abc", [edit("t1", 1, 1, 1, "-")]);
  assert.equal(inserted.text, "a-bc");
  assert.deepEqual(inserted.notices, []);
});

void test("no edits returns the base unchanged", () => {
  assert.deepEqual(reconcileDeltas("abc", []), { text: "abc", applied: [], notices: [] });
});

void test("malformed input is SCHEMA_INVALID, never a silent skip", () => {
  const base = "abcd";
  const bad = [
    edit("", 1, 0, 1, "x"),
    edit("t1", -1, 0, 1, "x"),
    edit("t1", 1.5, 0, 1, "x"),
    edit("t1", 1, -1, 1, "x"),
    edit("t1", 1, 3, 2, "x"),
    edit("t1", 1, 0, 5, "x"),
    edit("t1", 1, 0, 0.5, "x"),
    { threadId: "t1", seq: 1, start: 0, end: 1 } as unknown as DeltaEdit,
    { threadId: "t1", seq: 1, start: 0, end: 1, text: 7 } as unknown as DeltaEdit,
    null as unknown as DeltaEdit,
  ];
  for (const badEdit of bad) {
    assert.throws(() => reconcileDeltas(base, [badEdit]), refused("SCHEMA_INVALID"));
  }
  // One arrival key for two edits has no defined order.
  assert.throws(
    () => reconcileDeltas(base, [edit("t1", 1, 0, 1, "a"), edit("t1", 1, 2, 3, "b")]),
    refused("SCHEMA_INVALID"),
  );
  assert.throws(() => reconcileDeltas(base, "not edits" as unknown as DeltaEdit[]), refused("SCHEMA_INVALID"));
  assert.throws(() => reconcileDeltas(7 as unknown as string, []), refused("SCHEMA_INVALID"));
});

const editArb = fc.record({
  threadId: fc.constantFrom("t1", "t2", "t3"),
  a: fc.integer({ min: 0, max: 16 }),
  b: fc.integer({ min: 0, max: 16 }),
  text: fc.string({ maxLength: 4 }),
});

const caseArb = fc.tuple(fc.string({ maxLength: 16 }), fc.array(editArb, { maxLength: 6 })).map(([base, raw]) => ({
  base,
  edits: raw.map((one, seq) => {
    const a = Math.min(one.a, base.length);
    const b = Math.min(one.b, base.length);
    return edit(one.threadId, seq, Math.min(a, b), Math.max(a, b), one.text);
  }),
}));

void test("property: reconciliation is deterministic and lossless for any edit set", () => {
  assertProperty(
    fc.property(caseArb, ({ base, edits }) => {
      const result = reconcileDeltas(base, edits);
      // Determinism: the same input, and the same edits listed in another order, give the same answer.
      assert.deepEqual(reconcileDeltas(base, edits), result);
      assert.deepEqual(reconcileDeltas(base, [...edits].reverse()), result);
      // Lossless: every edit is applied and its text is in the merged source.
      assert.equal(result.applied.length, edits.length);
      assert.deepEqual(
        [...result.applied].map((one) => one.seq).sort((x, y) => x - y),
        edits.map((one) => one.seq),
      );
      for (const one of edits) {
        assert.ok(result.text.includes(one.text), `missing text ${JSON.stringify(one.text)} in ${JSON.stringify(result.text)}`);
      }
      // Every notice names at least one thread and a span inside the base.
      for (const notice of result.notices) {
        assert.ok(notice.threads.length >= 1);
        assert.ok(notice.start <= notice.end && notice.end <= base.length);
      }
    }),
  );
});
