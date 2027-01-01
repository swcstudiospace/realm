// Isolation tiers (v19.0, FAB-01..03): the policy fixture, the defaults, the widening refusal,
// multi-root containment with realpath and symlink checks, the air-gapped egress contract,
// the status view and the session execution refusal.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type IsolationPolicy, type IsolationTier, type Policy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import {
  admitIsolationTier,
  isolationEgressOf,
  isolationPolicyOf,
  isolationRootsOf,
  isolationStatusOf,
} from "../../src/core/isolation.js";
import { assertInsideAnyRoot, isInsideAnyRoot } from "../../src/fs/root.js";
import type { AgentOsSupervisor } from "../../src/runtime/agentos.js";
import type { OpenShellRunner } from "../../src/runtime/openshell.js";
import { SessionExecution, type SessionContainers } from "../../src/runtime/session-execution.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-isolation-")));
const serverRoot = join(base, "server");
const siblingRoot = join(base, "other");
const outsideRoot = join(base, "outside");
const workspaceRoot = join(serverRoot, "project");
for (const dir of [serverRoot, siblingRoot, outsideRoot, workspaceRoot]) {
  mkdirSync(dir, { recursive: true });
}
const escapeLink = join(serverRoot, "escape");
symlinkSync(outsideRoot, escapeLink, "dir");
after(() => {
  rmSync(base, { recursive: true, force: true });
});

function validPolicy(extra: Record<string, unknown> = {}): Policy {
  const result = validate("policy", { mode: "fail-closed", ...extra });
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

function policyRejection(extra: Record<string, unknown>): string {
  const result = validate("policy", extra);
  if (result.ok) {
    assert.fail("expected SCHEMA_INVALID");
  }
  assert.equal(result.error.code, "SCHEMA_INVALID");
  return result.error.detail;
}

function isPathEscape(error: unknown): boolean {
  return error instanceof RealmError && error.code === "PATH_ESCAPE";
}

function isPolicyDenied(error: unknown): boolean {
  return error instanceof RealmError && error.code === "POLICY_DENIED";
}

void test("FAB-01: a policy fixture with isolation.tier standard validates and fills standardRoots", () => {
  const policy = validPolicy({ isolation: { tier: "standard" } });
  const isolation = policy.isolation;
  assert.ok(isolation !== undefined, "the validated policy carries the isolation key");
  assert.equal(isolation.tier, "standard");
  assert.deepEqual(isolation.standardRoots, []);
  assert.deepEqual(isolationPolicyOf(policy), { tier: "standard", standardRoots: [] });
});

void test("FAB-01: an unknown isolation tier is SCHEMA_INVALID at load", () => {
  const detail = policyRejection({ isolation: { tier: "server" } });
  assert.match(detail, /isolation/);
  assert.match(detail, /tier/);
});

void test("FAB-01: a missing isolation key resolves to the workspace tier", () => {
  const policy = validPolicy();
  assert.equal(policy.isolation?.tier, "workspace");
  assert.deepEqual(isolationPolicyOf(policy), { tier: "workspace", standardRoots: [] });
  const handBuilt: Policy = {
    mode: "fail-closed",
    workspaceRoots: [],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 1,
    toolQueueMs: 1,
  };
  assert.deepEqual(isolationPolicyOf(handBuilt), { tier: "workspace", standardRoots: [] });
});

void test("FAB-03: requesting standard without the policy key is POLICY_DENIED, and standard admits standard", () => {
  const workspacePolicy = validPolicy();
  assert.throws(() => { admitIsolationTier(workspacePolicy, "standard"); }, isPolicyDenied);
  admitIsolationTier(workspacePolicy, "workspace");
  const standardPolicy = validPolicy({ isolation: { tier: "standard" } });
  admitIsolationTier(standardPolicy, "standard");
  admitIsolationTier(standardPolicy, "workspace");
});

void test("FAB-03: standard admits the configured roots and refuses a path outside them with PATH_ESCAPE", () => {
  const policy = validPolicy({ isolation: { tier: "standard", standardRoots: [serverRoot] } });
  const roots = isolationRootsOf(policy, workspaceRoot);
  assert.deepEqual(roots, [serverRoot]);
  assert.equal(isInsideAnyRoot(roots, workspaceRoot), true);
  assert.equal(isInsideAnyRoot(roots, join(workspaceRoot, "new-file.txt")), true);
  assert.equal(isInsideAnyRoot(roots, outsideRoot), false);
  assert.equal(isInsideAnyRoot(roots, escapeLink), false, "a symlink pointing outside every root is refused");
  assert.throws(() => { assertInsideAnyRoot(roots, outsideRoot); }, isPathEscape);
  assert.throws(() => { assertInsideAnyRoot(roots, escapeLink); }, isPathEscape);
});

void test("standard tier falls back to workspaceRoots plus the pinned workspace root when standardRoots is empty", () => {
  const policy = validPolicy({
    workspaceRoots: [serverRoot, siblingRoot],
    isolation: { tier: "standard", standardRoots: [] },
  });
  const roots = isolationRootsOf(policy, workspaceRoot);
  assert.ok(roots.includes(serverRoot));
  assert.ok(roots.includes(siblingRoot));
  assert.ok(roots.includes(workspaceRoot));
  assert.equal(isInsideAnyRoot(roots, join(siblingRoot, "data")), true);
  assert.equal(isInsideAnyRoot(roots, outsideRoot), false);
});

void test("FAB-03: workspace tier admits only the pinned root and refuses another configured root", () => {
  const policy = validPolicy({ workspaceRoots: [serverRoot, siblingRoot], isolation: { tier: "workspace" } });
  const roots = isolationRootsOf(policy, workspaceRoot);
  assert.deepEqual(roots, [workspaceRoot]);
  assert.equal(isInsideAnyRoot(roots, workspaceRoot), true);
  assert.equal(isInsideAnyRoot(roots, join(workspaceRoot, "file.txt")), true);
  assert.equal(isInsideAnyRoot(roots, siblingRoot), false);
  assert.throws(() => { assertInsideAnyRoot(roots, join(siblingRoot, "data")); }, isPathEscape);
});

void test("FAB-02: standard keeps public egress deny-all with only the loopback Substrate bridge as a door", () => {
  const policy = validPolicy({
    egressAllow: [{ host: "github.com", port: 443 }],
    isolation: { tier: "standard" },
  });
  const egress = isolationEgressOf(policy, { url: "http://127.0.0.1:7410/mcp", token: "secret" });
  assert.equal(egress.tier, "standard");
  assert.deepEqual(egress.egressAllow, []);
  assert.deepEqual(egress.bridge, { host: "127.0.0.1", port: 7410 });

  const noBridge = isolationEgressOf(policy, undefined);
  assert.deepEqual(noBridge.egressAllow, []);
  assert.equal(noBridge.bridge, undefined);

  for (const url of [
    "http://10.0.0.5:7410/mcp",
    "http://user:pass@127.0.0.1:7410/mcp",
    "ftp://127.0.0.1:7410/mcp",
    "not a url",
  ]) {
    const denied = isolationEgressOf(policy, { url });
    assert.deepEqual(denied.egressAllow, [], url);
    assert.equal(denied.bridge, undefined, url);
  }

  const httpsDefault = isolationEgressOf(policy, { url: "https://localhost/mcp" });
  assert.deepEqual(httpsDefault.bridge, { host: "localhost", port: 443 });

  const workspacePolicy = validPolicy({ egressAllow: [{ host: "github.com", port: 443 }] });
  const workspace = isolationEgressOf(workspacePolicy, { url: "http://127.0.0.1:7410/mcp" });
  assert.equal(workspace.tier, "workspace");
  assert.deepEqual(workspace.egressAllow, [{ host: "github.com", port: 443 }]);
  assert.equal(workspace.bridge, undefined);
});

void test("isolationStatusOf reports the tier and roots for status", () => {
  const standard = validPolicy({ isolation: { tier: "standard", standardRoots: [serverRoot] } });
  assert.deepEqual(isolationStatusOf(standard, workspaceRoot), { tier: "standard", roots: [serverRoot] });
  assert.deepEqual(isolationStatusOf(standard), { tier: "standard", roots: [serverRoot] });
  const workspace = validPolicy({ workspaceRoots: [serverRoot] });
  assert.deepEqual(isolationStatusOf(workspace, workspaceRoot), { tier: "workspace", roots: [workspaceRoot] });
  assert.deepEqual(isolationStatusOf(workspace), { tier: "workspace", roots: [serverRoot] });
});

void test("FAB-03: session records accept an optional isolationTier and reject an unknown one", () => {
  const record = {
    realmId: "realm-1",
    sessionId: "session-1",
    workspaceRoot: "/work/project",
    state: "active",
    controlSocketPath: "/run/realm/session-1.sock",
    containerId: null,
    isolationTier: "standard",
  };
  const accepted = validate("sessionRecord", record);
  if (!accepted.ok) {
    assert.fail("expected the record with isolationTier to validate");
  }
  assert.deepEqual(accepted.value, record);
  const rejected = validate("sessionRecord", { ...record, isolationTier: "server" });
  if (rejected.ok) {
    assert.fail("expected SCHEMA_INVALID for an unknown isolationTier");
  }
  assert.equal(rejected.error.code, "SCHEMA_INVALID");
});

function executionFor(
  isolation: IsolationPolicy | undefined,
  workspaceRoots: readonly string[] | undefined,
  requestedTier?: IsolationTier,
): SessionExecution {
  const unexpected = (): Promise<never> => Promise.reject(new Error("no libpod call may run"));
  const libpod: SessionContainers = {
    info: unexpected,
    listContainersByLabel: unexpected,
    inspectContainer: unexpected,
    stopContainer: unexpected,
    removeContainer: unexpected,
  };
  const runner: OpenShellRunner = () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false });
  return new SessionExecution({
    libpod,
    runner,
    agentosFor: () => ({} as unknown as AgentOsSupervisor),
    config: {
      image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
      stateDir: join(base, "state"),
    },
    secretRoot: join(base, "secrets"),
    sandboxStateRoot: join(base, "sandboxes"),
    egressAllow: [],
    ...(isolation === undefined ? {} : { isolation }),
    ...(workspaceRoots === undefined ? {} : { workspaceRoots }),
    ...(requestedTier === undefined ? {} : { requestedTier }),
  });
}

void test("FAB-03: SessionExecution refuses a standard-tier workspace outside its roots with PATH_ESCAPE", async () => {
  const standard = validPolicy({ isolation: { tier: "standard", standardRoots: [serverRoot] } });
  const instance = executionFor(standard.isolation, standard.workspaceRoots);
  await assert.rejects(instance.create({ idempotencyKey: "sess-01", workspaceRoot: outsideRoot }), isPathEscape);

  const workspacePolicy = validPolicy();
  assert.throws(
    () => executionFor(workspacePolicy.isolation, workspacePolicy.workspaceRoots, "standard"),
    isPolicyDenied,
  );
});
