<!-- openwiki:v1 {"module":"bazel","sourcesHash":"4a8bca0da4741076c1921222bbc813afa1558eb854ef8689c585f21be4b1216f","sourceSha":"89ba8522d43b64ddefbd2de590fdec3e524dc7bb","sources":["bazel/run_area_tests.mjs","bazel/run_scripts_tests.mjs","bazel/runfiles_bridge.mjs","bazel/smoke_test.sh"]} -->
# bazel

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase runs test suites under Bazel by copying the runfiles tree into a writable scratch directory and invoking Node's test runner over the copied files.

## Interface

- `bazel/runfiles_bridge.mjs` exports `enterRunfilesCopy(runnerUrl)`, which takes the caller's `import.meta.url`, may re-execute the caller instead of returning, otherwise changes the process working directory and returns the copy's root.
- `bazel/run_area_tests.mjs` is a script with no exports; it takes one area name as `process.argv[2]` and is called by an external test runner.
- `bazel/run_scripts_tests.mjs` is a script with no exports and takes no arguments.
- `bazel/smoke_test.sh` is a Bash script with no arguments; it reads `TEST_SRCDIR` from the environment.
- Both suite runners call `enterRunfilesCopy(import.meta.url)` from `bazel/runfiles_bridge.mjs` before locating any test files.

## Contracts

- `bazel/run_area_tests.mjs` exits with code 2 and a usage message when the area argument is missing, and with code 1 when `dist/test/<​area>` does not exist under the copy or contains no `.test.js` files.
- `bazel/run_scripts_tests.mjs` exits with code 1 when `scripts` does not exist under the copy or contains no `.test.mjs` files.
- Both runners collect matching files recursively, sort them, then run `process.execPath --test` over the list with inherited stdio; a spawn error is thrown, and the exit status is the child's status or 1 if it is null.
- `enterRunfilesCopy` re-executes the runner under the binary named by `JS_BINARY__NODE_BINARY` when that variable is set, differs from `process.execPath`, and `REALM_BAZEL_RUNNER_REEXEC` is unset; it forwards the original arguments, sets `REALM_BAZEL_RUNNER_REEXEC=1`, throws on spawn error, and exits with the child's status or 1.
- The copy is always a fresh `mkdtemp` directory under `TEST_TMPDIR` or the OS temp directory; every top-level entry of the current working directory is copied with `/bin/cp -aL`, except `node_modules`, which is symlinked as a directory. A non-zero `cp` status throws an `Error` with `cp.error` as `cause`.
- When `JS_BINARY__NODE_BINARY` is set, a `node` shim script that execs that binary is written, made mode `0o755`, and prepended to `PATH`.
- If `dist/src/host/confinement/landlock-launch` exists in the copy, it is chmodded to `0o755`; the process then changes directory into the copy and sets umask `0o022`.
- Registered exit handlers restore owner write permission with `/bin/chmod -R u+w` and remove each scratch directory with `rmSync` recursive, forced, with 3 retries.
- `bazel/smoke_test.sh` runs under `set -euo pipefail`, exits 1 with a stderr message when `TEST_SRCDIR` is unset or empty, and otherwise prints the output of `uname -s` and `uname -m`.

## Connections

- `bazel/run_area_tests.mjs` and `bazel/run_scripts_tests.mjs` depend on `node:child_process`, `node:fs`, `node:path`, and `bazel/runfiles_bridge.mjs`.
- `bazel/runfiles_bridge.mjs` depends on `node:child_process`, `node:fs`, `node:os`, `node:path`, and `node:url`, plus the external commands `/bin/cp`, `/bin/chmod`, and `/bin/sh` for the shim script.
- The bridge reads the environment variables `JS_BINARY__NODE_BINARY`, `REALM_BAZEL_RUNNER_REEXEC`, `TEST_TMPDIR`, and `PATH`, and treats `process.cwd()` as the source tree.

## Review notes

- Check that exit-code handling still distinguishes the usage error (2) from missing or empty test trees (1) and propagates the test child's status, including the null-status fallback.
- Check that any change to the re-exec condition cannot loop: the guard depends on `REALM_BAZEL_RUNNER_REEXEC` being set in the child's environment and on argument forwarding via `process.argv.slice(2)`.
- Check changes to the copy loop for the `node_modules` symlink exception, the fresh-directory guarantee, and failure on any non-zero `cp` status, including a null status from a failed spawn.
- Check that the hardcoded launcher path, the `0o755` and umask `0o022` settings, the `PATH` shim, and the `process.chdir` side effect are still consistent with what the runners and tests assume about the copied tree.
- Check that every scratch directory created is registered with the exit cleanup handler and that cleanup still restores write permission before removal.

<!-- openwiki:generated -->

## Files

- `bazel/run_area_tests.mjs`
- `bazel/run_scripts_tests.mjs`
- `bazel/runfiles_bridge.mjs`
- `bazel/smoke_test.sh`
