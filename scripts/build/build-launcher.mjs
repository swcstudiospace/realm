import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Builds the native Landlock launcher (src/host/confinement/landlock-launch/landlock-launch.c) into the
// dist tree, at the exact path src/cli/ssh-session.ts resolves through defaultLauncherPath():
// dist/src/host/confinement/landlock-launch. Without this step a built tree holds only the compiled
// landlock-rules.js, launcherPresent() is false, and every realm ssh-session refuses POLICY_DENIED
// before admission. Fail-closed: a missing compiler or a failed compile fails the build loudly,
// never silently ships a tree whose designated sessions cannot start.

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const LAUNCHER_SOURCE = "src/host/confinement/landlock-launch/landlock-launch.c";
export const LAUNCHER_OUTPUT = "dist/src/host/confinement/landlock-launch";
export const COMPILER = "cc";
export const COMPILER_FLAGS = ["-O2", "-Wall", "-Wextra"];

export function launcherPaths(root) {
  return { source: join(root, LAUNCHER_SOURCE), output: join(root, LAUNCHER_OUTPUT) };
}

function runCompiler(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr ?? "", error: result.error };
}

// Compiles the launcher under root. run may replace the compiler invocation (tests inject a fake).
// Resolves to { code, output }: code 0 with a one-line summary, or code 1 with the reason.
export function buildLauncher(root, run = runCompiler) {
  const { source, output } = launcherPaths(root);
  mkdirSync(dirname(output), { recursive: true });
  const result = run(COMPILER, [...COMPILER_FLAGS, "-o", output, source]);
  if (result.error !== undefined && result.error !== null) {
    return {
      code: 1,
      output: `build:launcher: cannot run C compiler "${COMPILER}": ${result.error.message}. Install a C compiler (and the kernel Landlock UAPI header, linux/landlock.h) and rebuild; designated ssh-session confinement has no fallback.\n`,
    };
  }
  if (result.status !== 0) {
    return {
      code: 1,
      output: `build:launcher: ${COMPILER} failed with exit ${result.status} compiling ${LAUNCHER_SOURCE}:\n${result.stderr}`,
    };
  }
  // cc already sets the exec bit; chmod anyway so launcherPresent() (isFile + any exec bit) holds
  // regardless of the umask the build ran under.
  chmodSync(output, 0o755);
  return { code: 0, output: `build:launcher: compiled ${LAUNCHER_SOURCE} -> ${LAUNCHER_OUTPUT}\n` };
}

// Runs the build. argv accepts only --root <dir>. overrides may replace root and the compiler runner.
export function runBuild(argv = [], overrides = {}) {
  let root = overrides.root ?? DEFAULT_ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--root" && argv[index + 1] !== undefined) {
      root = resolve(argv[index + 1]);
      index += 1;
    } else {
      return { code: 2, output: `build:launcher usage: build-launcher.mjs [--root <dir>] (got ${argv[index]})\n` };
    }
  }
  return buildLauncher(root, overrides.run);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, output } = runBuild(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(output);
  process.exitCode = code;
}
