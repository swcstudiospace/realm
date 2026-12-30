// Runs node:test for CI. Builtins only.
//
// Usage: run-tests.mjs [--require-all-run] <name> [--test-*...] <pattern>...
//
// The spec reporter prints to the terminal. On GitHub Actions each failing test is also annotated (ci-reporter.mjs).
// When REALM_TEST_RESULTS_DIR is set, a TAP report is written to <dir>/<name>.tap for upload.
// --require-all-run is for a lane whose purpose is to prove its suite ran: a skipped or todo test or suite, or a run
// with no tests at all, fails it even though node:test exits 0.
//
// Exit codes: node:test's own non-zero code; 1 when --require-all-run is not satisfied or its report cannot be read; 2 for a usage error.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const USAGE = "usage: run-tests.mjs [--require-all-run] <name> [--test-*...] <pattern>...";
const REPORTER = fileURLToPath(new URL("./ci-reporter.mjs", import.meta.url));

/**
 * The reporter flags for one run. Node requires a destination per reporter once more than one is named.
 * @param {{ tapFile?: string, annotate: boolean }} options
 */
export function reporterFlags({ tapFile, annotate }) {
  const flags = ["--test-reporter=spec", "--test-reporter-destination=stdout"];
  if (annotate) {
    flags.push(`--test-reporter=${pathToFileURL(REPORTER).href}`, "--test-reporter-destination=stdout");
  }
  if (tapFile !== undefined) {
    flags.push("--test-reporter=tap", `--test-reporter-destination=${tapFile}`);
  }
  return flags;
}

// Why a TAP report does not show that every test ran, or null when it does. patterns are the files the run was given.
/**
 * @param {string} tap
 * @param {string[]} patterns
 */
export function notAllRun(tap, patterns) {
  const directive = /^ *(?:not )?ok \d+ - (?:\\.|[^#\\\n])*# (?:SKIP|TODO)\b.*$/m.exec(tap);
  if (directive !== null) {
    return `a test or suite did not run: ${directive[0].trim()}`;
  }
  // node:test reports a file that registered no test as one passing test named after the file. A test that is only
  // named like one is told apart by not being an existing file under the fixed part of any pattern of the run.
  const roots = patterns.map((pattern) => resolve(pattern.split(/[*?{[]/)[0] ?? ""));
  const empty = [...tap.matchAll(/^ok \d+ - ((?:\\.|[^#\\\n])*\.test\.[cm]?js)$/gm)].find(([, name = ""]) => {
    const file = name.replace(/\\(.)/g, "$1");
    return roots.some((root) => resolve(file).startsWith(root)) && existsSync(file);
  });
  if (empty !== undefined) {
    return `a file ran no test: ${empty[0]}`;
  }
  // The summary is the last thing written; test output echoed earlier in the report cannot stand in for it.
  const count = [...tap.matchAll(/^# tests (\d+)$/gm)].at(-1)?.[1];
  return count === undefined || count === "0" ? "no test ran" : null;
}

/** @param {string[]} argv */
export function main(argv) {
  const requireAllRun = argv[0] === "--require-all-run";
  const [name, ...rest] = requireAllRun ? argv.slice(1) : argv;
  if (name === undefined || !/^[\w.-]+$/.test(name) || rest.every((entry) => entry.startsWith("--"))) {
    console.error(USAGE);
    return 2;
  }
  const resultsDir = process.env.REALM_TEST_RESULTS_DIR;
  const scratch = requireAllRun && !resultsDir ? mkdtempSync(join(tmpdir(), "realm-run-tests-")) : undefined;
  const directory = resultsDir || scratch;
  if (directory !== undefined) {
    mkdirSync(directory, { recursive: true });
  }
  const tapFile = directory === undefined ? undefined : resolve(directory, `${name}.tap`);
  try {
    const flags = reporterFlags({
      annotate: process.env.GITHUB_ACTIONS === "true",
      ...(tapFile === undefined ? {} : { tapFile }),
    });
    const env = { ...process.env };
    // Set by a parent test runner, it makes the child report to that parent instead of running its own reporters.
    delete env.NODE_TEST_CONTEXT;
    // Tests that start this script must not overwrite this run's reports.
    delete env.REALM_TEST_RESULTS_DIR;
    const result = spawnSync(process.execPath, ["--test", ...flags, ...rest], { env, stdio: "inherit" });
    if (result.error !== undefined) {
      console.error(`run-tests: could not start node: ${result.error.message}`);
      return 1;
    }
    if (result.status !== 0 || !requireAllRun || tapFile === undefined) {
      return result.status ?? 1;
    }
    let tap;
    try {
      tap = readFileSync(tapFile, "utf8");
    } catch (error) {
      console.error(`run-tests: could not read the TAP report: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    const reason = notAllRun(
      tap,
      rest.filter((entry) => !entry.startsWith("--")),
    );
    if (reason === null) {
      return 0;
    }
    console.error(`::error title=${name}: tests did not all run::${reason}`);
    return 1;
  } finally {
    if (scratch !== undefined) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
