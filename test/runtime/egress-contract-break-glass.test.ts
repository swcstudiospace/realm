// Per-phase egress contracts with break-glass grants (Realm 20, E20): the rules in force are the phase's contract plus the live
// grants, read on every call, and an expired grant leaves exactly the phase's own contract.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type EgressRule, type Policy, type ResolvedConfinement } from "../../src/contract/validate.js";
import { egressWidener, rootsWidened } from "../../src/daemon/seams.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };
const PYPI = { host: "pypi.org", port: 443 };

const RESOLVED: ResolvedConfinement = {
  initial: "fetch",
  phases: [
    { id: "fetch", justification: "sources", egress: [GITHUB] },
    { id: "install", justification: "deps", egress: [NPM] },
  ],
  edges: [{ from: "fetch", to: "install" }],
};

function contractsWith(grants: { rules: readonly EgressRule[] }): PhaseEgressContracts {
  return new PhaseEgressContracts({
    sessionId: "sess-egress",
    resolved: RESOLVED,
    audit: () => undefined,
    widen: (rules) => [...rules, ...grants.rules],
  });
}

function denied(run: () => void): void {
  assert.throws(run, (error: unknown) => error instanceof Error && "code" in error && error.code === "EGRESS_DENIED");
}

void test("E20: the rules in force are the phase's contract plus the live grants, and the phase's own contract is untouched", () => {
  const grants = { rules: [] as readonly EgressRule[] };
  const contracts = contractsWith(grants);
  assert.deepEqual(contracts.effective(), [GITHUB]);
  denied(() => {
    contracts.decide("pypi.org", 443);
  });
  grants.rules = [PYPI];
  assert.deepEqual(contracts.effective(), [GITHUB, PYPI]);
  assert.deepEqual(contracts.current().rules, [GITHUB], "current() is the phase contract, not the widened rules");
  contracts.decide("PyPI.org", 443);
  denied(() => {
    contracts.decide("pypi.org", 80);
  });
  contracts.switchTo("install");
  assert.deepEqual(contracts.effective(), [NPM, PYPI], "a grant outlives a phase switch, the previous phase's hosts do not");
  denied(() => {
    contracts.decide("github.com", 443);
  });
});

void test("E20: when the grants expire the effective rules are exactly the phase's contract again", () => {
  const grants = { rules: [PYPI] as readonly EgressRule[] };
  const contracts = contractsWith(grants);
  const during = contracts.effective();
  grants.rules = [];
  assert.deepEqual(contracts.effective(), contracts.current().rules);
  assert.notDeepEqual(during, contracts.effective());
  denied(() => {
    contracts.decide("pypi.org", 443);
  });
});

void test("E20: without a widener nothing is added", () => {
  const contracts = new PhaseEgressContracts({ sessionId: "sess-egress", resolved: RESOLVED, audit: () => undefined });
  assert.deepEqual(contracts.effective(), contracts.current().rules);
});

void test("E20: the widening helpers are absent without a service and read the service on every call", () => {
  assert.equal(egressWidener(undefined, "sess"), undefined);
  let live = false;
  const service = {
    widenEgress: (_session: string, rules: readonly EgressRule[]): readonly EgressRule[] => (live ? [...rules, PYPI] : rules),
    widenPolicy: (_session: string, policy: Policy): Policy =>
      live ? { ...policy, workspaceRoots: [...policy.workspaceRoots, "/srv/shared"], egressAllow: [PYPI] } : policy,
  };
  const widen = egressWidener(service, "sess");
  assert.deepEqual(widen?.([GITHUB]), [GITHUB]);
  live = true;
  assert.deepEqual(widen?.([GITHUB]), [GITHUB, PYPI]);
  const policy = policyOf();
  assert.equal(rootsWidened(undefined, "sess", policy), policy);
  const widened = rootsWidened(service, "sess", policy);
  assert.deepEqual(widened.workspaceRoots, ["/srv/a", "/srv/shared"]);
  assert.deepEqual(widened.egressAllow, policy.egressAllow, "only the roots are widened on the handle's policy: egress is widened on every read");
  live = false;
  assert.equal(rootsWidened(service, "sess", policy).workspaceRoots.length, 1);
});

function policyOf(): Policy {
  const result = validate("policy", { workspaceRoots: ["/srv/a"], egressAllow: [GITHUB] });
  assert.ok(result.ok);
  return result.value;
}
