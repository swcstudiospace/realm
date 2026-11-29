// CI perf gate (Phase 61): enforces hermetic timings only. It runs the
// compiled hermetic timing suites (the attach-latency SLO math and the
// in-process attach-stall probe) and fails when they regress. Live
// wall-clock numbers stay as recorded evidence and are never asserted here:
// this gate sets no wall-clock threshold and reads no live receipt.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

// Hermetic timing suites: no container, no daemon, no network. The stall
// probe is in-process; the SLO suite asserts percentile math and warn-only
// reporting against injected baselines.
export const HERMETIC_TIMING_SUITES = [
  "dist/test/doctor/latency-slo-check.test.js",
  "dist/test/omp/attach-stall.test.js",
];

export function checkTimingGate(repoDir = REPO, spawn = spawnSync) {
  const missing = HERMETIC_TIMING_SUITES.filter((suite) => !existsSync(join(repoDir, suite)));
  if (missing.length > 0) {
    return { ok: false, detail: `hermetic timing suites are not built: ${missing.join(", ")} (run npm run build first)` };
  }
  const failed = [];
  for (const suite of HERMETIC_TIMING_SUITES) {
    const run = spawn(process.execPath, ["--test", join(repoDir, suite)], { encoding: "utf8" });
    if (run.status !== 0) {
      failed.push(suite);
    }
  }
  if (failed.length > 0) {
    return { ok: false, detail: `hermetic timing regression in: ${failed.join(", ")}` };
  }
  return { ok: true, detail: `hermetic timing suites pass: ${HERMETIC_TIMING_SUITES.join(", ")}` };
}

export function main(argv = process.argv.slice(2), repoDir = REPO, spawn = spawnSync) {
  if (argv.length > 0) {
    console.error("usage: node scripts/check/attach-timing-gate.mjs");
    return 2;
  }
  const result = checkTimingGate(repoDir, spawn);
  if (!result.ok) {
    console.error(result.detail);
    return 1;
  }
  console.log(result.detail);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
