import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILER, COMPILER_FLAGS, LAUNCHER_OUTPUT, LAUNCHER_SOURCE, buildLauncher, launcherPaths, runBuild } from "./build-launcher.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

// A temp root holding only the launcher source path, so builds never touch the real dist tree.
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "realm-build-launcher-"));
  mkdirSync(dirname(join(root, LAUNCHER_SOURCE)), { recursive: true });
  writeFileSync(join(root, LAUNCHER_SOURCE), "int main(void) { return 0; }\n");
  return root;
}

// A fake compiler run: records its arguments and, on success, writes the output file the way cc
// would (a plain file; the build step itself is responsible for the exec bit).
function fakeRun({ status = 0, stderr = "", error = undefined } = {}) {
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    if (error === undefined && status === 0) {
      const output = args[args.indexOf("-o") + 1];
      writeFileSync(output, "fake-binary\n");
    }
    return { status, stderr, error };
  };
  return { calls, run };
}

test("compiles the launcher source to the dist path defaultLauncherPath resolves to", () => {
  const root = tempRoot();
  const { calls, run } = fakeRun();
  const result = buildLauncher(root, run);
  assert.equal(result.code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, COMPILER);
  assert.deepEqual(calls[0].args, [...COMPILER_FLAGS, "-o", join(root, LAUNCHER_OUTPUT), join(root, LAUNCHER_SOURCE)]);
  const { output } = launcherPaths(root);
  assert.equal(output, join(root, "dist", "src", "host", "confinement", "landlock-launch"));
  assert.ok(existsSync(output));
  // launcherPresent() in src/cli/ssh-session.ts requires a file with an exec bit.
  assert.notEqual(statSync(output).mode & 0o111, 0);
});

test("a failed compile fails the build and reports the compiler output", () => {
  const root = tempRoot();
  const { run } = fakeRun({ status: 1, stderr: "landlock-launch.c:1: error: boom\n" });
  const result = buildLauncher(root, run);
  assert.equal(result.code, 1);
  assert.match(result.output, /failed with exit 1/);
  assert.match(result.output, /boom/);
});

test("a missing compiler fails the build loudly instead of skipping the launcher", () => {
  const root = tempRoot();
  const error = Object.assign(new Error("spawnSync cc ENOENT"), { code: "ENOENT" });
  const { run } = fakeRun({ status: null, error });
  const result = buildLauncher(root, run);
  assert.equal(result.code, 1);
  assert.match(result.output, /cannot run C compiler/);
  assert.match(result.output, /no fallback/);
});

test("runBuild rejects unknown arguments", () => {
  const result = runBuild(["--bogus"], { root: tempRoot(), run: fakeRun().run });
  assert.equal(result.code, 2);
  assert.match(result.output, /usage/);
});

test("package.json wires the launcher into the build", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts.build, /build-launcher\.mjs/);
  assert.match(pkg.scripts["build:launcher"], /build-launcher\.mjs/);
});

test("real compile: the built launcher exists, is executable and refuses bad usage with exit 97", (t) => {
  if (spawnSync(COMPILER, ["--version"], { encoding: "utf8" }).error !== undefined) {
    t.skip("no C compiler on this host");
    return;
  }
  const root = tempRoot();
  copyFileSync(join(ROOT, LAUNCHER_SOURCE), join(root, LAUNCHER_SOURCE));
  const result = buildLauncher(root);
  assert.equal(result.code, 0, result.output);
  const { output } = launcherPaths(root);
  assert.ok(existsSync(output));
  assert.notEqual(statSync(output).mode & 0o111, 0);
  const run = spawnSync(output, [], { encoding: "utf8" });
  assert.equal(run.status, 97);
  assert.match(run.stderr, /usage/i);
});

test("real compile: --probe-abi prints the host Landlock ABI and exits 0", (t) => {
  if (spawnSync(COMPILER, ["--version"], { encoding: "utf8" }).error !== undefined) {
    t.skip("no C compiler on this host");
    return;
  }
  const root = tempRoot();
  copyFileSync(join(ROOT, LAUNCHER_SOURCE), join(root, LAUNCHER_SOURCE));
  const result = buildLauncher(root);
  assert.equal(result.code, 0, result.output);
  const { output } = launcherPaths(root);
  const probe = spawnSync(output, ["--probe-abi"], { encoding: "utf8" });
  if (probe.status === 97) {
    // A host with Landlock unavailable fails the probe closed; nothing more to assert there.
    assert.match(probe.stderr, /probe failed/i);
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /^[1-9][0-9]*\n$/);
});

test("real compile: --probe-connect-unix prints 1 or 0 and exits 0 either way", (t) => {
  if (spawnSync(COMPILER, ["--version"], { encoding: "utf8" }).error !== undefined) {
    t.skip("no C compiler on this host");
    return;
  }
  const root = tempRoot();
  copyFileSync(join(ROOT, LAUNCHER_SOURCE), join(root, LAUNCHER_SOURCE));
  const result = buildLauncher(root);
  assert.equal(result.code, 0, result.output);
  const { output } = launcherPaths(root);
  const probe = spawnSync(output, ["--probe-connect-unix"], { encoding: "utf8" });
  // Absence of the right is an answer, not a failure: the probe exits 0 with 0 on a
  // kernel without the right (mainline Landlock has none) and 0 with 1 where it exists.
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /^[01]\n$/);
});
