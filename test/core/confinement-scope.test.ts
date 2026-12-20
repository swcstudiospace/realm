// Per-phase scoping of the confinement dimensions beyond egress (Realm 20, E4, FF-C-5): derive scopes each phase's paths, tools
// and brokers to what the base policy admits, the overlay round-trips, and compare refuses a phase scope that widens.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import { applyConfinementOverlay, compare, derive, inventoryOf } from "../../src/core/confinement-derive.js";
import {
  parseConfinementGraph,
  parseConfinementOverlay,
  renderConfinementOverlay,
  type ConfinementOverlay,
} from "../../src/core/confinement-graph.js";
import { RealmError } from "../../src/core/errors.js";

function policyOf(input: unknown): Policy {
  const result = validate("policy", input);
  assert.ok(result.ok, "the test policy validates");
  return result.value;
}

const BASE = policyOf({
  workspaceRoots: ["/ws"],
  egressAllow: [{ host: "github.com", port: 443 }],
  shellEnabled: true,
  brokers: [{ id: "npm", kind: "file-token", tokenFile: "/host/tokens/npm", hosts: ["registry.npmjs.org"], paths: ["/@acme/"] }],
});

function graph(): string {
  return JSON.stringify({
    version: 1,
    initial: "read",
    phases: [
      { id: "read", needs: { paths: ["/ws/src"], tools: ["fs.read"], brokers: [] } },
      { id: "build", needs: { paths: ["/ws"], tools: ["fs.write", "exec.argv"], brokers: ["npm"] } },
      { id: "free", needs: {} },
    ],
    edges: [
      { from: "read", to: "build" },
      { from: "build", to: "free" },
    ],
  });
}

function overlayWith(change: (phase: ConfinementOverlay["phases"][number]) => ConfinementOverlay["phases"][number]): ConfinementOverlay {
  const { overlay } = derive(parseConfinementGraph(graph()), BASE);
  return { ...overlay, phases: overlay.phases.map((phase) => (phase.id === "build" ? change(phase) : phase)) };
}

function status(overlay: ConfinementOverlay, grant: string): string | undefined {
  return compare(overlay, inventoryOf(BASE)).entries.find((entry) => entry.grant === grant)?.status;
}

void test("FF-C-5: derive scopes each phase to the paths, tools and brokers it declares, and leaves an undeclared dimension unscoped", () => {
  const result = derive(parseConfinementGraph(graph()), BASE);
  assert.equal(result.ok, true);
  const byId = new Map(result.overlay.phases.map((phase) => [phase.id, phase]));
  const read = byId.get("read");
  const build = byId.get("build");
  const free = byId.get("free");
  assert.ok(read !== undefined && build !== undefined && free !== undefined);
  assert.deepEqual(read.paths, ["/ws/src"]);
  // daemon.attach is kept in a scoped phase so a host can always attach and retry.
  assert.deepEqual(read.tools, ["daemon.attach", "fs.read"]);
  assert.equal(read.brokers?.length, 0, "a declared empty broker list admits no broker");
  assert.deepEqual(build.paths, ["/ws"]);
  assert.deepEqual(build.tools, ["daemon.attach", "exec.argv", "fs.write"]);
  assert.deepEqual(build.brokers, ["npm"]);
  assert.equal("paths" in free || "tools" in free || "brokers" in free, false, "a phase that declares nothing keeps the session-wide lists");
  assert.deepEqual(result.overlay.workspaceRoots, ["/ws", "/ws/src"]);
});

void test("FF-C-5: the overlay with phase scopes renders and parses back to the same value, and the merge carries the scopes to the resolved phases", () => {
  const { overlay } = derive(parseConfinementGraph(graph()), BASE);
  assert.deepEqual(parseConfinementOverlay(renderConfinementOverlay(overlay)), overlay);
  const merged = applyConfinementOverlay(BASE, overlay);
  const build = merged.confinement?.resolved?.phases.find((phase) => phase.id === "build");
  assert.ok(build !== undefined);
  assert.deepEqual(build.brokers, ["npm"]);
  assert.deepEqual(build.paths, ["/ws"]);
});

void test("FF-C-5: a phase that asks for a broker the base does not declare is refused in the trace and scoped to nothing", () => {
  const text = JSON.stringify({ version: 1, phases: [{ id: "only", needs: { brokers: ["rogue"] } }], edges: [] });
  const result = derive(parseConfinementGraph(text), BASE);
  assert.equal(result.ok, false);
  const refused = result.trace.find((entry) => entry.grant === "broker:rogue");
  assert.ok(refused !== undefined);
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.code, "POLICY_DENIED");
  assert.equal(result.overlay.phases[0]?.brokers?.length, 0);
});

void test("FF-C-5: compare marks a phase scope that widens as WIDENED, and the merge refuses it", () => {
  const brokerWide = overlayWith((phase) => ({ ...phase, brokers: ["npm", "rogue"] }));
  assert.equal(status(brokerWide, "broker:rogue"), "WIDENED");
  assert.equal(status(brokerWide, "broker:npm"), undefined, "a declared broker is no widening");
  const pathWide = overlayWith((phase) => ({ ...phase, paths: ["/etc"] }));
  assert.equal(status(pathWide, "workspace-root:/etc"), "WIDENED");
  const toolWide = overlayWith((phase) => ({ ...phase, tools: ["realm.heal"] }));
  assert.equal(status(toolWide, "capability:*:realm.heal"), "WIDENED");
  for (const overlay of [brokerWide, pathWide, toolWide]) {
    assert.equal(compare(overlay, inventoryOf(BASE)).ok, false);
    assert.throws(
      () => applyConfinementOverlay(BASE, overlay),
      (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
    );
  }
  assert.equal(compare(overlayWith((phase) => phase), inventoryOf(BASE)).ok, true);
});

void test("FF-C-5: the overlay parser refuses a phase path outside the overlay roots and a phase tool outside its capabilities", () => {
  for (const overlay of [overlayWith((phase) => ({ ...phase, paths: ["/etc"] })), overlayWith((phase) => ({ ...phase, tools: ["realm.heal"] }))]) {
    assert.throws(
      () => parseConfinementOverlay(renderConfinementOverlay(overlay)),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  }
});
