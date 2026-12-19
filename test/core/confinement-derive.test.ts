// Graph-derived confinement (Realm 20, E4): the graph and overlay parsers, derive, compare and the merge. Pure: no
// file system, so the policies are validated values and the documents are strings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_CAPABILITIES } from "../../src/capability/token.js";
import { validate, type Policy } from "../../src/contract/validate.js";
import {
  applyConfinementOverlay,
  compare,
  derive,
  inventoryDigest,
  inventoryOf,
  type DerivationResult,
} from "../../src/core/confinement-derive.js";
import {
  CONFINEMENT_TOOLS,
  parseConfinementGraph,
  parseConfinementOverlay,
  renderConfinementOverlay,
  type ConfinementOverlay,
} from "../../src/core/confinement-graph.js";
import { RealmError } from "../../src/core/errors.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const GITHUB = { host: "github.com", port: 443 };

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok, "the test policy validates");
  return result.value;
}

const BASE = policyOf({
  workspaceRoots: ["/ws"],
  egressAllow: [GITHUB, NPM],
  shellEnabled: true,
  credentialAllow: ["**/.netrc"],
  capabilityTokens: { profiles: { claude: ["daemon.attach", "fs.read"] } },
});

interface PhaseInput {
  readonly id: string;
  readonly justification?: string;
  readonly hosts?: readonly { host: string; port: number }[];
  readonly paths?: readonly string[];
  readonly tools?: readonly string[];
}

function graphText(phases: readonly PhaseInput[], edges: readonly { from: string; to: string }[] = [], extra: object = {}): string {
  return JSON.stringify({
    version: 1,
    ...extra,
    phases: phases.map((phase) => ({
      id: phase.id,
      ...(phase.justification === undefined ? {} : { justification: phase.justification }),
      needs: { hosts: phase.hosts ?? [], paths: phase.paths ?? [], tools: phase.tools ?? [] },
    })),
    edges,
  });
}

function deriveFrom(text: string, base: Policy = BASE): DerivationResult {
  return derive(parseConfinementGraph(text), base);
}

function statusOf(result: DerivationResult, grant: string): string | undefined {
  return result.comparison.entries.find((entry) => entry.grant === grant)?.status;
}

function isRealmError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

const IDENTITY = graphText([
  { id: "all", justification: "everything the policy grants", hosts: [GITHUB, NPM], paths: ["/ws"], tools: CONFINEMENT_TOOLS },
]);

void test("E4: the tool vocabulary of the graph is the token capability set, so the two cannot drift", () => {
  assert.deepEqual([...CONFINEMENT_TOOLS], [...TOKEN_CAPABILITIES]);
});

void test("E4: derive reproduces every grant of the base on an identity graph", () => {
  const result = deriveFrom(IDENTITY);
  assert.equal(result.ok, true);
  assert.deepEqual(result.trace.filter((entry) => entry.outcome === "refused"), []);
  assert.ok(result.comparison.entries.length > 0);
  assert.deepEqual(
    result.comparison.entries.filter((entry) => entry.status !== "reproduced"),
    [],
  );
  assert.equal(result.comparison.widened, 0);
  assert.equal(result.comparison.tightened, 0);
  assert.equal(result.comparison.source, "in-repo-derived");
  assert.equal(result.comparison.baseline, "external baseline not yet consumed");
  assert.deepEqual(result.overlay.egressAllow, [GITHUB, NPM]);
  assert.deepEqual(result.overlay.workspaceRoots, ["/ws"]);
  assert.deepEqual([...result.overlay.capabilities], [...CONFINEMENT_TOOLS]);
  assert.equal(result.overlay.inventoryDigest, inventoryDigest(inventoryOf(BASE)));
});

void test("E4: derive tightens when the graph is narrower than the base", () => {
  const result = deriveFrom(graphText([{ id: "read", justification: "fetch sources", hosts: [GITHUB], paths: ["/ws/src"], tools: ["fs.read"] }]));
  assert.equal(result.ok, true);
  assert.equal(statusOf(result, "egress:github.com:443"), "reproduced");
  assert.equal(statusOf(result, "egress:registry.npmjs.org:443"), "tightened");
  assert.equal(statusOf(result, "workspace-root:/ws"), "tightened");
  assert.equal(statusOf(result, "shell:enabled"), "tightened");
  assert.equal(statusOf(result, "capability:*:fs.write"), "tightened");
  assert.equal(statusOf(result, "capability:*:fs.read"), "reproduced");
  assert.equal(statusOf(result, "capability:claude:fs.read"), "reproduced");
  assert.equal(statusOf(result, "capability:claude:daemon.attach"), "reproduced");
  assert.equal(statusOf(result, "credential:**/.netrc"), "reproduced");
  assert.equal(statusOf(result, "workspace-root:/ws/src"), undefined, "a path inside a base root is a narrowing, not a grant of its own");
  assert.equal(result.comparison.widened, 0);
  assert.ok(result.comparison.tightened > 0);
  assert.deepEqual(result.overlay.egressAllow, [GITHUB]);
  assert.deepEqual(result.overlay.workspaceRoots, ["/ws/src"]);
  assert.deepEqual([...result.overlay.capabilities], ["daemon.attach", "fs.read"]);
});

void test("E4: a request the base denies is refused with POLICY_DENIED, named in the trace, and left out of the overlay", () => {
  const base = policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB], shellEnabled: false });
  const result = deriveFrom(
    graphText([
      { id: "build", justification: "install", hosts: [GITHUB, NPM], paths: ["/ws", "/etc"], tools: ["fs.read", "exec.shell"] },
      { id: "ship", justification: "publish", hosts: [NPM] },
    ], [{ from: "build", to: "ship" }]),
    base,
  );
  assert.equal(result.ok, false);
  const refused = result.trace.filter((entry) => entry.outcome === "refused");
  assert.deepEqual(
    refused.map((entry) => [entry.grant, entry.phases, entry.code, entry.reason, entry.basis]),
    [
      ["capability:*:exec.shell", ["build"], "POLICY_DENIED", "not-in-base", []],
      ["egress:registry.npmjs.org:443", ["build", "ship"], "POLICY_DENIED", "not-in-base", []],
      ["workspace-root:/etc", ["build"], "POLICY_DENIED", "not-in-base", []],
    ],
  );
  assert.deepEqual(result.overlay.egressAllow, [GITHUB]);
  assert.deepEqual(result.overlay.workspaceRoots, ["/ws"]);
  assert.ok(!result.overlay.capabilities.includes("exec.shell"));
  assert.deepEqual(result.overlay.phases.map((phase) => [phase.id, phase.egress]), [["build", [GITHUB]], ["ship", []]]);
  assert.equal(result.comparison.widened, 0, "a refused request never reaches the overlay");
  const granted = result.trace.find((entry) => entry.grant === "workspace-root:/ws");
  assert.deepEqual(granted?.basis, ["workspace-root:/ws"]);
});

void test("E4: compare flags a deliberately widened overlay grant by grant", () => {
  const derived = deriveFrom(IDENTITY).overlay;
  const inventory = inventoryOf(BASE);
  const widened: ConfinementOverlay = {
    ...derived,
    egressAllow: [...derived.egressAllow, { host: "evil.example.com", port: 443 }],
    workspaceRoots: [...derived.workspaceRoots, "/other"],
  };
  const report = compare(widened, inventory);
  assert.equal(report.ok, false);
  assert.equal(report.widened, 2);
  assert.deepEqual(
    report.entries.filter((entry) => entry.status === "WIDENED").map((entry) => entry.grant),
    ["egress:evil.example.com:443", "workspace-root:/other"],
  );
  const noShell = inventoryOf(policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB, NPM], shellEnabled: false }));
  const shellOverlay = compare(derived, noShell);
  assert.equal(shellOverlay.ok, false);
  assert.deepEqual(
    shellOverlay.entries.filter((entry) => entry.status === "WIDENED").map((entry) => entry.grant),
    ["shell:enabled"],
  );
  assert.equal(compare(derived, inventory).ok, true);
});

void test("E4: the merge refuses a widening overlay with POLICY_DENIED and returns a narrower policy for a narrowing one", () => {
  const derived = deriveFrom(IDENTITY).overlay;
  const widened: ConfinementOverlay = { ...derived, egressAllow: [...derived.egressAllow, { host: "evil.example.com", port: 443 }] };
  assert.throws(() => applyConfinementOverlay(BASE, widened), isRealmError("POLICY_DENIED"));

  const narrow = deriveFrom(
    graphText([
      { id: "fetch", justification: "sources", hosts: [GITHUB], paths: ["/ws/src"], tools: ["fs.read"] },
      { id: "install", justification: "deps", hosts: [NPM], paths: ["/ws"], tools: ["fs.read", "fs.write"] },
    ], [{ from: "fetch", to: "install" }]),
  ).overlay;
  const before = JSON.stringify(BASE);
  const merged = applyConfinementOverlay(BASE, narrow);
  assert.equal(JSON.stringify(BASE), before, "the base policy value is not modified");
  assert.deepEqual(merged.egressAllow, [GITHUB], "the session starts in the initial phase's contract");
  assert.deepEqual(merged.workspaceRoots, ["/ws", "/ws/src"]);
  assert.equal(merged.shellEnabled, false);
  assert.deepEqual(merged.capabilityTokens?.ceiling, ["daemon.attach", "fs.read", "fs.write"]);
  assert.equal(merged.confinement?.resolved?.initial, "fetch");
  assert.deepEqual(merged.confinement.resolved.phases.map((phase) => [phase.id, phase.egress]), [["fetch", [GITHUB]], ["install", [NPM]]]);
  assert.deepEqual(merged.credentialAllow, BASE.credentialAllow);
  assert.equal(merged.mode, BASE.mode);
  const mergedInventory = inventoryOf(merged);
  assert.ok(!mergedInventory.grants.some((grant) => grant.id === "shell:enabled"));
  assert.ok(!mergedInventory.grants.some((grant) => grant.id === "capability:*:exec.argv"));
});

void test("E4: the merge never widens a base that holds fewer grants than the overlay lists", () => {
  const derived = deriveFrom(IDENTITY).overlay;
  const smaller = policyOf({ workspaceRoots: ["/ws"], egressAllow: [GITHUB], shellEnabled: true });
  assert.throws(() => applyConfinementOverlay(smaller, derived), isRealmError("POLICY_DENIED"));
});

void test("E4: the same graph gives byte-identical output in any phase or edge order, and twice over", () => {
  const phases: readonly PhaseInput[] = [
    { id: "build", justification: "deps", hosts: [NPM, GITHUB], paths: ["/ws"], tools: ["fs.write", "fs.read"] },
    { id: "test", paths: ["/ws"], tools: ["exec.argv"] },
    { id: "lint", paths: ["/ws"], tools: ["fs.read"] },
  ];
  const edges = [
    { from: "build", to: "test" },
    { from: "build", to: "lint" },
  ];
  const render = (text: string): string => {
    const result = deriveFrom(text);
    return JSON.stringify({ ok: result.ok, overlay: result.overlay, trace: result.trace, comparison: result.comparison });
  };
  const first = render(graphText(phases, edges));
  assert.equal(render(graphText(phases, edges)), first);
  assert.equal(render(graphText([...phases].reverse(), [...edges].reverse())), first);
  assert.equal(render(graphText(phases, edges, { initial: "build" })), first);
  const overlayText = renderConfinementOverlay(deriveFrom(graphText(phases, edges)).overlay);
  assert.equal(overlayText, renderConfinementOverlay(deriveFrom(graphText([...phases].reverse(), edges)).overlay));
  assert.ok(overlayText.endsWith("}\n"));
  assert.deepEqual(parseConfinementOverlay(overlayText), deriveFrom(graphText(phases, edges)).overlay);
  assert.deepEqual(parseConfinementGraph(graphText(phases, edges)).phases.map((phase) => phase.id), ["build", "lint", "test"]);
});

void test("E4: a graph that is malformed fails closed with SCHEMA_INVALID", () => {
  const ok: PhaseInput = { id: "a", paths: ["/ws"] };
  const cases: readonly (readonly [string, string])[] = [
    ["not JSON", "{"],
    ["an array", "[]"],
    ["an unknown top-level key", graphText([ok], [], { extra: true })],
    ["version 2", graphText([ok], [], { version: 2 })],
    ["no phases", graphText([])],
    ["a duplicate phase id", graphText([ok, ok])],
    ["a bad phase id", graphText([{ id: "Bad Id" }])],
    ["a cycle", graphText([{ id: "a" }, { id: "b" }], [{ from: "a", to: "b" }, { from: "b", to: "a" }])],
    ["a self edge", graphText([ok], [{ from: "a", to: "a" }])],
    ["a dangling edge", graphText([ok], [{ from: "a", to: "zz" }])],
    ["a phase the initial phase cannot reach", graphText([{ id: "a" }, { id: "b" }, { id: "c" }], [{ from: "a", to: "b" }], { initial: "a" })],
    ["an initial phase with an incoming edge", graphText([{ id: "a" }, { id: "b" }], [{ from: "a", to: "b" }], { initial: "b" })],
    ["an unknown initial phase", graphText([ok], [], { initial: "nope" })],
    ["two source phases and no initial", graphText([{ id: "a" }, { id: "b" }])],
    ["a wildcard host", graphText([{ id: "a", justification: "x", hosts: [{ host: "*.example.com", port: 443 }] }])],
    ["a private address", graphText([{ id: "a", justification: "x", hosts: [{ host: "10.0.0.1", port: 443 }] }])],
    ["a bad port", graphText([{ id: "a", justification: "x", hosts: [{ host: "github.com", port: 0 }] }])],
    ["hosts without a justification", graphText([{ id: "a", hosts: [GITHUB] }])],
    ["an empty justification", graphText([{ id: "a", justification: "", hosts: [GITHUB] }])],
    ["a justification with a control character", graphText([{ id: "a", justification: "bad\nline", hosts: [GITHUB] }])],
    ["a relative path", graphText([{ id: "a", paths: ["ws"] }])],
    ["a non-normalised path", graphText([{ id: "a", paths: ["/ws/../etc"] }])],
    ["a trailing slash", graphText([{ id: "a", paths: ["/ws/"] }])],
    ["an unknown tool", graphText([{ id: "a", tools: ["fs.nuke"] }])],
    ["an unknown need", JSON.stringify({ version: 1, phases: [{ id: "a", needs: { secrets: [] } }], edges: [] })],
    ["a host entry with an extra key", JSON.stringify({ version: 1, phases: [{ id: "a", justification: "x", needs: { hosts: [{ host: "github.com", port: 443, tls: false }] } }], edges: [] })],
    ["a document over the size bound", `{"version":1,"phases":[],"pad":"${"x".repeat(300_000)}"}`],
  ];
  for (const [name, text] of cases) {
    assert.throws(() => parseConfinementGraph(text), isRealmError("SCHEMA_INVALID"), name);
  }
});

void test("E4: an overlay document is parsed strictly: a phase contract outside the ceiling and an unknown key are SCHEMA_INVALID", () => {
  const overlay = deriveFrom(IDENTITY).overlay;
  const text = renderConfinementOverlay(overlay);
  assert.deepEqual(parseConfinementOverlay(text), overlay);
  const mutate = (change: (value: Record<string, unknown>) => void): string => {
    const value = JSON.parse(text) as Record<string, unknown>;
    change(value);
    return JSON.stringify(value);
  };
  const bad: readonly (readonly [string, string])[] = [
    ["an unknown key", mutate((value) => { value["extra"] = 1; })],
    ["a wrong kind", mutate((value) => { value["kind"] = "other"; })],
    ["a bad digest", mutate((value) => { value["graphDigest"] = "sha256:zz"; })],
    ["a contract outside the ceiling", mutate((value) => { value["egressAllow"] = []; })],
    ["an unknown initial phase", mutate((value) => { value["initial"] = "nope"; })],
    ["no phases", mutate((value) => { value["phases"] = []; })],
  ];
  for (const [name, doc] of bad) {
    assert.throws(() => parseConfinementOverlay(doc), isRealmError("SCHEMA_INVALID"), name);
  }
});
