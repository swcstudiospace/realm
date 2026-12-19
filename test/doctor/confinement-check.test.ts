// The confinement doctor item (Realm 20, E4): it evaluates the overlay named by the policy against the policy file's own
// grants, as the loader does, and its detail names counts and kinds only.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../src/contract/validate.js";
import { derive, inventoryOf } from "../../src/core/confinement-derive.js";
import { confinementDigest, parseConfinementGraph, renderConfinementOverlay, type ConfinementOverlay } from "../../src/core/confinement-graph.js";
import { runChecks } from "../../src/doctor/checks.js";
import { confinementCheck, type ConfinementProbe } from "../../src/doctor/confinement-check.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };

const POLICY = (() => {
  const result = validate("policy", { workspaceRoots: ["/ws"], egressAllow: [GITHUB, NPM], shellEnabled: false });
  assert.ok(result.ok);
  return result.value;
})();
const INVENTORY = inventoryOf(POLICY);

function overlayOf(hosts: readonly object[]): ConfinementOverlay {
  const graph = JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "the task", needs: { hosts, paths: ["/ws"], tools: ["fs.read"] } }],
    edges: [],
  });
  return derive(parseConfinementGraph(graph), POLICY).overlay;
}

function overlayReading(overlay: ConfinementOverlay): ReturnType<ConfinementProbe> {
  return { kind: "overlay", overlay, inventory: INVENTORY };
}

void test("E4: no overlay configured passes, stating that nothing is narrowed and the external baseline is not consumed", () => {
  const cases: readonly Parameters<typeof confinementCheck>[0][] = [{}, { probe: () => ({ kind: "none" }) }];
  for (const options of cases) {
    const result = confinementCheck(options);
    assert.equal(result.id, "confinement");
    assert.equal(result.status, "pass");
    assert.equal(result.fix, null);
    assert.match(result.detail, /no confinement overlay is configured/);
    assert.match(result.detail, /external environment-parity baseline has not been consumed/);
  }
});

void test("E4: an overlay that narrows the policy passes with counts, and names no host or path", () => {
  const result = confinementCheck({ probe: () => overlayReading(overlayOf([GITHUB])) });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /1 phase\(s\)/);
  assert.match(result.detail, /none widened/);
  assert.doesNotMatch(result.detail, /github\.com|npmjs|\/ws/);
});

void test("E4: an overlay that widens a grant fails, naming the kinds and the fix, never the values", () => {
  const widened: ConfinementOverlay = { ...overlayOf([GITHUB]), egressAllow: [GITHUB, { host: "evil.example.com", port: 443 }] };
  const result = confinementCheck({ probe: () => overlayReading(widened) });
  assert.equal(result.status, "fail");
  assert.match(result.detail, /widens 1 grant\(s\) of the policy \(egress\)/);
  assert.match(result.detail, /POLICY_DENIED/);
  assert.doesNotMatch(result.detail, /evil/);
  assert.match(result.fix ?? "", /realm confinement derive/);
});

void test("E4: an unreadable overlay fails with its catalogue code, and a policy that cannot be loaded is not evaluated", () => {
  const failed = confinementCheck({ probe: () => ({ kind: "fault", code: "SCHEMA_INVALID" }) });
  assert.equal(failed.status, "fail");
  assert.match(failed.detail, /\(SCHEMA_INVALID\)/);
  const unloadable = confinementCheck({
    probe: () => {
      throw new Error("policy cannot be loaded");
    },
  });
  assert.equal(unloadable.status, "warn");
  assert.match(unloadable.detail, /not evaluated/);
});

void test("FF-C-5: the default probe fails an overlay derived against another policy, and reports the inventory consumed when one is named", (t) => {
  const { dir, workspace } = scratch(t);
  const policyPath = join(dir, "policy.json");
  const overlayPath = join(dir, "overlay.json");
  const parityPath = join(dir, "parity.json");
  const policy = { workspaceRoots: [workspace], egressAllow: [GITHUB, NPM], confinement: { overlayPath, parityPath } };
  writeFileSync(policyPath, JSON.stringify(policy));
  const base = validate("policy", policy);
  assert.ok(base.ok);
  const graph = JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "the task", needs: { hosts: [GITHUB], paths: [workspace], tools: ["fs.read"] } }],
    edges: [],
  });
  writeFileSync(overlayPath, renderConfinementOverlay(derive(parseConfinementGraph(graph), base.value).overlay));
  const grants = inventoryOf(base.value).grants.map((grant) => grant.id);
  writeFileSync(parityPath, JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants, digest: confinementDigest([...grants].sort()) }));
  const passed = confinementCheck({ policyPath });
  assert.equal(passed.status, "pass", passed.detail);
  assert.match(passed.detail, /held to the environment-parity inventory/);
  const without = grants.filter((id) => id !== "egress:github.com:443");
  writeFileSync(parityPath, JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants: without, digest: confinementDigest([...without].sort()) }));
  const widened = confinementCheck({ policyPath });
  assert.equal(widened.status, "fail");
  assert.match(widened.detail, /widens 1 grant\(s\) of the policy or of its environment-parity inventory \(egress\)/);
  writeFileSync(policyPath, JSON.stringify({ ...policy, egressAllow: [GITHUB, NPM, { host: "example.org", port: 443 }] }));
  writeFileSync(parityPath, JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants, digest: confinementDigest([...grants].sort()) }));
  const stale = confinementCheck({ policyPath });
  assert.equal(stale.status, "fail", "the loader refuses an overlay derived against another policy");
  assert.match(stale.detail, /\(POLICY_DENIED\)/);
});

function scratch(t: TestContext): { readonly dir: string; readonly workspace: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-confinement-doctor-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = join(dir, "ws");
  mkdirSync(workspace);
  return { dir, workspace };
}

void test("E4: the default probe reads the policy file and the overlay it names, and runChecks reports the item before host-plugins", async (t) => {
  const { dir, workspace } = scratch(t);
  const policyPath = join(dir, "policy.json");
  const overlayPath = join(dir, "overlay.json");
  const policy = { workspaceRoots: [workspace], egressAllow: [GITHUB, NPM], confinement: { overlayPath } };
  writeFileSync(policyPath, JSON.stringify(policy));
  assert.equal(confinementCheck({ policyPath }).status, "fail", "a configured overlay that is absent is a failure");
  const base = validate("policy", policy);
  assert.ok(base.ok);
  const graph = JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "the task", needs: { hosts: [GITHUB], paths: [workspace], tools: ["fs.read"] } }],
    edges: [],
  });
  writeFileSync(overlayPath, renderConfinementOverlay(derive(parseConfinementGraph(graph), base.value).overlay));
  const passed = confinementCheck({ policyPath });
  assert.equal(passed.status, "pass", passed.detail);
  writeFileSync(overlayPath, "{");
  const malformed = confinementCheck({ policyPath });
  assert.equal(malformed.status, "fail");
  assert.match(malformed.detail, /\(SCHEMA_INVALID\)/);
  writeFileSync(policyPath, "{");
  assert.equal(confinementCheck({ policyPath }).status, "warn", "an invalid policy file is the policy-file item's fault");
  writeFileSync(policyPath, JSON.stringify(policy));
  writeFileSync(overlayPath, renderConfinementOverlay(derive(parseConfinementGraph(graph), base.value).overlay));
  const emptyPath = join(dir, "empty-path");
  mkdirSync(emptyPath);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const results = await runChecks({
    policyPath,
    stateDir,
    env: { PATH: emptyPath, HOME: join(dir, "no-home") },
    runCommand: () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
    connectSocket: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
  });
  const ids = results.map((item) => item.id);
  assert.equal(ids.indexOf("confinement") + 1, ids.indexOf("host-plugins"));
  assert.equal(results.at(-1)?.id, "warm-pool", "no position counted from the end moved");
  assert.equal(ids.filter((id) => id === "confinement").length, 1);
});

void test("E4: the default probe reports a relative overlay path and an overlay inside a workspace root as the refusals the loader makes", (t) => {
  const { dir, workspace } = scratch(t);
  const policyPath = join(dir, "policy.json");
  const inside = join(workspace, "overlay.json");
  const policy = { workspaceRoots: [workspace], egressAllow: [GITHUB, NPM], confinement: { overlayPath: inside } };
  writeFileSync(policyPath, JSON.stringify(policy));
  const base = validate("policy", policy);
  assert.ok(base.ok);
  const graph = JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "the task", needs: { hosts: [GITHUB], paths: [workspace], tools: ["fs.read"] } }],
    edges: [],
  });
  writeFileSync(inside, renderConfinementOverlay(derive(parseConfinementGraph(graph), base.value).overlay));
  const contained = confinementCheck({ policyPath });
  assert.equal(contained.status, "fail");
  assert.match(contained.detail, /\(POLICY_DENIED\)/);
  writeFileSync(policyPath, JSON.stringify({ ...policy, confinement: { overlayPath: "overlay.json" } }));
  const relative = confinementCheck({ policyPath });
  assert.equal(relative.status, "fail");
  assert.match(relative.detail, /\(POLICY_DENIED\)/);
});

void test("FF-C-4: an overlay beside capabilityTokens.mode off fails, because its capability ceiling would not be enforced", (t) => {
  const { dir, workspace } = scratch(t);
  const policyPath = join(dir, "policy.json");
  const overlayPath = join(dir, "overlay.json");
  const policy = { workspaceRoots: [workspace], egressAllow: [GITHUB, NPM], confinement: { overlayPath } };
  const base = validate("policy", policy);
  assert.ok(base.ok);
  const graph = JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "the task", needs: { hosts: [GITHUB], paths: [workspace], tools: ["fs.read"] } }],
    edges: [],
  });
  writeFileSync(overlayPath, renderConfinementOverlay(derive(parseConfinementGraph(graph), base.value).overlay));
  writeFileSync(policyPath, JSON.stringify(policy));
  assert.equal(confinementCheck({ policyPath }).status, "pass");
  writeFileSync(policyPath, JSON.stringify({ ...policy, capabilityTokens: { mode: "off" } }));
  const off = confinementCheck({ policyPath });
  assert.equal(off.status, "fail");
  assert.match(off.detail, /capabilityTokens\.mode is not enforce/);
  assert.match(off.fix ?? "", /capabilityTokens\.mode to enforce/);
});
