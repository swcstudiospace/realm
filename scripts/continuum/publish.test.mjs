// publish.py token extraction: terminators and token-file whitespace (needs python3, stdlib only here).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const test = nodeTest;

function py(code, env = {}) {
  return execFileSync("python3", ["-c", code], { encoding: "utf8", env: { ...process.env, ...env } }).trim();
}
const LOAD = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("publish_mod", ${JSON.stringify(join(HERE, "publish.py"))})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
`;

test("unquoted token stops at ; , and } terminators", () => {
  for (const [conf, expected] of [
    ["authorization { token: abc; }", "abc"],
    ["authorization { token: abc, }", "abc"],
    ["authorization { token: abc }", "abc"],
    ["authorization { token: abc#xyz }", "abc#xyz"],
    ["authorization { token: abc,# comment\n token: fake }", "abc"],
    ["authorization { token: abc,// comment\n token: fake }", "abc"],
  ]) {
    const scope = py(`${LOAD}print(mod._top_level_token(mod._authorization_scope(${JSON.stringify(conf)})))`);
    assert.equal(scope, expected, conf);
  }
});

test("token key matches only at a boundary, not inside a longer key/value word", () => {
  for (const [conf, expected] of [
    ["authorization { mytoken: wrong; token: right }", "right"],
    ["authorization { name: xtoken:zz; token: right }", "right"],
    ["authorization { token: right; mytoken: wrong }", "right"],
  ]) {
    const scope = py(`${LOAD}print(mod._top_level_token(mod._authorization_scope(${JSON.stringify(conf)})))`);
    assert.equal(scope, expected, conf);
  }
});

test("quoted token Go-like escapes are decoded", () => {
  const scope = py(`${LOAD}print(repr(mod._top_level_token(mod._authorization_scope('authorization { token: "a\\\\nb\\\\t\\\\"c\\\\\\\\d\\\\x41" }'))))`);
  assert.equal(scope, String.raw`'a\nb\t"c\\dA'`);
});

test("token file trailing whitespace from editors is stripped, not wedging", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "continuum-publish-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "token");
  writeFileSync(file, "secret-token \n");
  const token = py(`${LOAD}print(mod.extract_token())`, { CONTINUUM_NATS_TOKEN_FILE: file });
  assert.equal(token, "secret-token");
  // Leading spaces are part of the token and must survive (only trailing editor whitespace is stripped).
  writeFileSync(file, "secret-token\t\n");
  assert.equal(py(`${LOAD}print(mod.extract_token())`, { CONTINUUM_NATS_TOKEN_FILE: file }), "secret-token");
  writeFileSync(file, "  lead-token\n");
  assert.equal(py(`${LOAD}print(repr(mod.extract_token()))`, { CONTINUUM_NATS_TOKEN_FILE: file }), "'  lead-token'");
});

test("authorization block search is string-aware and } is a token boundary", () => {
  const scopeOf = (conf) => py(`${LOAD}print(mod._top_level_token(mod._authorization_scope(${JSON.stringify(conf)})))`);
  // A quoted value containing a fake authorization block must not win over the real one.
  assert.equal(scopeOf('description: "x\\nauthorization { token: fake }"\nauthorization { token: real }'), "real");
  // token immediately after a nested block's closing brace on the same line.
  assert.equal(scopeOf("authorization { users { name: x }token: right }"), "right");
});
