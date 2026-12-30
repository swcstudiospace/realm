import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./run-tests.mjs", import.meta.url));

/**
 * @param {string} body
 * @param {string[]} flags
 * @param {string} [beside] a file written next to the suite that the run is not given
 */
function runSuite(body, flags, beside) {
  const dir = mkdtempSync(join(tmpdir(), "run-tests-test-"));
  try {
    const file = join(dir, "sample.test.mjs");
    writeFileSync(file, `import { describe, test } from "node:test";\n${body}\n`);
    if (beside !== undefined) {
      writeFileSync(join(dir, beside), "");
    }
    const env = { ...process.env, GITHUB_ACTIONS: "true", REALM_TEST_RESULTS_DIR: join(dir, "results") };
    const result = spawnSync(process.execPath, [SCRIPT, ...flags, "sample", file], { cwd: dir, env, encoding: "utf8" });
    const tapFile = join(dir, "results", "sample.tap");
    return { ...result, tap: existsSync(tapFile) ? readFileSync(tapFile, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failing test is annotated with its name and location and recorded in the TAP report", () => {
  const result = runSuite('test("breaks, badly", () => { throw new Error("boom"); });', []);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^::error file=sample\.test\.mjs,line=\d+,title=breaks%2C badly::boom$/m);
  assert.match(result.tap, /^not ok 1 - breaks, badly/m);
});

test("--require-all-run fails a run that skips a test or a suite, or runs none", () => {
  for (const body of [
    'test("ran", () => {}); test("gated", { skip: "no runtime" }, () => {});',
    'test("ran", () => {}); describe("gated", { skip: true }, () => { test("inner", () => {}); });',
    'test("ran", () => {}); test("later", { todo: true }, () => {});',
    "",
  ]) {
    const result = runSuite(body, ["--require-all-run"]);
    assert.equal(result.status, 1, `${body}\n${result.stdout}`);
    assert.match(result.stderr, /tests did not all run/, body);
  }
});

test("--require-all-run passes when every test ran, and a skip is allowed without it", () => {
  assert.equal(runSuite('test("mentions # SKIP in its name", () => {});', ["--require-all-run"]).status, 0);
  assert.equal(runSuite('test("handles report.test.js", () => {});', ["--require-all-run"]).status, 0);
  assert.equal(runSuite('test("gated", { skip: "no runtime" }, () => {});', []).status, 0);
});

test("--require-all-run does not take a test named after another existing file for an empty file", () => {
  const result = runSuite('test("other.test.mjs", () => {});', ["--require-all-run"], "other.test.mjs");
  assert.equal(result.status, 0, result.stderr);
});

test("--require-all-run exits 1 without a stack trace when the TAP report cannot be read", () => {
  const remove = 'process.getBuiltinModule("node:fs").rmSync("results", { recursive: true });';
  const result = runSuite(`test("ran", () => { ${remove} });`, ["--require-all-run"]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /^run-tests: could not read the TAP report: ENOENT/m);
  assert.doesNotMatch(result.stderr, /^ +at /m);
});
