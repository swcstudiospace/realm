// Runs the scripts/**/*.test.mjs suite with node --test, the same runner
// the repository's own test:scripts script uses, over the runfiles copy of
// the scripts tree.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// --- Bazel runfiles bridge -------------------------------------------------
// Same bridge as bazel/run_area_tests.mjs, for the same measured reasons:
// re-exec under the real Node binary when process.execPath is the
// rules_js launcher shim, and run from a dereferenced, writable copy of
// the runfiles tree (the check scripts audit — and in fixture tests,
// mutate — the checkout's real files: scripts, .planning, workflows).
const realNode = process.env.JS_BINARY__NODE_BINARY;
if (
  realNode &&
  process.execPath !== realNode &&
  !process.env.REALM_BAZEL_RUNNER_REEXEC
) {
  const child = spawnSync(
    realNode,
    [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: { ...process.env, REALM_BAZEL_RUNNER_REEXEC: "1" },
    },
  );
  process.exit(child.status ?? 1);
}

// Subprocesses that resolve `node` through PATH get the rules_js shim,
// whose JS_BINARY__* variables a scrubbed child environment loses (the
// ci.yml release steps build exactly such an environment). Prepend a
// directory holding a `node` that execs the real binary directly.
if (realNode) {
  const shimDir = join(process.env.TEST_TMPDIR ?? tmpdir(), "node-bin");
  mkdirSync(shimDir, { recursive: true });
  const shim = join(shimDir, "node");
  writeFileSync(shim, `#!/bin/sh\nexec "${realNode}" "$@"\n`);
  chmodSync(shim, 0o755);
  process.env.PATH = `${shimDir}${delimiter}${process.env.PATH ?? ""}`;
}

const srcRoot = process.cwd();
const destRoot = join(process.env.TEST_TMPDIR ?? tmpdir(), "realm-tree");
if (!existsSync(destRoot)) {
  for (const entry of readdirSync(srcRoot)) {
    const from = join(srcRoot, entry);
    const to = join(destRoot, entry);
    if (entry === "node_modules") {
      symlinkSync(from, to, "dir");
    } else {
      // cp -aL: unambiguously dereference every symlink (fs.cpSync's
      // dereference handling of directory symlinks is not reliable).
      // Absolute path: the test sandbox's PATH is not guaranteed to
      // carry /bin. Fall back to cpSync if cp itself cannot run.
      const cp = spawnSync("/bin/cp", ["-aL", from, to]);
      if (cp.error || cp.status !== 0) {
        cpSync(from, to, { recursive: true, dereference: true });
      }
    }
  }
}
process.chdir(destRoot);

// Pin umask 022 for the same reason as bazel/run_area_tests.mjs: parts of
// the estate's suites are umask-sensitive, and the target's verdict must
// not depend on the invoking shell's umask. The spawned test process
// inherits it.
process.umask(0o022);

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
process.exit(result.status ?? 1);
