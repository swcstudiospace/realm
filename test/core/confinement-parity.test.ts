// The environment-parity inventory (Realm 20, E4, FF-C-5): its parser, and compare() and derive() holding the grants left in force
// to it. Pure: the policy is a validated value and the documents are strings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import { compare, derive, inventoryOf } from "../../src/core/confinement-derive.js";
import { confinementDigest, parseConfinementGraph } from "../../src/core/confinement-graph.js";
import { parseParityInventory } from "../../src/core/confinement-parity.js";
import { RealmError } from "../../src/core/errors.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok, "the test policy validates");
  return result.value;
}

const BASE = policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB, NPM], shellEnabled: false });

function parityText(grants: readonly string[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "realm-env-parity-inventory",
    version: 1,
    grants,
    digest: confinementDigest([...grants].sort()),
    ...overrides,
  });
}

// Every grant of BASE, which is what an inventory that admits the whole policy lists.
const ALL_GRANTS = inventoryOf(BASE).grants.map((grant) => grant.id);

const GITHUB_ONLY = parseConfinementGraph(
  JSON.stringify({
    version: 1,
    phases: [{ id: "only", justification: "fetch", needs: { hosts: [GITHUB], paths: ["/ws"], tools: ["fs.read", "daemon.attach"] } }],
    edges: [],
  }),
);

function isRealmError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("FF-C-5: an inventory parses to its sorted grants and the digest it carries", () => {
  const parsed = parseParityInventory(parityText(["workspace-root:/ws", "egress:github.com:443"]));
  assert.deepEqual([...parsed.grants], ["egress:github.com:443", "workspace-root:/ws"]);
  assert.equal(parsed.digest, confinementDigest(["egress:github.com:443", "workspace-root:/ws"]));
});

void test("FF-C-5: a malformed, edited, repeated or foreign inventory is SCHEMA_INVALID", () => {
  const bad: readonly [string, string][] = [
    ["not JSON", "{"],
    ["an array", "[]"],
    ["another kind", parityText(["egress:github.com:443"], { kind: "realm-confinement-overlay" })],
    ["another version", parityText(["egress:github.com:443"], { version: 2 })],
    ["an extra member", parityText(["egress:github.com:443"], { extra: true })],
    ["a digest that does not recompute", parityText(["egress:github.com:443"], { digest: `sha256:${"0".repeat(64)}` })],
    ["a repeated grant", JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants: ["a", "a"], digest: confinementDigest(["a"]) })],
    ["an empty grant id", parityText([""])],
    ["a grant that is not a string", JSON.stringify({ kind: "realm-env-parity-inventory", version: 1, grants: [1], digest: confinementDigest([1]) })],
  ];
  for (const [name, text] of bad) {
    assert.throws(() => parseParityInventory(text), isRealmError("SCHEMA_INVALID"), name);
  }
});

void test("FF-C-5: without an inventory the comparison says the external baseline was not consumed", () => {
  const result = derive(GITHUB_ONLY, BASE);
  assert.equal(result.comparison.baseline, "external baseline not yet consumed");
});

void test("FF-C-5: an inventory that admits every grant left in force changes nothing", () => {
  const parity = parseParityInventory(parityText(ALL_GRANTS));
  const result = derive(GITHUB_ONLY, BASE, parity);
  assert.equal(result.ok, true);
  assert.equal(result.comparison.baseline, "environment-parity inventory consumed");
  assert.equal(result.comparison.widened, 0);
});

void test("FF-C-5: a grant the base policy and the overlay both keep, but the inventory does not admit, is WIDENED", () => {
  // The identity graph keeps every base grant, so the overlay reproduces the base: the self-referential comparison passes.
  const keepAll = parseConfinementGraph(
    JSON.stringify({
      version: 1,
      phases: [{ id: "all", justification: "everything", needs: { hosts: [GITHUB, NPM], paths: ["/ws"], tools: ["fs.read"] } }],
      edges: [],
    }),
  );
  assert.equal(derive(keepAll, BASE).ok, true);
  const parity = parseParityInventory(parityText(ALL_GRANTS.filter((id) => id !== "egress:registry.npmjs.org:443")));
  const result = derive(keepAll, BASE, parity);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.comparison.entries.filter((entry) => entry.status === "WIDENED").map((entry) => entry.grant),
    ["egress:registry.npmjs.org:443"],
  );
  assert.equal(compare(result.overlay, inventoryOf(BASE), parity).ok, false);
  assert.equal(compare(result.overlay, inventoryOf(BASE)).ok, true, "without the inventory the same overlay passes");
});

void test("FF-C-5: dropping the grant the inventory does not admit is a tightening, so it passes", () => {
  const parity = parseParityInventory(parityText(ALL_GRANTS.filter((id) => id !== "egress:registry.npmjs.org:443")));
  const result = derive(GITHUB_ONLY, BASE, parity);
  assert.equal(result.ok, true);
  assert.equal(result.comparison.entries.find((entry) => entry.grant === "egress:registry.npmjs.org:443")?.status, "tightened");
});

void test("FF-C-5: a root narrowed inside a root the inventory admits is not widened, and one outside it is", () => {
  const parity = parseParityInventory(parityText(ALL_GRANTS));
  const narrower = parseConfinementGraph(
    JSON.stringify({ version: 1, phases: [{ id: "only", justification: "x", needs: { hosts: [GITHUB], paths: ["/ws/src"], tools: ["fs.read"] } }], edges: [] }),
  );
  assert.equal(derive(narrower, BASE, parity).ok, true);
  const rootless = parseParityInventory(parityText(ALL_GRANTS.filter((id) => id !== "workspace-root:/ws")));
  const result = derive(narrower, BASE, rootless);
  assert.equal(result.ok, false);
  assert.ok(result.comparison.entries.some((entry) => entry.grant === "workspace-root:/ws/src" && entry.status === "WIDENED"));
});
