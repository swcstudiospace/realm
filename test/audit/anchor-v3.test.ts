// Anchor record v3 + Merkle inclusion proofs (Phase 92). Expected roots/memos are pinned from
// independent node:crypto computations with the H1 domain separators (leaf 0x00, parent 0x01);
// v1/v2 memo bytes are asserted unchanged.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AnchorError,
  buildAnchorRecord,
  buildMerkleInclusionProof,
  encodeMemo,
  merkleRoot,
  parseAnchorRecord,
  verifyAnchorRecord,
  verifyMerkleInclusionProof,
  type AnchorRecord,
} from "../../src/audit/anchor.js";

const encoder = new TextEncoder();
const SESSION = "11111111-2222-4333-8444-555555555555";
const GRAPH = "graph-1_v2";
const PSEUDONYM = "0123456789abcdef";
const AT = new Date("2026-10-23T12:00:00.000Z");
const CREATED = "2026-10-23T12:00:00.000Z";

function sha256(...parts: Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}
function leaf(line: Uint8Array): Uint8Array {
  return sha256(Uint8Array.of(0x00), line);
}
function node(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(Uint8Array.of(0x01), left, right);
}
function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

const A = encoder.encode("alpha");
const B = encoder.encode("bravo");
const C = encoder.encode("charlie");
const D = encoder.encode("delta");
const SAMPLE_ROOT = hex(node(node(leaf(A), leaf(B)), leaf(C)));
const CONTENT = encoder.encode("alpha\nbravo\ncharlie\n");

void test("buildAnchorRecord with a pseudonym emits v3 without sessionId or graphId", () => {
  const record = buildAnchorRecord({ sessionId: SESSION, lines: [A, B, C], createdAt: AT, pseudonym: PSEUDONYM });
  assert.deepEqual(record, { version: 3, pseudonym: PSEUDONYM, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED });
  const memo = encodeMemo(record);
  assert.equal(memo, `{"version":3,"pseudonym":"${PSEUDONYM}","lineCount":3,"rootSha256":"${SAMPLE_ROOT}","createdAt":"${CREATED}"}`);
  assert.ok(!memo.includes(SESSION), "session id never in a v3 memo");
  assert.ok(!memo.includes("sessionId"), "no sessionId key in a v3 memo");
  assert.ok(Buffer.byteLength(memo, "utf8") <= 566);
});

void test("pseudonym takes precedence over graphId; a bad pseudonym or graphId still refuses", () => {
  const record = buildAnchorRecord({ sessionId: SESSION, lines: [A], createdAt: AT, graphId: GRAPH, pseudonym: PSEUDONYM });
  assert.equal(record.version, 3);
  assert.ok(!encodeMemo(record).includes(GRAPH), "graph id dropped in v3");
  assert.throws(
    () => buildAnchorRecord({ sessionId: SESSION, lines: [A], createdAt: AT, pseudonym: "XYZ!" }),
    (error: unknown) => error instanceof AnchorError && error.code === "SCHEMA_INVALID",
  );
  assert.throws(
    () => buildAnchorRecord({ sessionId: SESSION, lines: [A], createdAt: AT, graphId: "bad graph!", pseudonym: PSEUDONYM }),
    (error: unknown) => error instanceof AnchorError && error.code === "SCHEMA_INVALID",
  );
});

void test("v1 and v2 memo bytes are unchanged", () => {
  const v1 = buildAnchorRecord({ sessionId: SESSION, lines: [A, B, C], createdAt: AT });
  assert.equal(encodeMemo(v1), `{"version":1,"sessionId":"${SESSION}","lineCount":3,"rootSha256":"${SAMPLE_ROOT}","createdAt":"${CREATED}"}`);
  const v2 = buildAnchorRecord({ sessionId: SESSION, lines: [A, B, C], createdAt: AT, graphId: GRAPH });
  assert.equal(
    encodeMemo(v2),
    `{"version":2,"sessionId":"${SESSION}","lineCount":3,"rootSha256":"${SAMPLE_ROOT}","createdAt":"${CREATED}","graphId":"${GRAPH}"}`,
  );
});

void test("parseAnchorRecord reads v3 bare and wrapped, and rejects bad pseudonyms", () => {
  const v3: AnchorRecord = { version: 3, pseudonym: PSEUDONYM, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED };
  assert.deepEqual(parseAnchorRecord(v3), v3);
  assert.deepEqual(parseAnchorRecord({ mode: "published", record: v3 }), v3);
  assert.equal(parseAnchorRecord({ version: 3, pseudonym: "ABC", lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED }), undefined);
  assert.equal(parseAnchorRecord({ version: 3, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED }), undefined);
  assert.equal(parseAnchorRecord({ version: 3, pseudonym: PSEUDONYM, lineCount: 0, rootSha256: SAMPLE_ROOT, createdAt: CREATED }), undefined);
  // v1/v2 still parse exactly as before.
  const v1: AnchorRecord = { version: 1, sessionId: SESSION, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED };
  assert.deepEqual(parseAnchorRecord(v1), v1);
  const v2: AnchorRecord = { version: 2, sessionId: SESSION, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED, graphId: GRAPH };
  assert.deepEqual(parseAnchorRecord(v2), v2);
  assert.equal(parseAnchorRecord({ version: 2, sessionId: SESSION, lineCount: 3, rootSha256: SAMPLE_ROOT, createdAt: CREATED }), undefined);
});

void test("verifyAnchorRecord accepts v3 and detects a changed prefix or a shorter log", () => {
  const v3 = buildAnchorRecord({ sessionId: SESSION, lines: [A, B, C], createdAt: AT, pseudonym: PSEUDONYM });
  assert.deepEqual(verifyAnchorRecord(CONTENT, v3), { ok: true, lines: 3 });
  // Lines appended after the anchored prefix do not change the verdict.
  const longer = encoder.encode("alpha\nbravo\ncharlie\ndelta\n");
  assert.deepEqual(verifyAnchorRecord(longer, v3), { ok: true, lines: 4 });
  const tampered = encoder.encode("alpha\nBRAVO\ncharlie\n");
  assert.deepEqual(verifyAnchorRecord(tampered, v3), { ok: false, lines: 3, reason: "prefix-changed" });
  const shorter = encoder.encode("alpha\nbravo\n");
  assert.deepEqual(verifyAnchorRecord(shorter, v3), { ok: false, lines: 2, reason: "shorter-log" });
});

void test("inclusion proofs verify for every position at several sizes, including promotion", () => {
  const E = encoder.encode("echo");
  for (const lines of [[A], [A, B], [A, B, C], [A, B, C, D], [A, B, C, D, E]]) {
    const root = hex(merkleRoot(lines));
    for (let seq = 1; seq <= lines.length; seq += 1) {
      const proof = buildMerkleInclusionProof(lines, seq);
      assert.equal(proof.version, 1);
      assert.equal(proof.rootSha256, root);
      assert.equal(proof.lineCount, lines.length);
      assert.equal(proof.seq, seq);
      assert.equal(proof.leafSha256, hex(leaf(lines[seq - 1] as Uint8Array)));
      assert.equal(verifyMerkleInclusionProof(proof, lines[seq - 1] as Uint8Array), true, `seq ${String(seq)} of ${String(lines.length)}`);
    }
  }
});

void test("a promoted unpaired leaf has no step at its own level (3-line tree, seq 3)", () => {
  const proof = buildMerkleInclusionProof([A, B, C], 3);
  // Level 1: C is unpaired and promoted, so the only step is the final pairing against node(A,B) on the left.
  assert.equal(proof.path.length, 1);
  const step = proof.path[0];
  assert.ok(step);
  assert.equal(step.side, "left");
  assert.equal(step.siblingSha256, hex(node(leaf(A), leaf(B))));
  assert.equal(proof.rootSha256, SAMPLE_ROOT);
});

void test("inclusion proof rejects a tampered line, a wrong sibling, and malformed proofs", () => {
  const lines = [A, B, C, D];
  const proof = buildMerkleInclusionProof(lines, 2);
  assert.equal(verifyMerkleInclusionProof(proof, encoder.encode("BRAVO")), false);
  assert.equal(verifyMerkleInclusionProof(proof, A), false);
  const wrongSibling = { ...proof, path: proof.path.map((step, i) => (i === 0 ? { ...step, siblingSha256: hex(leaf(D)) } : step)) };
  assert.equal(verifyMerkleInclusionProof(wrongSibling, B), false);
  const badRoot = { ...proof, rootSha256: "0".repeat(64) };
  assert.equal(verifyMerkleInclusionProof(badRoot, B), false);
  const malformed = { ...proof, seq: 99 } as typeof proof;
  assert.equal(verifyMerkleInclusionProof(malformed, B), false);
});

void test("buildMerkleInclusionProof refuses out-of-range seq and empty input", () => {
  for (const [lines, seq] of [[[], 1], [[A], 0], [[A], 2], [[A, B], 1.5]] as [Uint8Array[], number][]) {
    assert.throws(
      () => buildMerkleInclusionProof(lines, seq),
      (error: unknown) => error instanceof AnchorError && error.code === "SCHEMA_INVALID",
    );
  }
});
