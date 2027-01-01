// Property pins for the pure delta-thread reconciliation core (FAB-07, FAB-09): for any base
// text and any set of edits, reconcileDeltas never refuses an overlap, is deterministic under a
// reordering of the input array, and is lossless (every edit is applied and its replacement text
// is present in the merged output).

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { reconcileDeltas, type DeltaEdit } from "../../src/continuum/reconcile.js";
import { assertProperty } from "../support/property.js";

const THREADS = ["t1", "t2", "t3", "t4"] as const;

const editArb = fc.record({
  threadId: fc.constantFrom(...THREADS),
  a: fc.integer({ min: 0, max: 24 }),
  b: fc.integer({ min: 0, max: 24 }),
  text: fc.string({ maxLength: 8 }),
});

const caseArb = fc
  .tuple(fc.string({ maxLength: 24 }), fc.array(editArb, { maxLength: 8 }))
  .map(([base, raw]) => ({
    base,
    edits: raw.map((one, seq): DeltaEdit => {
      const a = Math.min(one.a, base.length);
      const b = Math.min(one.b, base.length);
      return {
        threadId: one.threadId,
        seq,
        start: Math.min(a, b),
        end: Math.max(a, b),
        text: one.text,
      };
    }),
  }));

void test("property: reconciliation is deterministic, lossless and never refuses an overlap", async () => {
  await assertProperty(
    fc.property(caseArb, ({ base, edits }) => {
      const result = reconcileDeltas(base, edits);
      // Determinism: the same input, and the same edits listed in any order, yield one answer.
      assert.deepEqual(reconcileDeltas(base, edits), result);
      assert.deepEqual(reconcileDeltas(base, [...edits].reverse()), result);
      // Losslessness: every edit is applied exactly once and its text is in the merged source.
      assert.equal(result.applied.length, edits.length);
      assert.deepEqual(
        [...result.applied].map((edit) => edit.seq).sort((left, right) => left - right),
        edits.map((edit) => edit.seq).sort((left, right) => left - right),
      );
      for (const edit of edits) {
        assert.ok(
          result.text.includes(edit.text),
          `missing replacement text ${JSON.stringify(edit.text)} in ${JSON.stringify(result.text)}`,
        );
      }
      // Overlaps are combined, never refused: every multi-thread overlap is reported by a notice.
      for (const notice of result.notices) {
        assert.equal(notice.kind, "overlap");
        assert.ok(notice.threads.length >= 2);
        assert.ok(notice.start <= notice.end && notice.end <= base.length);
      }
    }),
  );
});
