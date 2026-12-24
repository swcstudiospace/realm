// Runs the scripts/**/*.test.mjs suite with node --test, the same runner
// the repository's own test:scripts script uses, over a copy of the runfiles
// tree (the check scripts audit, and in fixture tests mutate, the checkout's
// real files).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { enterRunfilesCopy } from "./runfiles_bridge.mjs";

const destRoot = enterRunfilesCopy(import.meta.url);

const root = join(destRoot, "scripts");
if (!existsSync(root)) {
  console.error(`no scripts tree under ${destRoot}`);
  process.exit(1);
}
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".test.mjs")) files.push(path);
  }
};
walk(root);
files.sort();
if (files.length === 0) {
  console.error(`no .test.mjs files under ${root}`);
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
