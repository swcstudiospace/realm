// The bridge between a Bazel runfiles tree and the checkout the suites
// expect, shared by the suite runners (see docs/bazel.md). Each step answers a
// measured mismatch, so that no test has to change.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

/** One POSIX shell word that expands to exactly `value`. */
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Removes a scratch directory when the runner exits. The copy keeps the source
 * modes and the suites write into it, so owner write is restored first.
 */
const removeOnExit = (dir) => {
  process.on("exit", () => {
    spawnSync("/bin/chmod", ["-R", "u+w", dir], { stdio: "inherit" });
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
};

/**
 * Moves the calling runner into a fresh, writable, dereferenced copy of its
 * runfiles tree and returns that directory. `runnerUrl` is the runner's own
 * import.meta.url; when the runner has to be re-executed under the real Node
 * binary this function does not return.
 */
export function enterRunfilesCopy(runnerUrl) {
  // Under Bazel, process.execPath is the rules_js launcher shim (a bash
  // script that needs JS_BINARY__* variables in its environment). Tests that
  // spawn process.execPath with a scrubbed environment run the shim and die
  // on the unbound variable, so re-exec under the real Node binary.
  const realNode = process.env.JS_BINARY__NODE_BINARY;
  if (
    realNode &&
    process.execPath !== realNode &&
    !process.env.REALM_BAZEL_RUNNER_REEXEC
  ) {
    const child = spawnSync(
      realNode,
      [fileURLToPath(runnerUrl), ...process.argv.slice(2)],
      {
        stdio: "inherit",
        env: { ...process.env, REALM_BAZEL_RUNNER_REEXEC: "1" },
      },
    );
    if (child.error) throw child.error;
    process.exit(child.status ?? 1);
  }

  const scratch = process.env.TEST_TMPDIR ?? tmpdir();

  // Subprocesses that resolve `node` through PATH get the same launcher shim
  // (the ci.yml release steps build a scrubbed environment). Prepend a
  // directory holding a `node` that execs the real binary directly.
  if (realNode) {
    const shimDir = mkdtempSync(join(scratch, "node-bin-"));
    removeOnExit(shimDir);
    const shim = join(shimDir, "node");
    writeFileSync(shim, `#!/bin/sh\nexec ${shellQuote(realNode)} "$@"\n`);
    chmodSync(shim, 0o755);
    process.env.PATH = `${shimDir}${delimiter}${process.env.PATH ?? ""}`;
  }

  // Runfiles entries are read-only symlinks into the output base. The suites
  // treat their checkout as real files: tests write into the tree, and the
  // host-path validation refuses any path that passes through a symlink. The
  // copy always goes into a new directory, so a tree left by an earlier or
  // interrupted run is never reused. node_modules stays a symlink: it is only
  // read through Node's module resolution.
  const srcRoot = process.cwd();
  const destRoot = mkdtempSync(join(scratch, "tree-"));
  removeOnExit(destRoot);
  for (const entry of readdirSync(srcRoot)) {
    const from = join(srcRoot, entry);
    const to = join(destRoot, entry);
    if (entry === "node_modules") {
      symlinkSync(from, to, "dir");
      continue;
    }
    // cp -aL dereferences every symlink (fs.cpSync's handling of directory
    // symlinks is not reliable). Absolute path: the test sandbox's PATH is
    // not guaranteed to carry /bin. A failed copy is partial, so it fails the
    // run.
    const cp = spawnSync("/bin/cp", ["-aL", from, to], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (cp.status !== 0) {
      throw new Error(`copying ${from} into the test tree failed`, {
        cause: cp.error,
      });
    }
  }
  // The compiled launcher must stay executable in the copy.
  const launcher = join(destRoot, "dist/src/host/confinement/landlock-launch");
  if (existsSync(launcher)) chmodSync(launcher, 0o755);
  process.chdir(destRoot);

  // Parts of the suites are umask-sensitive (the confinement tests trip the
  // broker privacy check when state directories are group-writable), so the
  // verdict must not depend on the invoking shell's umask. Spawned test
  // processes inherit it.
  process.umask(0o022);
  return destRoot;
}
