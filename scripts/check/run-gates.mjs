// Runs every closure gate (npm run check:gates) and reports each one by name, so one failure neither hides the
// others nor shows up as a bare exit code. Builtins only.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const GATES = [
  "gate-closure",
  "module-size",
  "export-usage-gate",
  "lockfile-integrity",
  "attach-timing-gate",
  "realm-harness-gate",
  "live-evidence-gate",
];

/** @param {string} gate */
function runGate(gate) {
  return spawnSync(process.execPath, [join(HERE, `${gate}.mjs`)], { stdio: "inherit" }).status;
}

/**
 * @param {string[]} [gates]
 * @param {(gate: string) => number | null} [run]
 */
export function main(gates = GATES, run = runGate) {
  const annotate = process.env.GITHUB_ACTIONS === "true";
  const failed = [];
  for (const gate of gates) {
    console.log(annotate ? `::group::gate ${gate}` : `gate ${gate}`);
    const status = run(gate);
    if (annotate) {
      console.log("::endgroup::");
    }
    if (status !== 0) {
      failed.push(gate);
      console.error(annotate ? `::error title=Gate failed: ${gate}::node scripts/check/${gate}.mjs exited ${String(status)}` : `gate ${gate} failed`);
    }
  }
  if (failed.length > 0) {
    console.error(`failed gates: ${failed.join(", ")}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
