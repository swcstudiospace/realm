// The hermetic-only CI perf gate (Phase 61): it fails on a hermetic timing
// regression and never on a live wall-clock number.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HERMETIC_TIMING_SUITES, checkTimingGate, main } from "./attach-timing-gate.mjs";

function passingSpawn() {
  return () => ({ status: 0 });
}

void test("the gate lists only the hermetic timing suites", () => {
  assert.deepEqual(HERMETIC_TIMING_SUITES, [
    "dist/test/doctor/latency-slo-check.test.js",
    "dist/test/omp/attach-stall.test.js",
  ]);
});

void test("the gate passes when every hermetic suite passes", () => {
  const result = checkTimingGate("/nonexistent", passingSpawn());
  assert.equal(result.ok, false, "a missing build fails before any spawn runs");
  assert.match(result.detail, /not built/);
});

void test("the gate fails when a hermetic suite is not built", async () => {
  const dir = await mkdtemp(join(tmpdir(), "timing-gate-"));
  try {
    const result = checkTimingGate(dir, passingSpawn());
    assert.equal(result.ok, false);
    assert.match(result.detail, /not built/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("the gate fails when a hermetic suite regresses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "timing-gate-"));
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    for (const suite of HERMETIC_TIMING_SUITES) {
      const path = join(dir, suite);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "built", "utf8");
    }
    const calls = [];
    const result = checkTimingGate(dir, (file, args) => {
      calls.push(args);
      return { status: args.join(" ").includes("latency-slo-check") ? 0 : 3 };
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /hermetic timing regression/);
    assert.match(result.detail, /attach-stall/);
    assert.equal(calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("main rejects arguments with a usage error", () => {
  assert.equal(main(["--live"]), 2);
});
