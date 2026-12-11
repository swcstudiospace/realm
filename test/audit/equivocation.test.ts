// The shared equivocation detector (src/audit/equivocation.ts): the pure
// competing-successors core extracted from the CLI's equivocationOf, its
// window walk for the daemon's bounded tail scan, and the tail reader caps.
// The CLI report shape through `realm audit verify` stays pinned in
// test/audit/chain.test.ts; these pins exercise the shared functions directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildEquivocationEvidence, equivocationDigest } from "../../src/audit/anchor-digests.js";
import { AUDIT_GENESIS_PREV, AUDIT_LINE_MAX_BYTES, readAuditTailLines } from "../../src/audit/chain.js";
import {
  detectEquivocationAt,
  detectEquivocationInAuditTail,
} from "../../src/audit/equivocation.js";

const encoder = new TextEncoder();

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function line(seq: number, prev: string, tool: string): string {
  return JSON.stringify({ seq, prev, tool });
}

function bytesOf(lines: readonly string[]): Uint8Array[] {
  return lines.map((text) => encoder.encode(text));
}

function forked(): { readonly lines: string[]; readonly seq1: string; readonly a: string; readonly b: string } {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const a = line(2, hash(seq1), "write");
  const b = line(2, hash(seq1), "read");
  return { lines: [seq1, a, b], seq1, a, b };
}

function withFile(run: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "realm-equivocation-"));
  try {
    run(join(dir, "audit.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeLines(file: string, lines: readonly string[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`);
}

void test("equivocation detector: two competing successors at one seq sharing a prev are both sides", () => {
  const { lines, seq1, a, b } = forked();
  const detection = detectEquivocationAt(bytesOf(lines), 2);
  assert.ok(detection !== undefined, "the seq-regress line anchors a detection");
  assert.equal(detection.evidence.kind, "equivocation");
  assert.equal(detection.evidence.seq, 2);
  const sides = [detection.evidence.a, detection.evidence.b];
  assert.deepEqual(new Set(sides.map((side) => side.lineSha256)), new Set([hash(a), hash(b)]));
  assert.ok(sides.every((side) => side.prev === hash(seq1)), "each side carries the shared predecessor hash, never the predecessor line itself");
  assert.equal(detection.digest, equivocationDigest(buildEquivocationEvidence({
    seq: 2,
    a: { prev: hash(seq1), lineSha256: hash(a) },
    b: { prev: hash(seq1), lineSha256: hash(b) },
  })));
});

void test("equivocation detector: grouping is by seq alone — divergent prevs still compete, each side keeps its own prev", () => {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const a = line(2, hash(seq1), "write");
  const otherPrev = "b".repeat(64);
  const b = line(2, otherPrev, "read");
  const detection = detectEquivocationAt(bytesOf([seq1, a, b]), 2);
  assert.ok(detection !== undefined, "a forked successor with a different prev is still a competing successor at seq 2");
  const prevByHash = new Map([detection.evidence.a, detection.evidence.b].map((side) => [side.lineSha256, side.prev]));
  assert.equal(prevByHash.get(hash(a)), hash(seq1));
  assert.equal(prevByHash.get(hash(b)), otherPrev);
});

void test("equivocation detector: only the first two distinct successors at the seq are the sides", () => {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const a = line(2, hash(seq1), "write");
  const b = line(2, hash(seq1), "read");
  const c = line(2, hash(seq1), "exec");
  const detection = detectEquivocationAt(bytesOf([seq1, a, b, c]), 3);
  assert.ok(detection !== undefined);
  assert.deepEqual(
    new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
    new Set([hash(a), hash(b)]),
    "the third distinct successor is not a side",
  );
});

void test("equivocation detector: a tampered predecessor alone, or a byte-identical repeat, is not equivocation", () => {
  const { lines, seq1, a } = forked();
  const tampered = line(1, AUDIT_GENESIS_PREV, "read");
  assert.equal(lines[0], seq1);
  assert.equal(detectEquivocationAt(bytesOf([tampered, a]), 1), undefined, "one successor whose prev no longer matches is a tamper");
  assert.equal(detectEquivocationAt(bytesOf([seq1, a, a]), 2), undefined, "the same bytes twice are one successor, not two");
});

void test("equivocation detector: an unparsed or out-of-range anchor, and a malformed side prev, are no evidence", () => {
  const { lines, a } = forked();
  const malformed = line(2, "not-hex", "read");
  assert.equal(detectEquivocationAt(bytesOf([lines[0] ?? "", a, malformed]), 2), undefined, "the builder refuses a non-hex prev");
  assert.equal(detectEquivocationAt(bytesOf(["not json", a]), 0), undefined);
  assert.equal(detectEquivocationAt(bytesOf(lines), 9), undefined);
});

void test("equivocation tail window: starting at a competitor, the pair is still anchored at the regress", () => {
  const { a, b } = forked();
  withFile((file) => {
    writeLines(file, [a, b]);
    // The window walk takes the first chained line as its baseline, so the
    // second competitor regresses against it and anchors the detection.
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined);
    assert.equal(detection.evidence.seq, 2);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(a), hash(b)]),
    );
  });
});

void test("equivocation window: a plain prev-mismatch resynchronises the walk, so a later fork in the window is still found", () => {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const tamperedSeq2 = line(2, "c".repeat(64), "write");
  const seq3a = line(3, hash(tamperedSeq2), "write");
  const seq3b = line(3, hash(tamperedSeq2), "read");
  withFile((file) => {
    writeLines(file, [seq1, tamperedSeq2, seq3a, seq3b]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "the seq-3 fork is found past the seq-2 tamper");
    assert.equal(detection.evidence.seq, 3);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(seq3a), hash(seq3b)]),
    );
  });
});

void test("equivocation tail: a forked file tail is evidence, a clean tail and a missing file are not", () => {
  const { lines } = forked();
  withFile((file) => {
    writeLines(file, lines);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined);
    assert.equal(detection.evidence.seq, 2);
  });
  withFile((file) => {
    const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
    const seq2 = line(2, hash(seq1), "write");
    writeLines(file, [seq1, seq2]);
    assert.equal(detectEquivocationInAuditTail(file), undefined);
  });
  withFile((file) => {
    assert.equal(detectEquivocationInAuditTail(file), undefined, "an absent file is no evidence, never a throw");
  });
});

void test("equivocation tail: the window is bounded — a fork pushed past the last 64 lines is out of the tick's sight", () => {
  const { lines, b } = forked();
  const extended = [...lines];
  let prev = hash(b);
  for (let seq = 3; seq <= 78; seq += 1) {
    const next = line(seq, prev, "write");
    extended.push(next);
    prev = hash(next);
  }
  withFile((file) => {
    writeLines(file, extended);
    assert.equal(detectEquivocationInAuditTail(file), undefined, "both seq-2 successors fell out of the 64-line tail window");
    assert.ok(detectEquivocationAt(bytesOf(extended), 2) !== undefined, "the offline whole-file anchor still sees the fork at the seq-2 line");
  });
});

void test("audit tail reader: line and byte caps bound the window to the newest suffix", () => {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const seq2 = line(2, hash(seq1), "write");
  const seq3 = line(3, hash(seq2), "read");
  withFile((file) => {
    writeLines(file, [seq1, seq2, seq3]);
    const lastTwo = readAuditTailLines(file, 2, 1024 * 1024);
    assert.ok(lastTwo !== undefined);
    assert.deepEqual(lastTwo.map((bytes) => Buffer.from(bytes).toString("utf8")), [seq2, seq3]);
    assert.deepEqual(readAuditTailLines(file, 64, 1), [], "a byte cap smaller than the newest line keeps nothing");
    assert.equal(readAuditTailLines(join(file, "missing.jsonl"), 64, 1024), undefined);
  });
});

void test("equivocation tail: an over-bound newest line is dropped and older forks are still detected (F-2)", function () {
  const fork = forked();
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  withFile(function (file) {
    writeLines(file, [...fork.lines, oversized]);
    const tail = readAuditTailLines(file, 64, AUDIT_LINE_MAX_BYTES);
    assert.ok(tail !== undefined);
    assert.deepEqual(
      tail.map(function (bytes) { return Buffer.from(bytes).toString("utf8"); }),
      fork.lines,
      "the over-bound newest line is dropped and the older complete lines are kept",
    );
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "the fork in the older lines is still detected past the over-bound newest line");
    assert.equal(detection.evidence.seq, 2);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(fork.a), hash(fork.b)]),
    );
  });
});

void test("equivocation window: an unparseable line resets seq and prev pairing, so the next chained line re-anchors (F-3)", function () {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const seq1Competitor = line(1, AUDIT_GENESIS_PREV, "read");
  withFile(function (file) {
    writeLines(file, [seq1, "not-json", seq1Competitor]);
    assert.equal(
      detectEquivocationInAuditTail(file),
      undefined,
      "the post-garbage seq-1 line re-anchors instead of regressing against the pre-garbage seq",
    );
  });
  const seq2a = line(2, hash(seq1), "write");
  const seq2b = line(2, hash(seq1), "read");
  withFile(function (file) {
    writeLines(file, [seq1, "not-json", seq2a, seq2b]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "pairing resumes after the re-anchor, so the seq-2 fork is found");
    assert.equal(detection.evidence.seq, 2);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(seq2a), hash(seq2b)]),
    );
  });
});

void test("audit tail reader: a dropped interior line leaves one gap marker and the marker counts toward maxLines (F-4/F-10)", function () {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const seq2 = line(2, hash(seq1), "write");
  const seq3 = line(3, hash(seq2), "read");
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  const texts = function (lines: readonly Uint8Array[]): string[] {
    return lines.map(function (bytes) { return Buffer.from(bytes).toString("utf8"); });
  };
  withFile(function (file) {
    writeLines(file, [seq1, oversized, seq2, seq3]);
    const tail = readAuditTailLines(file, 64, AUDIT_LINE_MAX_BYTES);
    assert.ok(tail !== undefined);
    assert.deepEqual(texts(tail), [seq1, "", seq2, seq3], "one zero-length gap marker between segments, dropped line absent");
    const byteCap = Buffer.byteLength(seq1) + Buffer.byteLength(seq2) + Buffer.byteLength(seq3);
    const cappedFour = readAuditTailLines(file, 4, byteCap);
    assert.ok(cappedFour !== undefined);
    assert.deepEqual(texts(cappedFour), [seq1, "", seq2, seq3], "marker plus the three collected lines fits exactly in maxLines=4");
    const capped = readAuditTailLines(file, 3, byteCap);
    assert.ok(capped !== undefined);
    assert.ok(capped.length <= 3, "the returned array respects maxLines including the marker (F-10)");
    assert.deepEqual(texts(capped), [seq2, seq3], "maxLines=3 leaves no room for marker plus the older line, so the newest suffix is kept with no leading marker");
    const lastTwo = readAuditTailLines(file, 2, AUDIT_LINE_MAX_BYTES);
    assert.ok(lastTwo !== undefined);
    assert.ok(lastTwo.length <= 2, "the returned array respects maxLines");
    assert.deepEqual(texts(lastTwo), [seq2, seq3], "a window ending at the drop carries no marker");
  });
});

void test("equivocation tail: successors straddling a dropped line are detected at the gap (F-4)", function () {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const a = line(2, hash(seq1), "write");
  const b = line(2, hash(seq1), "read");
  const seq3 = line(3, hash(b), "write");
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  withFile(function (file) {
    writeLines(file, [seq1, a, oversized, b, seq3]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "the post-gap anchor finds the competing seq-2 successors across the dropped line");
    assert.equal(detection.evidence.seq, 2);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(a), hash(b)]),
    );
  });
  const seq1Competitor = line(1, AUDIT_GENESIS_PREV, "read");
  withFile(function (file) {
    writeLines(file, [seq1, oversized, seq1Competitor]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "a genuine duplicate seq across the gap is builder-validated evidence, not a stitched prev");
    assert.equal(detection.evidence.seq, 1);
  });
});

void test("equivocation window: anchors are tried in walk order in one pass — the first anchored fork wins (F-8)", function () {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const a2 = line(2, hash(seq1), "write");
  const b2 = line(2, hash(seq1), "read");
  const c3 = line(3, hash(b2), "write");
  const d3 = line(3, hash(b2), "read");
  withFile(function (file) {
    writeLines(file, [seq1, a2, b2, c3, d3]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "both forks are in the window");
    assert.equal(detection.evidence.seq, 2, "the seq-2 regress anchors first, ahead of the later seq-3 fork");
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(a2), hash(b2)]),
    );
  });
});

void test("equivocation window: a competitor after the anchor break is still found in one pass (F-8)", function () {
  const seq1 = line(1, AUDIT_GENESIS_PREV, "write");
  const seq2 = line(2, hash(seq1), "write");
  const tampered3 = line(3, AUDIT_GENESIS_PREV, "write");
  const competitor3 = line(3, hash(seq2), "read");
  withFile(function (file) {
    writeLines(file, [seq1, seq2, tampered3, competitor3]);
    const detection = detectEquivocationInAuditTail(file);
    assert.ok(detection !== undefined, "the seq-3 competitor after the prev-mismatch break completes the pair");
    assert.equal(detection.evidence.seq, 3);
    assert.deepEqual(
      new Set([detection.evidence.a.lineSha256, detection.evidence.b.lineSha256]),
      new Set([hash(tampered3), hash(competitor3)]),
    );
  });
});

void test("audit tail reader: a symlink is refused, matching the seams readers (F-7)", function () {
  withFile(function (file) {
    writeLines(file, [line(1, AUDIT_GENESIS_PREV, "write")]);
    const link = join(dirname(file), "link.jsonl");
    symlinkSync(file, link);
    assert.equal(readAuditTailLines(link, 64, 1024), undefined, "the no-follow regular-file open refuses a symlink");
    assert.equal(detectEquivocationInAuditTail(link), undefined);
  });
});
