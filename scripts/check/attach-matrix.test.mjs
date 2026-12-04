// Phase 78 U3: the hermetic attach-matrix drill runner emits one receipt
// with p50/p95 per measured cell, flags missing cells NOT_MEASURED (never
// zeroes), and exits 2 naming missing or malformed inputs.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOT_MEASURED,
  buildMatrix,
  buildReceipt,
  isLatencyBaseline,
  main,
  missingCells,
  parseBaseline,
} from "./attach-matrix.mjs";

const BASELINE = {
  version: 1,
  recordedAt: "2026-12-04",
  realmVersion: "0.9.0",
  cold: { count: 20, p50Ms: 12_000, p95Ms: 180_000 },
  warm: { count: 20, p50Ms: 400, p95Ms: 900 },
};

const WITH_DESKTOP = {
  version: 1,
  recordedAt: "2026-12-04",
  realmVersion: "0.9.0",
  cold: { count: 20, p50Ms: 15_000, p95Ms: 210_000 },
  warm: { count: 20, p50Ms: 650, p95Ms: 1_400 },
};

function capture() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    writeOut: (line) => out.push(line),
    writeErr: (line) => err.push(line),
  };
}

function fakeRead(files) {
  return (path) => {
    if (!Object.hasOwn(files, path)) {
      throw new Error(`ENOENT ${path}`);
    }
    return files[path];
  };
}

void test("a complete fixture matrix carries p50/p95 per cell", () => {
  const matrix = buildMatrix(BASELINE, WITH_DESKTOP);
  assert.deepEqual(missingCells(matrix), []);
  assert.deepEqual(matrix.cold["without-desktop"], { status: "measured", count: 20, p50Ms: 12_000, p95Ms: 180_000 });
  assert.deepEqual(matrix.warm["without-desktop"], { status: "measured", count: 20, p50Ms: 400, p95Ms: 900 });
  assert.deepEqual(matrix.cold["with-desktop"], { status: "measured", count: 20, p50Ms: 15_000, p95Ms: 210_000 });
  assert.deepEqual(matrix.warm["with-desktop"], { status: "measured", count: 20, p50Ms: 650, p95Ms: 1_400 });
});

void test("a missing with-desktop input flags both cells NOT_MEASURED, never zeroes", () => {
  const matrix = buildMatrix(BASELINE, null);
  assert.deepEqual(matrix.cold["with-desktop"], { status: NOT_MEASURED });
  assert.deepEqual(matrix.warm["with-desktop"], { status: NOT_MEASURED });
  assert.deepEqual(missingCells(matrix), ["cold/with-desktop", "warm/with-desktop"]);
  for (const row of ["cold", "warm"]) {
    const cell = matrix[row]["with-desktop"];
    assert.equal("p50Ms" in cell, false);
    assert.equal("p95Ms" in cell, false);
    assert.equal("count" in cell, false);
  }
});

void test("a zero-count summary is no data, not a fast run", () => {
  const baseline = { ...BASELINE, cold: { count: 0, p50Ms: 0, p95Ms: 0 } };
  const matrix = buildMatrix(baseline, WITH_DESKTOP);
  assert.deepEqual(matrix.cold["without-desktop"], { status: NOT_MEASURED });
  assert.deepEqual(missingCells(matrix), ["cold/without-desktop"]);
});

void test("parseBaseline accepts the LatencyBaseline shape and refuses malformed input", () => {
  assert.equal(isLatencyBaseline(BASELINE), true);
  assert.equal(parseBaseline(JSON.stringify(BASELINE), "baseline").ok, true);
  assert.equal(parseBaseline("not json", "baseline").ok, false);
  assert.equal(parseBaseline(JSON.stringify({ ...BASELINE, version: 2 }), "baseline").ok, false);
  assert.equal(parseBaseline(JSON.stringify({ ...BASELINE, warm: { count: 20, p50Ms: 400 } }), "baseline").ok, false);
  assert.equal(parseBaseline(JSON.stringify({ ...BASELINE, cold: { count: -1, p50Ms: 1, p95Ms: 1 } }), "baseline").ok, false);
});

void test("main exits 0 on a complete matrix and emits one receipt to stdout", () => {
  const io = capture();
  const code = main(["--baseline", "baseline.json", "--with-desktop", "desktop.json", "--now", "2026-12-04T00:00:00Z"], {
    ...io,
    readFile: fakeRead({ "baseline.json": JSON.stringify(BASELINE), "desktop.json": JSON.stringify(WITH_DESKTOP) }),
  });
  assert.equal(code, 0);
  assert.equal(io.err.join(""), "");
  const receipt = JSON.parse(io.out.join(""));
  assert.equal(receipt.version, 1);
  assert.equal(receipt.kind, "attach-matrix");
  assert.equal(receipt.generatedAt, "2026-12-04T00:00:00Z");
  assert.equal(receipt.matrix.warm["with-desktop"].p95Ms, 1_400);
  assert.ok(Array.isArray(receipt.notes) && receipt.notes.length > 0);
});

void test("main exits 2 naming the missing with-desktop input", () => {
  const io = capture();
  const code = main(["--baseline", "baseline.json", "--now", "2026-12-04T00:00:00Z"], {
    ...io,
    readFile: fakeRead({ "baseline.json": JSON.stringify(BASELINE) }),
  });
  assert.equal(code, 2);
  assert.match(io.err.join(""), /cold\/with-desktop/);
  assert.match(io.err.join(""), /warm\/with-desktop/);
  const receipt = JSON.parse(io.out.join(""));
  assert.deepEqual(receipt.matrix.cold["with-desktop"], { status: NOT_MEASURED });
  assert.equal(receipt.matrix.cold["without-desktop"].p50Ms, 12_000);
});

void test("main exits 2 naming a malformed baseline", () => {
  const io = capture();
  const code = main(["--baseline", "baseline.json"], {
    ...io,
    readFile: fakeRead({ "baseline.json": JSON.stringify({ version: 1, cold: { count: 20 } }) }),
  });
  assert.equal(code, 2);
  assert.match(io.err.join(""), /baseline: malformed LatencyBaseline/);
  const receipt = JSON.parse(io.out.join(""));
  assert.deepEqual(receipt.matrix.cold["without-desktop"], { status: NOT_MEASURED });
});

void test("main exits 2 naming an unreadable baseline and rejects unknown arguments", () => {
  const io = capture();
  const code = main(["--baseline", "absent.json"], { ...io, readFile: fakeRead({}) });
  assert.equal(code, 2);
  assert.match(io.err.join(""), /baseline: unreadable file absent\.json/);

  const io2 = capture();
  const code2 = main(["--bogus"], { ...io2, readFile: fakeRead({}) });
  assert.equal(code2, 2);
  assert.match(io2.err.join(""), /usage:/);
  assert.equal(io2.out.join(""), "");
});

void test("buildReceipt carries the versioned envelope shape", () => {
  const receipt = buildReceipt({ matrix: buildMatrix(BASELINE, WITH_DESKTOP), baseline: BASELINE, withDesktop: WITH_DESKTOP, generatedAt: "2026-12-04T00:00:00Z" });
  assert.deepEqual(Object.keys(receipt).sort(), ["generatedAt", "kind", "matrix", "notes", "version"]);
  assert.equal(receipt.kind, "attach-matrix");
});
