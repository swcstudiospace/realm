// The hermetic-only quality-harness gate (QF-001/QF-002): it fails on a
// hermetic e2e or perf regression and never on a live wall-clock number.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HARNESS_SUITES, checkHarnessGate, main } from "./realm-harness-gate.mjs";

function passingSpawn() {
  return () => ({ status: 0 });
}

void test("the gate lists only the hermetic quality suites", () => {
  assert.deepEqual(HARNESS_SUITES, [
    "dist/test/quality/realm-e2e.test.js",
    "dist/test/quality/realm-perf.test.js",
  ]);
});

void test("the gate fails before any spawn runs when the build is missing", () => {
  const result = checkHarnessGate("/nonexistent", passingSpawn());
  assert.equal(result.ok, false, "a missing build fails before any spawn runs");
  assert.match(result.detail, /not built/);
});

void test("the gate fails when a hermetic suite is not built", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-gate-"));
  try {
    const result = checkHarnessGate(dir, passingSpawn());
    assert.equal(result.ok, false);
    assert.match(result.detail, /not built/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("the gate fails when a hermetic suite regresses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-gate-"));
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    for (const suite of HARNESS_SUITES) {
      const path = join(dir, suite);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "built", "utf8");
    }
    const calls = [];
    const result = checkHarnessGate(dir, (_file, args) => {
      calls.push(args);
      return { status: args.join(" ").includes("realm-e2e") ? 0 : 3 };
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /hermetic quality regression/);
    assert.match(result.detail, /realm-perf/);
    assert.equal(calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("main rejects arguments with a usage error", () => {
  assert.equal(main(["--live"]), 2);
});
