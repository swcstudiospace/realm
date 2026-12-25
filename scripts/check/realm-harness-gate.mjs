// Realm quality-harness gate (QF-001/QF-002): enforces the hermetic legs
// only. It runs the compiled hermetic e2e and perf suites (in-process fakes,
// injected baselines, no container, daemon, or network) and fails when they
// regress. Live wall-clock numbers stay recorded evidence and are never
// asserted here: this gate sets no wall-clock threshold and reads no live
// receipt, and the live legs skip cleanly without the opt-in.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

// Hermetic quality suites: the QF-001 e2e leg (attach-to-ready, machine
// provision/readiness/cleanup/timeout-fail-closed over fakes) and the QF-002
// perf leg (startup-budget and probe-window compliance over constants).
export const HARNESS_SUITES = [
  "dist/test/quality/realm-e2e.test.js",
  "dist/test/quality/realm-perf.test.js",
];

/** @typedef {(file: string, args: string[], options: { encoding: "utf8" }) => { status: number | null }} Spawn */

/**
 * @param {string} [repoDir]
 * @param {Spawn} [spawn]
 */
export function checkHarnessGate(repoDir = REPO, spawn = spawnSync) {
  const missing = HARNESS_SUITES.filter((suite) => !existsSync(join(repoDir, suite)));
  if (missing.length > 0) {
    return { ok: false, detail: `hermetic quality suites are not built: ${missing.join(", ")} (run npm run build first)` };
  }
  const failed = [];
  for (const suite of HARNESS_SUITES) {
    const run = spawn(process.execPath, ["--test", join(repoDir, suite)], { encoding: "utf8" });
    if (run.status !== 0) {
      failed.push(suite);
    }
  }
  if (failed.length > 0) {
    return { ok: false, detail: `hermetic quality regression in: ${failed.join(", ")}` };
  }
  return { ok: true, detail: `hermetic quality suites pass: ${HARNESS_SUITES.join(", ")}` };
}

/**
 * @param {string[]} [argv]
 * @param {string} [repoDir]
 * @param {Spawn} [spawn]
 */
export function main(argv = process.argv.slice(2), repoDir = REPO, spawn = spawnSync) {
  if (argv.length > 0) {
    console.error("usage: node scripts/check/realm-harness-gate.mjs");
    return 2;
  }
  const result = checkHarnessGate(repoDir, spawn);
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
