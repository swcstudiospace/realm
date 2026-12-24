// The confinement proof on demand (Realm 20, E16): the evidence the daemon gathers (the policy file and its overlay, the
// hardening verdict of the live container, the rules in force, the break-glass grants) and the proof it issues from it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type Policy, type SessionRecord } from "../../src/contract/validate.js";
import { breakGlassConfigOf } from "../../src/core/break-glass.js";
import { derive } from "../../src/core/confinement-derive.js";
import { parseConfinementGraph, renderConfinementOverlay } from "../../src/core/confinement-graph.js";
import { verifyConfinementProof } from "../../src/core/confinement-proof.js";
import { makeRealmError } from "../../src/core/errors.js";
import { BreakGlass } from "../../src/daemon/break-glass.js";
import {
  buildConfinementProof,
  runConfinementProof,
  sandboxEvidenceOver,
  type ConfinementProofDeps,
} from "../../src/daemon/confinement-proof.js";
import type { RealmHandle } from "../../src/realm/compose.js";
import type { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";
import type { ReapVerdict } from "../../src/session/reap.js";

const SESSION = "p0123456789ab";
const GITHUB = { host: "github.com", port: 443 };
const EVIL = { host: "evil.example.org", port: 443 };
const IMAGE = `registry.example.org/realm/sandbox@sha256:${"a".repeat(64)}`;
const NOW = new Date("2026-12-19T10:00:00.000Z");

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok);
  return result.value;
}

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-proof-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const GRAPH = JSON.stringify({
  version: 1,
  phases: [{ id: "build", justification: "the whole task", needs: { hosts: [GITHUB], paths: ["/ws/src"], tools: ["fs.read"] } }],
  edges: [],
});

// The overlay the graph derives against a base that holds github.com:443 and the /ws root.
function overlayOver(base: Policy): { readonly text: string; readonly widenedText: string } {
  const result = derive(parseConfinementGraph(GRAPH), base);
  assert.equal(result.ok, true);
  const widened = {
    ...result.overlay,
    egressAllow: [...result.overlay.egressAllow, EVIL],
    phases: result.overlay.phases.map((phase) => ({ ...phase, egress: [...phase.egress, EVIL] })),
  };
  return { text: renderConfinementOverlay(result.overlay), widenedText: `${JSON.stringify(widened, null, 2)}\n` };
}

function baseWith(overlayPath: string | undefined): Policy {
  return policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB], ...(overlayPath === undefined ? {} : { confinement: { overlayPath } }) });
}

const SESSION_ACTIVE = { state: "active", egress: undefined } as const;

function comparisonCheck(proof: Awaited<ReturnType<typeof buildConfinementProof>>): string | undefined {
  const check = proof.checks.find((entry) => entry.id === "comparison");
  return check === undefined ? undefined : `${check.status}:${check.detail}`;
}

void test("E16: with no overlay the comparison is a pass: the policy file's grants are the confinement", async () => {
  const proof = await buildConfinementProof(depsOf({ readBasePolicy: () => baseWith(undefined) }), SESSION, SESSION_ACTIVE);
  assert.deepEqual(proof.comparison, { overlay: false, reproduced: 0, tightened: 0, widened: 0, widenedGrants: [] });
  assert.equal(comparisonCheck(proof)?.startsWith("pass:"), true);
});

void test("E16: a policy file that cannot be read now is unproven, not a pass", async () => {
  const proof = await buildConfinementProof(
    depsOf({
      readBasePolicy: () => {
        throw makeRealmError("POLICY_DENIED");
      },
    }),
    SESSION,
    SESSION_ACTIVE,
  );
  assert.equal(proof.comparison, null);
  assert.equal(comparisonCheck(proof), "unproven:policy-file-unreadable");
});

void test("E16: the overlay is compared with the policy file's grants: narrowing passes, widening fails, an unreadable overlay fails", async (t) => {
  const dir = scratch(t);
  const { text, widenedText } = overlayOver(baseWith(undefined));
  const narrowing = join(dir, "narrow.json");
  const widening = join(dir, "widen.json");
  const malformed = join(dir, "bad.json");
  writeFileSync(narrowing, text);
  writeFileSync(widening, widenedText);
  writeFileSync(malformed, "{");
  const prove = (overlayPath: string): ReturnType<typeof buildConfinementProof> =>
    buildConfinementProof(depsOf({ readBasePolicy: () => baseWith(overlayPath) }), SESSION, SESSION_ACTIVE);
  const ok = await prove(narrowing);
  assert.equal(ok.comparison?.overlay, true);
  assert.equal(ok.comparison.widened, 0);
  assert.equal(comparisonCheck(ok)?.startsWith("pass:"), true);
  const wide = await prove(widening);
  assert.equal(wide.comparison?.widened, 1);
  assert.deepEqual(wide.comparison.widenedGrants, ["egress:evil.example.org:443"]);
  assert.equal(comparisonCheck(wide)?.startsWith("fail:"), true);
  assert.equal(wide.verdict, "FAIL");
  assert.equal(comparisonCheck(await prove(malformed)), "fail:overlay-unreadable-SCHEMA_INVALID");
  assert.equal(comparisonCheck(await prove(join(dir, "missing.json"))), "fail:overlay-unreadable-SCHEMA_INVALID");
  assert.equal(comparisonCheck(await prove("relative/overlay.json")), "fail:overlay-unreadable-POLICY_DENIED");
});

const RECORD: SessionRecord = {
  realmId: "r1",
  sessionId: SESSION,
  workspaceRoot: "/ws",
  state: "active",
  controlSocketPath: "/run/control.sock",
  containerId: "c1",
};

function sandboxWith(overrides: {
  readonly record?: SessionRecord | null;
  readonly loadFails?: boolean;
  readonly inspect?: () => Promise<Readonly<Record<string, unknown>> | null>;
  readonly verdict?: ReapVerdict;
  readonly timeoutMs?: number;
}): ReturnType<typeof sandboxEvidenceOver> {
  return sandboxEvidenceOver({
    store: {
      load: () => {
        if (overrides.loadFails === true) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return overrides.record === undefined ? RECORD : overrides.record;
      },
    },
    libpod: { inspectContainer: overrides.inspect ?? ((): Promise<Readonly<Record<string, unknown>> | null> => Promise.resolve({ Id: "c1" })) },
    verdict: (): Promise<ReapVerdict> => Promise.resolve(overrides.verdict ?? { ok: true }),
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
  });
}

void test("E16: the sandbox evidence is the hardening verdict over the live container", async () => {
  assert.deepEqual(await sandboxWith({})(SESSION), { kind: "verified" });
  assert.deepEqual(await sandboxWith({ verdict: { ok: false, property: "privileged", causeCode: "OPENSHELL_START_FAILED" } })(SESSION), {
    kind: "failed",
    property: "privileged",
  });
});

void test("E16: with no container to inspect, or one that cannot be read, the sandbox is unproven", async () => {
  assert.deepEqual(await sandboxWith({ record: null })(SESSION), { kind: "unproven", reason: "no-container" });
  assert.deepEqual(await sandboxWith({ record: { ...RECORD, containerId: null } })(SESSION), { kind: "unproven", reason: "no-container" });
  assert.deepEqual(await sandboxWith({ loadFails: true })(SESSION), { kind: "unproven", reason: "unreadable" });
  assert.deepEqual(
    await sandboxWith({
      inspect: () => Promise.reject(makeRealmError("PODMAN_MACHINE_DOWN")),
    })(SESSION),
    { kind: "unproven", reason: "unreadable" },
  );
  assert.deepEqual(
    await sandboxWith({ inspect: () => new Promise<never>(() => undefined), timeoutMs: 20 })(SESSION),
    { kind: "unproven", reason: "unreadable" },
    "an inspect that never answers is bounded",
  );
});

const POLICY = policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB], breakGlass: { enabled: true, ceiling: ["registry.npmjs.org:443"] } });

// The deps a CLI with no daemon builds: no break-glass service.
function noDaemonDeps(): ConfinementProofDeps {
  return {
    policy: POLICY,
    policyPath: "p",
    image: IMAGE,
    clock: () => NOW,
    sandbox: () => Promise.resolve({ kind: "verified" }),
    readBasePolicy: () => baseWith(undefined),
  };
}

// The deps a daemon builds: with a break-glass service that has no live grant.
function depsOf(overrides: Partial<ConfinementProofDeps> = {}): ConfinementProofDeps {
  return {
    ...noDaemonDeps(),
    breakGlass: { config: breakGlassConfigOf(POLICY), liveFor: () => [], widenEgress: (_session, rules) => rules },
    ...overrides,
  };
}

function contractsOver(
  rules: readonly { readonly host: string; readonly port: number }[],
  sandboxState: ReturnType<PhaseEgressContracts["sandboxState"]> = { sandboxPhase: null, appliedToSandbox: false },
): Pick<PhaseEgressContracts, "current" | "effective" | "sandboxState"> {
  return { current: () => ({ phase: "fetch", rules, next: [] }), effective: () => rules, sandboxState: () => sandboxState };
}

void test("E16: an active session whose container the verifier accepts earns a PASS proof", async () => {
  const proof = await buildConfinementProof(depsOf(), SESSION, { state: "active", egress: contractsOver([GITHUB]) });
  assert.equal(proof.verdict, "PASS");
  assert.equal(proof.sessionId, SESSION);
  assert.equal(proof.imageDigest, "a".repeat(64));
  assert.deepEqual(proof.egress, { phase: "fetch", rules: ["github.com:443"], breakGlass: [] });
  assert.equal(verifyConfinementProof(proof).accepted, true);
});

void test("FF-C-1: a sandbox rendered from another phase than the one in force leaves the egress check unproven, never PASS", async () => {
  const stale = await buildConfinementProof(depsOf(), SESSION, {
    state: "active",
    egress: contractsOver([GITHUB], { sandboxPhase: "install", appliedToSandbox: false }),
  });
  assert.equal(stale.verdict, "UNPROVEN");
  assert.equal(stale.checks.find((check) => check.id === "egress")?.detail, "phase-not-applied-to-sandbox");
  const applied = await buildConfinementProof(depsOf(), SESSION, {
    state: "active",
    egress: contractsOver([GITHUB], { sandboxPhase: "fetch", appliedToSandbox: true }),
  });
  assert.equal(applied.verdict, "PASS");
});

void test("E16: an inactive, absent or disconnected session yields a proof with the sandbox unproven, never PASS", async () => {
  let asked = 0;
  const sandbox: ConfinementProofDeps["sandbox"] = () => {
    asked += 1;
    return Promise.resolve({ kind: "verified" });
  };
  const deps = depsOf({ sandbox });
  const sandboxOf = (proof: Awaited<ReturnType<typeof buildConfinementProof>>): string | undefined =>
    proof.checks.find((check) => check.id === "sandbox")?.detail;
  const connecting = await buildConfinementProof(deps, SESSION, { state: "connecting", egress: undefined });
  const absent = await buildConfinementProof(deps, SESSION, undefined);
  const disconnected = await buildConfinementProof({ ...noDaemonDeps(), sandbox }, SESSION, "no-daemon");
  assert.equal(sandboxOf(connecting), "not-active");
  assert.equal(sandboxOf(absent), "no-session");
  assert.equal(sandboxOf(disconnected), "no-daemon");
  for (const proof of [connecting, absent, disconnected]) {
    assert.equal(proof.verdict, "UNPROVEN");
    assert.equal(proof.checks.find((check) => check.id === "sandbox")?.status, "unproven");
    assert.equal(verifyConfinementProof(proof).verdict, "UNPROVEN");
  }
  assert.equal(asked, 0, "no container is inspected for a session that is not active");
  assert.equal(absent.egress, null);
  assert.equal(disconnected.breakGlass, null, "with no daemon the break-glass grants cannot be known");
  assert.equal(connecting.breakGlass?.enabled, true, "a daemon reports the feature state");
});

void test("E16: a hardening failure is a FAIL proof that names the property", async () => {
  const proof = await buildConfinementProof(depsOf({ sandbox: () => Promise.resolve({ kind: "failed", property: "rootless" }) }), SESSION, {
    state: "active",
    egress: undefined,
  });
  assert.equal(proof.verdict, "FAIL");
  assert.equal(proof.checks.find((check) => check.id === "sandbox")?.detail, "hardening-failed-rootless");
});

void test("E16: a policy file that cannot be read, or an overlay that widens it, is reported (unproven, FAIL)", async (t) => {
  const unreadable = await buildConfinementProof(
    depsOf({
      readBasePolicy: () => {
        throw makeRealmError("POLICY_DENIED");
      },
    }),
    SESSION,
    { state: "active", egress: undefined },
  );
  assert.equal(unreadable.verdict, "UNPROVEN");
  assert.deepEqual(
    unreadable.checks.filter((check) => check.status === "unproven").map((check) => check.id),
    ["comparison", "egress"],
  );
  const dir = scratch(t);
  const widening = join(dir, "widen.json");
  writeFileSync(widening, overlayOver(baseWith(undefined)).widenedText);
  const widened = await buildConfinementProof(depsOf({ readBasePolicy: () => baseWith(widening) }), SESSION, { state: "active", egress: undefined });
  assert.equal(widened.verdict, "FAIL");
  assert.deepEqual(widened.comparison?.widenedGrants, ["egress:evil.example.org:443"]);
});

void test("E16: a live break-glass grant is part of the proof, and its expiry takes it out again", async (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let nowMs = NOW.getTime();
  const policy = policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB], breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: ["registry.npmjs.org:443"] } });
  const service = new BreakGlass({
    stateDir,
    config: breakGlassConfigOf(policy),
    protectedPaths: [stateDir],
    uid: 1000,
    clock: () => new Date(nowMs),
    audit: () => undefined,
    logger: { warn: () => undefined },
    timer: () => () => undefined,
  });
  const deps = depsOf({ policy, breakGlass: service, clock: () => new Date(nowMs) });
  const session = { state: "active", egress: undefined } as const;
  const before = await buildConfinementProof(deps, SESSION, session);
  service.approve(SESSION, service.request(SESSION, { grant: "registry.npmjs.org:443", reason: "lockfile", ttlSeconds: 300 }).id);
  const during = await buildConfinementProof(deps, SESSION, session);
  assert.equal(during.verdict, "PASS");
  assert.deepEqual(during.egress?.rules, ["github.com:443", "registry.npmjs.org:443"], "the rules in force include the grant");
  assert.deepEqual(during.egress.breakGlass, ["registry.npmjs.org:443"]);
  assert.deepEqual(during.breakGlass?.active.map((grant) => grant.grant), ["registry.npmjs.org:443"]);
  assert.notEqual(during.policyDigest, before.policyDigest);
  nowMs += 301_000;
  const after = await buildConfinementProof(deps, SESSION, session);
  assert.deepEqual(after.egress?.rules, ["github.com:443"], "an expired grant is gone, even with the timer not fired");
  assert.deepEqual(after.breakGlass?.active, []);
  assert.equal(after.policyDigest, before.policyDigest, "the effective policy is the pre-grant policy again");
});

void test("E16: the control method answers with a proof that verifies, for an admitted session and for none", async () => {
  const live = await runConfinementProof(3, depsOf(), {
    sessionId: SESSION,
    entry: { handle: { controller: { snapshot: () => ({ state: "active" }) }, egress: undefined } as unknown as Pick<RealmHandle, "controller" | "egress"> },
  });
  assert.equal(live.id, 3);
  assert.equal(verifyConfinementProof(live.result).accepted, true);
  const none = await runConfinementProof(4, depsOf(), { sessionId: SESSION, entry: null });
  assert.equal(verifyConfinementProof(none.result).verdict, "UNPROVEN");
});
