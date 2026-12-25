// Runs one test/<area> slice of the Bazel-compiled suite with node --test,
// the same runner the repository's own test script uses over dist/test/**,
// scoped to a single area directory of the compiled output.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { enterRunfilesCopy } from "./runfiles_bridge.mjs";

const destRoot = enterRunfilesCopy(import.meta.url);

const area = process.argv[2];
if (!area) {
  console.error("usage: run_area_tests.mjs <test area>");
  process.exit(2);
}
const root = join(destRoot, "dist", "test", area);
if (!existsSync(root)) {
  console.error(`no compiled tests under ${root}`);
  process.exit(1);
}
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".test.js")) files.push(path);
  }
};
walk(root);
files.sort();
if (files.length === 0) {
  console.error(`no .test.js files under ${root}`);
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
