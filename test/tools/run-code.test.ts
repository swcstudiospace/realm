import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { requiredCapability } from "../../src/capability/admit.js";
import { validate } from "../../src/contract/validate.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { makeHarness, refusal, type Harness } from "../support/fake-tools.js";

// run_code end to end through the shared dispatcher: the frozen schema (exactly one of code or path, the language enum and
// the bounds), the exact exec argv handed to the runner, the exec.argv capability and an audit line that records the
// language, the code length and its sha256 but never the code text. The only fake is the OpenShell runner.

const LAUNCHER = "/usr/local/lib/realm/run-code";
const SENTINEL = "print('run-code-sentinel-7731')";

function expectDone(outcome: ToolOutcome): void {
  if (outcome.outcome !== "done" || outcome.tool !== "run_code") {
    assert.fail(`expected a done run_code, got ${JSON.stringify(outcome)}`);
  }
}

// The argv the runner was given after the in-sandbox watchdog wrapper (`realm-exec-wd <seconds>`).
function workloadOf(h: Harness): readonly string[] {
  const argv = h.runs[0]?.argv ?? [];
  const wrapper = argv.indexOf("realm-exec-wd");
  assert.ok(wrapper >= 0, "the runner got the watchdog wrapper");
  return argv.slice(wrapper + 2);
}

function accepts(call: unknown): boolean {
  return validate("tools", call).ok;
}

void test("run_code schema: the language enum, exactly one of code or path, and optional args are accepted", () => {
  for (const language of ["typescript", "python", "rust", "elixir", "php", "csharp"]) {
    assert.equal(accepts({ run_code: { language, code: "x" } }), true, `${language} with code`);
  }
  assert.equal(accepts({ run_code: { language: "python", path: "src/main.py" } }), true);
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: [] } }), true);
  assert.equal(accepts({ run_code: { language: "php", path: "a.php", args: ["one", "two"] } }), true);
  assert.equal(accepts({ run_code: { language: "python", code: "x".repeat(65536) } }), true, "the 65536-character bound is inclusive");
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: Array.from({ length: 32 }, () => "a") } }), true);
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: ["a".repeat(4096)] } }), true);
});

void test("run_code schema: both code and path, neither, an unknown language, a missing language and an extra key are refused", () => {
  assert.equal(accepts({ run_code: { language: "python", code: "x", path: "a.py" } }), false, "both");
  assert.equal(accepts({ run_code: { language: "python" } }), false, "neither");
  assert.equal(accepts({ run_code: { language: "ruby", code: "x" } }), false, "unknown language");
  assert.equal(accepts({ run_code: { language: "Python", code: "x" } }), false, "the enum is case-sensitive");
  assert.equal(accepts({ run_code: { code: "x" } }), false, "no language");
  assert.equal(accepts({ run_code: { language: "python", code: "x", shell: true } }), false, "extra key");
  assert.equal(accepts({ run_code: { language: "python", code: "x" }, exec: { argv: ["ls"] } }), false, "two tools in one call");
});

void test("run_code schema: oversize and malformed code, path and args are refused", () => {
  assert.equal(accepts({ run_code: { language: "python", code: "" } }), false, "empty code");
  assert.equal(accepts({ run_code: { language: "python", code: "x".repeat(65537) } }), false, "code over 65536");
  assert.equal(accepts({ run_code: { language: "python", path: "" } }), false, "empty path");
  assert.equal(accepts({ run_code: { language: "python", path: "a".repeat(4097) } }), false, "path over 4096");
  assert.equal(accepts({ run_code: { language: "python", path: "/etc/passwd" } }), false, "absolute path");
  assert.equal(accepts({ run_code: { language: "python", path: "../escape.py" } }), false, "path with a .. segment");
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: Array.from({ length: 33 }, () => "a") } }), false, "33 args");
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: ["a".repeat(4097)] } }), false, "an arg over 4096");
  assert.equal(accepts({ run_code: { language: "python", code: "x", args: [1] } }), false, "a non-string arg");
});

void test("run_code capability: every run_code call needs exec.argv, whatever its members", () => {
  assert.equal(requiredCapability({ run_code: { language: "python", code: "x" } }), "exec.argv");
  assert.equal(requiredCapability({ run_code: { language: "rust", path: "a.rs", args: ["x"] } }), "exec.argv");
  assert.equal(requiredCapability({ run_code: { shell: true } }), "exec.argv", "a shell member never selects exec.shell");
});

void test("run_code: an inline snippet reaches the runner as the launcher argv, with args after --", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ run_code: { language: "python", code: SENTINEL, args: ["one", "--two"] } });
  expectDone(outcome);
  assert.equal(h.runs.length, 1);
  assert.deepEqual(workloadOf(h), [LAUNCHER, "python", "--code", SENTINEL, "--", "one", "--two"]);
});

void test("run_code: a workspace file reaches the runner as --file, and no args means no -- separator", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ run_code: { language: "elixir", path: "lib/app.exs" } }));
  assert.deepEqual(workloadOf(h), [LAUNCHER, "elixir", "--file", "lib/app.exs"]);
});

void test("run_code: the audit pair records the language, the code length and its sha256, and never the code text", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ run_code: { language: "python", code: SENTINEL } }));
  assert.deepEqual(h.phases(), ["admission", "result"]);
  const lines = h.auditLines();
  assert.equal(lines[0]?.["tool"], "run_code");
  assert.equal(lines[1]?.["tool"], "run_code");
  const expected = {
    language: "python",
    codeBytes: Buffer.byteLength(SENTINEL, "utf8"),
    sha256: createHash("sha256").update(SENTINEL, "utf8").digest("hex"),
  };
  assert.deepEqual(lines[0]["execSummary"], expected);
  assert.deepEqual(lines[1]["execSummary"], expected);
  const text = h.auditText();
  assert.doesNotMatch(text, /run-code-sentinel-7731|realm-exec-wd|\/usr\/bin\/bash/);
});

void test("run_code: the audit line of a file run names the language and the path only", async (t) => {
  const h = makeHarness(t);
  expectDone(await h.dispatcher.call({ run_code: { language: "csharp", path: "src/Program.cs", args: ["secret-arg-5521"] } }));
  assert.deepEqual(h.auditLines()[0]?.["execSummary"], { language: "csharp", path: "src/Program.cs" });
  assert.doesNotMatch(h.auditText(), /secret-arg-5521/, "program args are not audited");
});

void test("run_code: it is refused outside active like exec, with nothing run and no admission line", async (t) => {
  const h = makeHarness(t, { state: "error" });
  const outcome = await h.dispatcher.call({ run_code: { language: "python", code: SENTINEL } });
  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.tool, "run_code");
  assert.equal(outcome.code, "REALM_NOT_ACTIVE");
  assert.equal(h.runs.length, 0);
  assert.deepEqual(h.phases(), []);
});

void test("run_code: a malformed call is refused SCHEMA_INVALID before admission, and an empty arg is refused too", async (t) => {
  const h = makeHarness(t);
  assert.deepEqual(await h.dispatcher.call({ run_code: { language: "python" } }), refusal(null, "SCHEMA_INVALID", false));
  assert.deepEqual(
    await h.dispatcher.call({ run_code: { language: "python", code: "x", args: [""] } }),
    refusal("run_code", "SCHEMA_INVALID", false),
    "an empty element cannot be an exec argv element",
  );
  assert.equal(h.runs.length, 0);
  assert.deepEqual(h.phases(), []);
});
