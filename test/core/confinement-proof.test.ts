// The confinement-proof contract (Realm 20, E16): PASS only when every check passes, `unproven` for every item that cannot be
// verified (never PASS), FAIL for a check that does not hold, and a digest that refuses tampering.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import { breakGlassConfigOf, type BreakGlassRecord } from "../../src/core/break-glass.js";
import { canonicalDigest } from "../../src/core/canonical-json.js";
import type { ComparisonReport } from "../../src/core/confinement-derive.js";
import {
  issueConfinementProof,
  verifyConfinementProof,
  type ConfinementProof,
  type ConfinementProofInput,
} from "../../src/core/confinement-proof.js";

const GITHUB = { host: "github.com", port: 443 };
const NPM = { host: "registry.npmjs.org", port: 443 };
const DIGEST = "a".repeat(64);
const IMAGE = `registry.example.org/realm/sandbox@sha256:${DIGEST}`;
const NOW = new Date("2026-12-19T10:00:00.000Z");

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok);
  return result.value;
}

const POLICY = policyOf({
  egressAllow: [GITHUB],
  breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: ["registry.npmjs.org:443", "/srv/shared"] },
});

const REPORT: ComparisonReport = {
  source: "in-repo-derived",
  baseline: "external baseline not yet consumed",
  entries: [
    { grant: "egress:github.com:443", kind: "egress", status: "reproduced" },
    { grant: "capability:*:fs.write", kind: "capability", status: "tightened" },
  ],
  reproduced: 1,
  tightened: 1,
  widened: 0,
  ok: true,
};

function grantOf(kind: "egress" | "path", grant: string): BreakGlassRecord {
  return {
    id: "bg-0123456789ab",
    sessionId: "p0123456789ab",
    kind,
    grant,
    reason: "lockfile",
    requestedTtlSeconds: 300,
    requestedAt: NOW.toISOString(),
    requestedBy: 1000,
    status: "active",
    approvedAt: NOW.toISOString(),
    approvedBy: 1000,
    ttlSeconds: 300,
    expiresAt: new Date(NOW.getTime() + 300_000).toISOString(),
  };
}

// A fully conforming session: every check has the evidence it needs and holds.
const CONFORMING: ConfinementProofInput = {
  now: NOW,
  sessionId: "p0123456789ab",
  policy: POLICY,
  baseEgress: [GITHUB],
  comparison: { kind: "report", report: REPORT },
  egress: { phase: "fetch", rules: [GITHUB] },
  sandbox: { kind: "verified" },
  image: IMAGE,
  breakGlass: { config: breakGlassConfigOf(POLICY), live: [] },
};

function statuses(proof: ConfinementProof): Readonly<Record<string, string>> {
  return Object.fromEntries(proof.checks.map((check) => [check.id, check.status]));
}

function bodyOf(proof: ConfinementProof, changes: Record<string, unknown> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { ...proof, ...changes };
  delete body["digest"];
  return body;
}

// A document with a valid digest for the given body: what a party that recomputes the digest could present.
function resigned(proof: ConfinementProof, changes: Record<string, unknown>): unknown {
  const body = bodyOf(proof, changes);
  return { ...body, digest: canonicalDigest("realm-confinement-proof", body) };
}

void test("E16: a fully conforming session earns a PASS proof that verifies", () => {
  const proof = issueConfinementProof(CONFORMING);
  assert.equal(proof.verdict, "PASS");
  assert.deepEqual(statuses(proof), { comparison: "pass", egress: "pass", sandbox: "pass", image: "pass", "break-glass": "pass" });
  assert.equal(proof.contractId, "realm-confinement-proof");
  assert.equal(proof.contractVersion, "1.0");
  assert.equal(proof.issuedAt, NOW.toISOString());
  assert.equal(proof.imageDigest, DIGEST);
  assert.match(proof.policyDigest, /^[0-9a-f]{64}$/);
  assert.match(proof.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(proof.comparison, { overlay: true, reproduced: 1, tightened: 1, widened: 0, widenedGrants: [] });
  assert.deepEqual(proof.egress, { phase: "fetch", rules: ["github.com:443"], breakGlass: [] });
  assert.deepEqual(proof.breakGlass, { enabled: true, active: [] });
  assert.deepEqual(verifyConfinementProof(proof), { contractId: "realm-confinement-proof", contractVersion: "1.0", accepted: true, reason: "accepted", verdict: "PASS" });
  assert.equal(verifyConfinementProof(JSON.parse(JSON.stringify(proof))).accepted, true, "the document survives its JSON form");
  assert.deepEqual(issueConfinementProof(CONFORMING), proof, "the same evidence gives the same proof");
});

void test("E16: no overlay is a pass: the policy file's grants are the confinement", () => {
  const proof = issueConfinementProof({ ...CONFORMING, comparison: { kind: "none" } });
  assert.equal(proof.verdict, "PASS");
  assert.deepEqual(proof.comparison, { overlay: false, reproduced: 0, tightened: 0, widened: 0, widenedGrants: [] });
});

void test("E16: every item that cannot be verified is unproven, and the proof is then never PASS", () => {
  const cases: ReadonlyArray<readonly [string, Partial<ConfinementProofInput>, readonly string[]]> = [
    ["no daemon", { sandbox: { kind: "unproven", reason: "no-daemon" }, egress: undefined, breakGlass: { config: breakGlassConfigOf(POLICY), live: undefined } }, ["egress", "sandbox", "image", "break-glass"]],
    ["no session", { sandbox: { kind: "unproven", reason: "no-session" }, egress: undefined }, ["egress", "sandbox", "image"]],
    ["a session that is not active", { sandbox: { kind: "unproven", reason: "not-active" } }, ["sandbox", "image"]],
    ["no container", { sandbox: { kind: "unproven", reason: "no-container" } }, ["sandbox", "image"]],
    ["an unreadable inspect", { sandbox: { kind: "unproven", reason: "unreadable" } }, ["sandbox", "image"]],
    ["a policy file that cannot be read", { baseEgress: undefined, comparison: { kind: "unavailable" } }, ["comparison", "egress"]],
    ["an unknown image", { image: undefined }, ["image"]],
    ["no live egress evidence", { egress: undefined }, ["egress"]],
  ];
  for (const [name, change, unproven] of cases) {
    const proof = issueConfinementProof({ ...CONFORMING, ...change });
    assert.equal(proof.verdict, "UNPROVEN", name);
    assert.deepEqual(
      proof.checks.filter((check) => check.status === "unproven").map((check) => check.id),
      unproven,
      name,
    );
    assert.equal(proof.checks.filter((check) => check.status === "fail").length, 0, name);
    assert.equal(verifyConfinementProof(proof).verdict, "UNPROVEN", name);
  }
  const inactive = issueConfinementProof({ ...CONFORMING, sandbox: { kind: "unproven", reason: "not-active" } });
  assert.equal(inactive.checks.find((check) => check.id === "sandbox")?.detail, "not-active");
});

void test("E16: a check that does not hold is FAIL, whatever else is unproven", () => {
  const widened: ComparisonReport = {
    ...REPORT,
    entries: [...REPORT.entries, { grant: "egress:evil.example.org:443", kind: "egress", status: "WIDENED" }],
    widened: 1,
    ok: false,
  };
  const failing: ReadonlyArray<readonly [string, Partial<ConfinementProofInput>, string]> = [
    ["a widened grant", { comparison: { kind: "report", report: widened } }, "comparison"],
    ["an overlay that cannot be read", { comparison: { kind: "fault", code: "SCHEMA_INVALID" } }, "comparison"],
    ["a rule in force outside the policy", { egress: { phase: null, rules: [GITHUB, NPM] } }, "egress"],
    ["a container the verifier refuses", { sandbox: { kind: "failed", property: "privileged" } }, "sandbox"],
    ["an image that is not digest-pinned", { image: "registry.example.org/realm/sandbox:latest" }, "image"],
    ["a live grant outside the ceiling", { breakGlass: { config: breakGlassConfigOf(POLICY), live: [grantOf("egress", "evil.example.org:443")] } }, "break-glass"],
    ["a live grant with the feature off", { breakGlass: { config: breakGlassConfigOf(policyOf({})), live: [grantOf("egress", "registry.npmjs.org:443")] } }, "break-glass"],
  ];
  for (const [name, change, check] of failing) {
    const proof = issueConfinementProof({ ...CONFORMING, ...change });
    assert.equal(proof.verdict, "FAIL", name);
    assert.equal(statuses(proof)[check], "fail", name);
    assert.equal(verifyConfinementProof(proof).verdict, "FAIL", name);
  }
  const failedSandbox = issueConfinementProof({ ...CONFORMING, sandbox: { kind: "failed", property: "privileged" } });
  assert.equal(failedSandbox.checks.find((check) => check.id === "sandbox")?.detail, "hardening-failed-privileged");
  assert.equal(statuses(failedSandbox)["image"], "unproven", "the image the container runs is not proven by a container that failed");
  assert.deepEqual(issueConfinementProof({ ...CONFORMING, comparison: { kind: "report", report: widened } }).comparison?.widenedGrants, ["egress:evil.example.org:443"]);
});

void test("E16: live break-glass grants are listed, widen the rules in force that the proof accepts, and change the policy digest", () => {
  const live = [grantOf("egress", "registry.npmjs.org:443"), { ...grantOf("path", "/srv/shared/data"), id: "bg-ba9876543210" }];
  const base = issueConfinementProof(CONFORMING);
  const proof = issueConfinementProof({ ...CONFORMING, egress: { phase: "fetch", rules: [GITHUB, NPM] }, breakGlass: { config: breakGlassConfigOf(POLICY), live } });
  assert.equal(proof.verdict, "PASS", "a grant inside the ceiling that widens the rules in force is disclosed, not a failure");
  assert.deepEqual(proof.egress, { phase: "fetch", rules: ["github.com:443", "registry.npmjs.org:443"], breakGlass: ["registry.npmjs.org:443"] });
  assert.deepEqual(proof.breakGlass?.active.map((grant) => [grant.id, grant.kind, grant.grant, grant.approvedBy]), [
    ["bg-0123456789ab", "egress", "registry.npmjs.org:443", 1000],
    ["bg-ba9876543210", "path", "/srv/shared/data", 1000],
  ]);
  assert.notEqual(proof.policyDigest, base.policyDigest, "the effective policy includes the live grants");
  const expired = issueConfinementProof({ ...CONFORMING, breakGlass: { config: breakGlassConfigOf(POLICY), live: [] } });
  assert.equal(expired.policyDigest, base.policyDigest, "with none live the digest is the pre-grant digest");
});

void test("E16: the policy digest is canonical: key order does not change it and the policy does", () => {
  const reordered = policyOf({
    breakGlass: { ceiling: ["registry.npmjs.org:443", "/srv/shared"], maxTtlSeconds: 600, enabled: true },
    egressAllow: [{ port: 443, host: "github.com" }],
  });
  assert.equal(issueConfinementProof({ ...CONFORMING, policy: reordered }).policyDigest, issueConfinementProof(CONFORMING).policyDigest);
  assert.notEqual(issueConfinementProof({ ...CONFORMING, policy: policyOf({ egressAllow: [GITHUB, NPM] }) }).policyDigest, issueConfinementProof(CONFORMING).policyDigest);
});

void test("E16: a tampered proof is refused, whichever member changed", () => {
  const proof = issueConfinementProof({ ...CONFORMING, sandbox: { kind: "unproven", reason: "no-session" }, egress: undefined });
  assert.equal(proof.verdict, "UNPROVEN");
  for (const change of [
    { verdict: "PASS" },
    { sessionId: "pffffffffffff" },
    { issuedAt: "2026-12-19T11:00:00.000Z" },
    { policyDigest: "b".repeat(64) },
    { imageDigest: "c".repeat(64) },
    { checks: proof.checks.map((check) => (check.id === "sandbox" ? { ...check, status: "pass" } : check)) },
    { comparison: { overlay: true, reproduced: 9, tightened: 0, widened: 0, widenedGrants: [] } },
  ]) {
    const verdict = verifyConfinementProof({ ...proof, ...change });
    assert.equal(verdict.accepted, false, JSON.stringify(change));
    assert.equal(verdict.reason, "digest-mismatch", JSON.stringify(change));
    assert.equal(verdict.verdict, null);
  }
  assert.equal(verifyConfinementProof({ ...proof, digest: "d".repeat(64) }).reason, "digest-mismatch");
});

void test("E16: a proof whose digest was recomputed over a lie is refused as inconsistent", () => {
  const unproven = issueConfinementProof({ ...CONFORMING, sandbox: { kind: "unproven", reason: "no-session" }, egress: undefined });
  const lies: readonly unknown[] = [
    resigned(unproven, { verdict: "PASS" }),
    resigned(unproven, { checks: unproven.checks.map((check) => (check.status === "unproven" ? { ...check, status: "pass" } : check)) }),
    resigned(issueConfinementProof(CONFORMING), { verdict: "FAIL" }),
    resigned(issueConfinementProof(CONFORMING), { comparison: { overlay: true, reproduced: 0, tightened: 0, widened: 2, widenedGrants: ["egress:x.example.org:443"] } }),
    resigned(issueConfinementProof(CONFORMING), { breakGlass: null }),
    resigned(
      unproven,
      { breakGlass: { enabled: true, active: [{ id: "bg-0123456789ab", kind: "egress", grant: "registry.npmjs.org:443", approvedBy: 1, expiresAt: NOW.toISOString() }] }, checks: unproven.checks.map((check) => (check.id === "break-glass" ? { ...check, status: "unproven" } : check)) },
    ),
  ];
  for (const lie of lies) {
    const verdict = verifyConfinementProof(lie);
    assert.equal(verdict.accepted, false, JSON.stringify(lie));
    assert.equal(verdict.reason, "inconsistent");
  }
  assert.equal(verifyConfinementProof(resigned(issueConfinementProof(CONFORMING), {})).accepted, true, "a re-signed honest document still verifies");
});

void test("E16: a document that is not a version 1 proof is malformed", () => {
  const proof = issueConfinementProof(CONFORMING);
  const malformed: readonly unknown[] = [
    null,
    undefined,
    "proof",
    [],
    7,
    {},
    bodyOf(proof),
    { ...proof, extra: true },
    { ...proof, contractVersion: "2.0" },
    { ...proof, contractId: "realm-binding-receipt" },
    { ...proof, verdict: "OK" },
    { ...proof, issuedAt: "later" },
    { ...proof, policyDigest: "xyz" },
    { ...proof, imageDigest: "xyz" },
    { ...proof, digest: "xyz" },
    { ...proof, checks: proof.checks.slice(1) },
    { ...proof, checks: [...proof.checks].reverse() },
    { ...proof, checks: proof.checks.map((check) => ({ ...check, status: "maybe" })) },
    { ...proof, checks: proof.checks.map((check) => ({ ...check, detail: "line\nbreak" })) },
    { ...proof, comparison: "none" },
    { ...proof, egress: { phase: 3, rules: [], breakGlass: [] } },
    { ...proof, breakGlass: { enabled: true, active: [{ id: 1 }] } },
  ];
  for (const value of malformed) {
    const verdict = verifyConfinementProof(value);
    assert.equal(verdict.accepted, false, JSON.stringify(value));
    assert.equal(verdict.reason, "malformed", JSON.stringify(value));
  }
});
