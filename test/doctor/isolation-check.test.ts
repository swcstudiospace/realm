// The isolation-tier doctor item (v19.0, FAB-01..03): the pass shape, the tier named in the
// detail for both tiers, the null fix, and no policy path or root value in the text.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import { isolationCheck } from "../../src/doctor/isolation-check.js";

function policyFor(extra: Record<string, unknown> = {}): Policy {
  const result = validate("policy", { mode: "fail-closed", ...extra });
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

void test("isolation-check: a policy with no isolation key passes and names the workspace tier", () => {
  const result = isolationCheck(policyFor());
  assert.equal(result.id, "isolation");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /tier workspace/);
});

void test("isolation-check: a standard-tier policy passes and names the tier and air-gapped egress", () => {
  const result = isolationCheck(policyFor({ workspaceRoots: ["/srv/server"], isolation: { tier: "standard" } }));
  assert.equal(result.id, "isolation");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /tier standard/);
  assert.match(result.detail, /deny-all/);
  assert.match(result.detail, /loopback Substrate MCP bridge/);
});

void test("isolation-check: the detail carries no policy path or root value", () => {
  const secretRoot = "/srv/hidden-root-value-7f3a";
  const result = isolationCheck(
    policyFor({ workspaceRoots: [secretRoot], isolation: { tier: "standard", standardRoots: [secretRoot] } }),
  );
  const text = `${result.detail}\n${result.fix ?? ""}`;
  assert.equal(text.includes(secretRoot), false, text);
  assert.equal(text.includes("/"), false, text);
});
