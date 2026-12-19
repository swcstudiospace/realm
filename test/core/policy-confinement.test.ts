// The confinement overlay at policy load (Realm 20, E4): the overlay is a separate file merged by loadPolicyFile, the
// base policy file is never written, and a configured overlay that is missing, malformed or widening fails the load.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileFor } from "../../src/capability/admit.js";
import { derive, inventoryOf } from "../../src/core/confinement-derive.js";
import { confinementDigest, parseConfinementGraph, renderConfinementOverlay } from "../../src/core/confinement-graph.js";
import { RealmError } from "../../src/core/errors.js";
import { loadBasePolicyFile, loadPolicyFile } from "../../src/core/policy.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };

interface Layout {
  readonly dir: string;
  readonly workspace: string;
  readonly policyPath: string;
  readonly overlayPath: string;
}

function layout(t: TestContext): Layout {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-confinement-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  return { dir, workspace, policyPath: join(dir, "policy.json"), overlayPath: join(dir, "overlay.json") };
}

function writePolicy(l: Layout, extra: object = {}): void {
  writeFileSync(
    l.policyPath,
    JSON.stringify({
      mode: "fail-closed",
      workspaceRoots: [l.workspace],
      egressAllow: [GITHUB, NPM],
      shellEnabled: true,
      confinement: { overlayPath: l.overlayPath },
      ...extra,
    }),
  );
}

// The two-phase graph the overlay is derived from.
function graphTextOf(l: Layout): string {
  return JSON.stringify({
    version: 1,
    phases: [
      { id: "fetch", justification: "sources", needs: { hosts: [GITHUB], paths: [join(l.workspace, "src")], tools: ["fs.read"] } },
      { id: "install", justification: "deps", needs: { hosts: [NPM], paths: [l.workspace], tools: ["fs.read", "fs.write"] } },
    ],
    edges: [{ from: "fetch", to: "install" }],
  });
}

// The overlay a two-phase graph derives against the policy file as written.
function writeOverlay(l: Layout): void {
  const result = derive(parseConfinementGraph(graphTextOf(l)), loadBasePolicyFile(l.policyPath));
  assert.equal(result.ok, true);
  writeFileSync(l.overlayPath, renderConfinementOverlay(result.overlay));
}

function isRealmError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("E4: loadPolicyFile merges the overlay by intersection and never writes the policy or the overlay", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  const policyBytes = readFileSync(l.policyPath);
  const overlayBytes = readFileSync(l.overlayPath);
  const merged = loadPolicyFile(l.policyPath);
  assert.deepEqual(merged.egressAllow, [GITHUB], "the session starts in the initial phase's contract");
  assert.deepEqual(merged.workspaceRoots, [l.workspace, join(l.workspace, "src")]);
  assert.equal(merged.shellEnabled, false);
  assert.equal(merged.mode, "fail-closed");
  assert.deepEqual(merged.capabilityTokens?.ceiling, ["daemon.attach", "fs.read", "fs.write"]);
  assert.equal(merged.confinement?.overlayPath, l.overlayPath);
  assert.deepEqual(merged.confinement.resolved?.phases.map((phase) => [phase.id, phase.egress]), [["fetch", [GITHUB]], ["install", [NPM]]]);
  assert.deepEqual(readFileSync(l.policyPath), policyBytes, "the policy file bytes are unchanged by the load");
  assert.deepEqual(readFileSync(l.overlayPath), overlayBytes);
  const base = loadBasePolicyFile(l.policyPath);
  assert.deepEqual(base.egressAllow, [GITHUB, NPM], "the base load is the file's own policy");
  assert.equal(base.shellEnabled, true);
  assert.equal(base.confinement?.resolved, undefined);
  assert.deepEqual(readFileSync(l.policyPath), policyBytes);
});

void test("E4: the overlay's capability ceiling narrows every host's token profile and adds none", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  assert.deepEqual(profileFor(loadPolicyFile(l.policyPath), "claude"), ["daemon.attach", "fs.read", "fs.write"]);
  assert.equal(profileFor(loadBasePolicyFile(l.policyPath), "claude").length, 9);
});

void test("E4: a policy that names no overlay loads exactly as before", (t) => {
  const l = layout(t);
  writePolicy(l, { confinement: undefined });
  const policy = loadPolicyFile(l.policyPath);
  assert.deepEqual(policy.egressAllow, [GITHUB, NPM]);
  assert.equal(policy.confinement, undefined);
  assert.equal(policy.capabilityTokens?.ceiling, undefined);
  assert.equal(policy.shellEnabled, true);
});

void test("E4: an overlay that widens any grant of the policy fails the load with POLICY_DENIED", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  const overlay = JSON.parse(readFileSync(l.overlayPath, "utf8")) as { egressAllow: object[] };
  overlay.egressAllow.push({ host: "evil.example.com", port: 443 });
  writeFileSync(l.overlayPath, JSON.stringify(overlay));
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"));
  // Narrowing the policy after the overlay was derived leaves the overlay widening it: the load refuses until re-derived.
  writeOverlay(l);
  writePolicy(l, { egressAllow: [GITHUB] });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"));
});

void test("E4: a configured overlay that is absent, relative, inside a workspace root or malformed never leaves the confinement off", (t) => {
  const l = layout(t);
  writePolicy(l);
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "absent");
  writePolicy(l, { confinement: { overlayPath: "overlay.json" } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "relative");
  const inside = join(l.workspace, "overlay.json");
  writePolicy(l, { confinement: { overlayPath: inside } });
  writeFileSync(inside, "{}");
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "inside a workspace root");
  writePolicy(l);
  writeFileSync(l.overlayPath, "{");
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"), "malformed");
});

void test("E4: the policy file cannot name the fields the merge resolves, and the confinement key is closed", (t) => {
  const l = layout(t);
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, resolved: { initial: "x", phases: [], edges: [] } } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"));
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, extra: true } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"));
  writePolicy(l, { capabilityTokens: { ceiling: ["fs.read"] } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"));
});

void test("FF-C-4: an overlay with capabilityTokens.mode off is refused, because the ceiling would never be applied", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  assert.ok(loadPolicyFile(l.policyPath).capabilityTokens?.ceiling !== undefined);
  writePolicy(l, { capabilityTokens: { mode: "off" } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"));
});

void test("FF-C-6: an overlay root that is a symlink out of the base root is judged where it leads, and refused as a widening", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  const outside = join(l.dir, "elsewhere");
  mkdirSync(outside);
  const link = join(l.workspace, "proj");
  symlinkSync(outside, link);
  const overlay: unknown = JSON.parse(readFileSync(l.overlayPath, "utf8"));
  assert.ok(typeof overlay === "object" && overlay !== null);
  writeFileSync(l.overlayPath, JSON.stringify({ ...overlay, workspaceRoots: [l.workspace, link] }));
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"));
});

void test("FF-C-6: a base root that is itself a symlink is canonicalised, so an overlay naming its real path still narrows it", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  const linkedBase = join(l.dir, "ws-link");
  symlinkSync(l.workspace, linkedBase);
  writePolicy(l, { workspaceRoots: [linkedBase] });
  const merged = loadPolicyFile(l.policyPath);
  assert.deepEqual(merged.workspaceRoots, [l.workspace, join(l.workspace, "src")]);
});

void test("FF-C-5: an overlay derived against another policy than the one on disk is refused at load, even though it still narrows it", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  assert.ok(loadPolicyFile(l.policyPath).capabilityTokens?.ceiling !== undefined);
  writePolicy(l, { egressAllow: [GITHUB, NPM, { host: "example.org", port: 443 }] });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"));
  writeOverlay(l);
  assert.ok(loadPolicyFile(l.policyPath).capabilityTokens?.ceiling !== undefined, "re-derived against the policy on disk, it loads");
});

void test("FF-C-5: with confinement.graphPath the overlay must be the digest of that graph", (t) => {
  const l = layout(t);
  const graphPath = join(l.dir, "graph.json");
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, graphPath } });
  writeOverlay(l);
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "the named graph is absent");
  writeFileSync(graphPath, graphTextOf(l));
  const merged = loadPolicyFile(l.policyPath);
  assert.equal(merged.confinement?.graphPath, graphPath, "the key survives the merge");
  writeFileSync(graphPath, graphTextOf(l).replace("deps", "something else"));
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "another graph than the one the overlay was derived from");
  writeFileSync(graphPath, "{");
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"), "a malformed graph");
});

void test("FF-C-5: with confinement.parityPath a grant the inventory does not admit fails the load, though the policy and the overlay both hold it", (t) => {
  const l = layout(t);
  const parityPath = join(l.dir, "parity.json");
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, parityPath } });
  writeOverlay(l);
  const all = inventoryOf(loadBasePolicyFile(l.policyPath)).grants.map((grant) => grant.id);
  const parityOf = (grants: readonly string[]): string =>
    JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants, digest: confinementDigest([...grants].sort()) });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "the named inventory is absent");
  writeFileSync(parityPath, parityOf(all));
  const merged = loadPolicyFile(l.policyPath);
  assert.equal(merged.confinement?.parityPath, parityPath, "the key survives the merge");
  assert.deepEqual(merged.egressAllow, [GITHUB]);
  writeFileSync(parityPath, parityOf(all.filter((id) => id !== "egress:registry.npmjs.org:443")));
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "the overlay keeps npm for its install phase");
  writeFileSync(parityPath, "{");
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"), "a malformed inventory");
  const inside = join(l.workspace, "parity.json");
  writeFileSync(inside, parityOf(all));
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, parityPath: inside } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("POLICY_DENIED"), "an inventory inside a workspace root the agent can write");
});

void test("FF-C-3: confinement.requireBindingReceipt is an optional boolean that survives the overlay merge, and is off when absent", (t) => {
  const l = layout(t);
  writePolicy(l);
  writeOverlay(l);
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, requireBindingReceipt: true } });
  assert.equal(loadPolicyFile(l.policyPath).confinement?.requireBindingReceipt, true);
  writePolicy(l);
  assert.equal(loadPolicyFile(l.policyPath).confinement?.requireBindingReceipt, undefined, "absent means the switch asks for no receipt");
  writePolicy(l, { confinement: { overlayPath: l.overlayPath, requireBindingReceipt: "yes" } });
  assert.throws(() => loadPolicyFile(l.policyPath), isRealmError("SCHEMA_INVALID"));
});
