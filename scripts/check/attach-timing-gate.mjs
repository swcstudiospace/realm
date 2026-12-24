// CI perf gate (Phase 61): enforces hermetic timings only. It runs the pinned
// compiled hermetic timing suites (the attach-latency SLO math and the
// hermetic realm-perf sections: budget compliance over compiled constants and
// the warn-only SLO posture over injected baselines) and fails when they
// regress. Live wall-clock numbers stay as recorded evidence and are never
// asserted here: this gate sets no wall-clock threshold, reads no live
// receipt, and refuses by name any live suite ever pinned below.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

// Hermetic timing suites: compiled test output only, no container, no daemon,
// no network. dist/test/quality/realm-perf.test.js carries a live tail, but
// that tail skips with a named reason without REALM_LIVE_PERF=1 and Podman
// 5.x, so running the compiled file in CI still asserts hermetic timings
// only and exits non-zero on regression.
export const HERMETIC_TIMING_SUITES = [
  "dist/test/doctor/latency-slo-check.test.js",
  "dist/test/quality/realm-perf.test.js",
];

// A suite whose file name carries a live segment is never pinned above, no
// matter where it lives. Matches "-live." in
// "dist/test/integration/attach-latency-live.test.js" and nothing pinned.
export const LIVE_SUITE_NAME = /(^|[./_-])live([./_-]|$)/i;

export function hermeticOnlyViolation(suites = HERMETIC_TIMING_SUITES) {
  return suites.filter((suite) => LIVE_SUITE_NAME.test(suite));
}

/** @typedef {(file: string, args: string[], options: { encoding: "utf8" }) => { status: number | null }} Spawn */

/**
 * @param {string} [repoDir]
 * @param {Spawn} [spawn]
 */
export function checkTimingGate(repoDir = REPO, spawn = spawnSync) {
  const live = hermeticOnlyViolation();
  if (live.length > 0) {
    return { ok: false, detail: `hermetic-only contract violated: live suites are never pinned: ${live.join(", ")}` };
  }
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

/**
 * @param {string[]} [argv]
 * @param {string} [repoDir]
 * @param {Spawn} [spawn]
 */
export function main(argv = process.argv.slice(2), repoDir = REPO, spawn = spawnSync) {
  if (argv.length > 0) {
    console.error("usage: node scripts/check/attach-timing-gate.mjs (hermetic-only: runs the pinned compiled hermetic timing suites and fails on regression; live wall-clock numbers are never asserted here)");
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
