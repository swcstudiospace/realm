// The hermetic-only CI perf gate (Phase 61): it fails on a hermetic timing
// regression and never on a live wall-clock number.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  HERMETIC_TIMING_SUITES,
  checkTimingGate,
  hermeticOnlyViolation,
  main,
} from "./attach-timing-gate.mjs";

void test("the gate pins only the compiled hermetic timing suites", () => {
  assert.deepEqual(HERMETIC_TIMING_SUITES, [
    "dist/test/doctor/latency-slo-check.test.js",
    "dist/test/quality/realm-perf.test.js",
  ]);
});

void test("the pin carries no live-named suite", () => {
  assert.deepEqual(hermeticOnlyViolation(), []);
  assert.deepEqual(hermeticOnlyViolation(HERMETIC_TIMING_SUITES), []);
});

void test("a live-named suite is a hermetic-only violation", () => {
  assert.deepEqual(
    hermeticOnlyViolation([
      ...HERMETIC_TIMING_SUITES,
      "dist/test/integration/attach-latency-live.test.js",
    ]),
    ["dist/test/integration/attach-latency-live.test.js"],
  );
});

async function withBuiltSuites() {
  const dir = await mkdtemp(join(tmpdir(), "timing-gate-"));
  for (const suite of HERMETIC_TIMING_SUITES) {
    const path = join(dir, suite);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "built", "utf8");
  }
  return dir;
}

void test("the gate fails before spawning when a hermetic suite is not built", async () => {
  const dir = await mkdtemp(join(tmpdir(), "timing-gate-"));
  try {
    let spawned = 0;
    const result = checkTimingGate(dir, () => {
      spawned += 1;
      return { status: 0 };
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /not built/);
    assert.equal(spawned, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("the gate passes when every hermetic suite passes", async () => {
  const dir = await withBuiltSuites();
  try {
    const calls = [];
    const result = checkTimingGate(dir, (file, args) => {
      calls.push([file, ...(args ?? [])].join(" "));
      return { status: 0 };
    });
    assert.equal(result.ok, true);
    assert.match(result.detail, /hermetic timing suites pass/);
    assert.equal(calls.length, HERMETIC_TIMING_SUITES.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("the gate fails when a hermetic suite regresses", async () => {
  const dir = await withBuiltSuites();
  try {
    const calls = [];
    const result = checkTimingGate(dir, (_file, args) => {
      calls.push(args);
      return { status: args.join(" ").includes("latency-slo-check") ? 0 : 3 };
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /hermetic timing regression/);
    assert.match(result.detail, /realm-perf/);
    assert.equal(calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("main rejects arguments with a hermetic-only usage error", () => {
  const errors = [];
  const original = console.error;
  console.error = (message) => {
    errors.push(String(message));
  };
  try {
    assert.equal(main(["--live"]), 2);
  } finally {
    console.error = original;
  }
  assert.match(errors.join("\n"), /hermetic-only/);
});
