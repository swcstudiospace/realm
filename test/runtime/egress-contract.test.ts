// Per-phase egress contracts (Realm 20, E10): the contract of the phase in force is the effective egress rule list, a
// connection class outside it is refused, and a phase switch swaps the contract atomically with an audit pair.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { validate, type Policy, type ResolvedConfinement } from "../../src/contract/validate.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { renderNetworkPolicies } from "../../src/runtime/egress.js";
import { PhaseEgressContracts, phaseEgressFor } from "../../src/runtime/egress-contract.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };
const PYPI = { host: "pypi.org", port: 443 };
const SESSION = "sess-egress";

const RESOLVED: ResolvedConfinement = {
  initial: "fetch",
  phases: [
    { id: "fetch", justification: "sources", egress: [GITHUB] },
    { id: "install", justification: "deps", egress: [NPM, PYPI] },
    { id: "test", justification: "", egress: [] },
    { id: "publish", justification: "release", egress: [NPM] },
  ],
  edges: [
    { from: "fetch", to: "install" },
    { from: "install", to: "test" },
    { from: "install", to: "publish" },
  ],
};

interface Harness {
  readonly contracts: PhaseEgressContracts;
  readonly audits: AuditEntryInput[];
}

function harness(audit?: (input: AuditEntryInput) => void, resolved: ResolvedConfinement = RESOLVED): Harness {
  const audits: AuditEntryInput[] = [];
  let id = 0;
  const contracts = new PhaseEgressContracts({
    sessionId: SESSION,
    resolved,
    audit:
      audit ??
      ((input) => {
        audits.push(input);
      }),
    correlationId: () => `corr-${String((id += 1))}`,
  });
  return { contracts, audits };
}

function isRealmError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

function denied(contracts: PhaseEgressContracts, host: string, port: number): boolean {
  try {
    contracts.decide(host, port);
    return false;
  } catch (error: unknown) {
    assert.ok(isRealmError("EGRESS_DENIED")(error), "a refused connection class is EGRESS_DENIED");
    return true;
  }
}

void test("E10: the session starts in the initial phase and only that phase's contract is admitted", () => {
  const { contracts } = harness();
  assert.deepEqual(contracts.current(), { phase: "fetch", rules: [GITHUB], next: ["install"] });
  assert.equal(denied(contracts, "github.com", 443), false);
  assert.equal(denied(contracts, "GitHub.com", 443), false, "the host is matched case-insensitively");
  assert.equal(denied(contracts, "github.com", 80), true, "the port is part of the connection class");
  assert.equal(denied(contracts, "registry.npmjs.org", 443), true);
  assert.equal(denied(contracts, "evil.example.com", 443), true);
});

void test("E10: a phase switch applies the new rules and denies the previous phase's host afterwards", () => {
  const { contracts, audits } = harness();
  const change = contracts.switchTo("install");
  assert.equal(change.switched, true);
  assert.equal(change.from, "fetch");
  assert.equal(change.phase, "install");
  assert.deepEqual(change.rules, [NPM, PYPI]);
  assert.deepEqual(change.next, ["publish", "test"]);
  assert.equal(denied(contracts, "registry.npmjs.org", 443), false);
  assert.equal(denied(contracts, "pypi.org", 443), false);
  assert.equal(denied(contracts, "github.com", 443), true, "the previous phase's host is denied after the switch");
  // The rules the sandbox network policy is rendered from are the new phase's, and only those.
  const rendered = renderNetworkPolicies(contracts.current().rules, "/usr/bin/agentos");
  assert.deepEqual(
    Object.values(rendered).map((entry) => entry.name),
    ["pypi.org:443", "registry.npmjs.org:443"],
  );
  assert.deepEqual(
    audits.map((entry) => [entry.tool, entry.outcome, entry.phase, entry.path, entry.correlationId, entry.sessionId]),
    [
      ["egress.phase.begin", "ok", "admission", "fetch->install", "corr-1", SESSION],
      ["egress.phase.end", "ok", "result", "fetch->install", "corr-1", SESSION],
    ],
  );
});

void test("E10: an empty contract admits nothing, and the switch continues along the edges", () => {
  const { contracts } = harness();
  contracts.switchTo("install");
  contracts.switchTo("test");
  assert.deepEqual(contracts.current(), { phase: "test", rules: [], next: [] });
  assert.equal(denied(contracts, "registry.npmjs.org", 443), true);
  assert.equal(denied(contracts, "github.com", 443), true);
  assert.deepEqual(renderNetworkPolicies(contracts.current().rules, "/usr/bin/agentos"), {}, "deny-all renders to an empty policy");
});

void test("E10: a switch that is not along an edge is refused, audited as the same pair, and changes nothing", () => {
  const { contracts, audits } = harness();
  for (const target of ["publish", "test", "unknown-phase"]) {
    assert.throws(() => contracts.switchTo(target), isRealmError("POLICY_DENIED"), target);
    assert.deepEqual(contracts.current().rules, [GITHUB]);
  }
  assert.equal(audits.length, 6);
  assert.deepEqual(
    audits.slice(0, 2).map((entry) => [entry.tool, entry.outcome, entry.path, entry.correlationId]),
    [
      ["egress.phase.begin", "ok", "fetch->publish", "corr-1"],
      ["egress.phase.end", "POLICY_DENIED", "fetch->publish", "corr-1"],
    ],
  );
  contracts.switchTo("install");
  assert.throws(() => contracts.switchTo("fetch"), isRealmError("POLICY_DENIED"), "going back is refused");
  assert.equal(contracts.current().phase, "install");
});

void test("E10: switching to the phase already in force changes nothing and writes nothing", () => {
  const { contracts, audits } = harness();
  const change = contracts.switchTo("fetch");
  assert.deepEqual(change, { phase: "fetch", rules: [GITHUB], next: ["install"], from: "fetch", switched: false });
  assert.deepEqual(audits, []);
});

void test("E10: a failed audit write stops the switch before the contract is swapped", () => {
  const writes: string[] = [];
  const failOn = (failing: string): PhaseEgressContracts =>
    harness((input) => {
      writes.push(input.tool);
      if (input.tool === failing) {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
    }).contracts;
  const beginFails = failOn("egress.phase.begin");
  assert.throws(() => beginFails.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(beginFails.current().phase, "fetch");
  const endFails = failOn("egress.phase.end");
  assert.throws(() => endFails.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(endFails.current().phase, "fetch");
  assert.equal(denied(endFails, "registry.npmjs.org", 443), true, "the previous contract is still in force");
  assert.equal(denied(endFails, "github.com", 443), false);
  const crashing = harness(() => {
    throw new Error("disk full");
  }).contracts;
  assert.throws(() => crashing.switchTo("install"), isRealmError("AUDIT_WRITE_FAILED"), "any other failure of the writer is AUDIT_WRITE_FAILED");
  assert.deepEqual(writes, ["egress.phase.begin", "egress.phase.begin", "egress.phase.end"]);
});

void test("E10: a refused switch whose end line cannot be written reports the audit failure, not a refusal the log lacks", () => {
  const { contracts } = harness((input) => {
    if (input.tool === "egress.phase.end") {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    }
  });
  assert.throws(() => contracts.switchTo("test"), isRealmError("AUDIT_WRITE_FAILED"));
  assert.equal(contracts.current().phase, "fetch");
});

void test("E10: the constructor refuses a contract the egress seam refuses, a duplicate phase, a dangling edge and an unknown initial phase", () => {
  const bad: readonly ResolvedConfinement[] = [
    { ...RESOLVED, phases: [{ id: "fetch", justification: "x", egress: [{ host: "*.example.com", port: 443 }] }] },
    { ...RESOLVED, phases: [...RESOLVED.phases, { id: "fetch", justification: "", egress: [] }] },
    { ...RESOLVED, edges: [{ from: "fetch", to: "nowhere" }] },
    { ...RESOLVED, initial: "nowhere" },
  ];
  for (const resolved of bad) {
    assert.throws(() => harness(undefined, resolved), isRealmError("SCHEMA_INVALID"));
  }
});

void test("E10: phaseEgressFor builds contracts from a merged policy and none when no overlay was merged", () => {
  const validated = validate("policy", { workspaceRoots: ["/ws"] });
  assert.ok(validated.ok);
  const plain: Policy = validated.value;
  assert.equal(phaseEgressFor(plain, SESSION, "/state"), undefined, "without an overlay egress is unchanged");
  const merged: Policy = { ...plain, confinement: { resolved: RESOLVED } };
  const contracts = phaseEgressFor(merged, SESSION, "/state");
  assert.deepEqual(contracts?.current(), { phase: "fetch", rules: [GITHUB], next: ["install"] });
});
