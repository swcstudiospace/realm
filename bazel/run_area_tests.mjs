// Runs one test/<area> slice of the Bazel-compiled suite with node --test,
// the same runner the repository's own test script uses over dist/test/**,
// scoped to a single area directory of the compiled output.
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
// Two measured mismatches between a Bazel runfiles tree and the real
// checkout this suite expects, bridged here rather than by changing tests:
//
// 1. Under Bazel, process.execPath is the rules_js launcher shim (a bash
//    script that needs JS_BINARY__* variables in its environment). Tests
//    that spawn process.execPath with a scrubbed environment run the shim
//    and die on the unbound variable. When the shim's target is known,
//    re-exec this runner under the real Node binary so process.execPath
//    is a real node for the whole suite.
// 2. Runfiles entries are read-only symlinks into the output base. This
//    suite treats its checkout as real files: tests write into the tree,
//    and the host-path validation refuses any path that passes through a
//    symlink ("a symlink lies on the path to a host file"). Materialise
//    a dereferenced, writable copy under TEST_TMPDIR and run there.
//    node_modules stays a symlink: it is only ever read through Node's
//    module resolution, never path-checked or written by the suite.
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
// whose JS_BINARY__* variables a scrubbed child environment loses.
// Prepend a directory holding a `node` that execs the real binary
// directly (same bridge as bazel/run_scripts_tests.mjs).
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
  // The compiled launcher must stay executable in the copy.
  const launcher = join(destRoot, "dist/src/host/confinement/landlock-launch");
  if (existsSync(launcher)) chmodSync(launcher, 0o755);
}
process.chdir(destRoot);

// The suite's confinement tests (test/cli ssh-session) trip the broker
// privacy check when state directories are group-writable; the estate runs
// these suites under umask 022 (measured on Texas: test/cli is 504 pass /
// 9 fail under umask 0002, 513 pass / 0 fail under umask 022). Pin the
// umask here so the target's verdict does not depend on the invoking
// shell's umask; the spawned test process inherits it.
process.umask(0o022);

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
process.exit(result.status ?? 1);
