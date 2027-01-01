/**
 * Scenario driver for the Realm continuum adapter (Wave 5).
 *
 * Drives REAL Realm graph appends (a real temp stateDir + the real
 * `appendEvent` from `graph-events.ts`, with `REALM_CONTINUUM_ADAPTER=1` so
 * the hook mirrors each append) against the Texas continuum plane, plus raw
 * kernel events via the adapter's `driveEvent` for the shapes Realm's
 * vocabulary cannot mint (Realm has no gate: GATE / GATE_APPROVE /
 * GATE_REJECT / REPROPOSE-after-reject, fabricated-ref LAND attempts and
 * post-land attempts are driveEvent steps and are labelled as such).
 *
 * Usage (adapter must be enabled):
 *   REALM_CONTINUUM_ADAPTER=1 node dist/test/support/graph-continuum-scenario.js \
 *     <conformance-drive.json> <roles.json> <proof-drive.json>
 *
 * Two graphs are driven, both suffixed with the run's UTC timestamp:
 *   - the conformance graph `realm-w5-conf-<ts>` (guard / holds / block /
 *     repropose worktrees);
 *   - the proof graph `realm-w5-proof-<ts>` (ONE Realm graph, real appends
 *     only, five worktrees).
 * Refusals are recorded as `{ node_id, via, label, refused: true,
 * event: "<BARE event name>", why }` entries — bare event names, no
 * qualifiers (the Wave 4 verifier lesson).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent } from "../../src/session/graph-events.js";
import type { GraphState } from "../../src/session/graph-states.js";
import {
  deriveNodeId,
  driveEvent,
  initContinuumAdapter,
  isEnabled,
  nodeState,
  type ContinuumEvent,
  type MirrorResult,
} from "../../src/session/graph-continuum-adapter.js";

const now = (): string => new Date().toISOString();
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
const GRAPH = `realm-w5-conf-${stamp}`;
const PROOF = `realm-w5-proof-${stamp}`;
const TITLE = "realm wave5 scenario";
const OWNER = "realm";

const stateDir = mkdtempSync(join(tmpdir(), "realm-w5-scenario-"));

interface Step {
  node_id: string;
  via: string;
  [key: string]: unknown;
}

interface NodeLog {
  node_id: string;
  role: string;
  steps: Step[];
  final: Record<string, unknown>;
}

/** One step per result; a refusal ALSO gets a bare-name refusal entry. */
function recordResult(steps: Step[], nodeId: string, via: string, label: string, r: MirrorResult): void {
  steps.push({
    node_id: nodeId,
    via,
    label,
    event: r.event,
    refused: r.refused,
    ...(r.why ? { why: r.why } : {}),
    ...(r.seq !== undefined ? { seq: r.seq } : {}),
    ...(r.toState ? { to_state: r.toState } : {}),
    ...(r.noop ? { noop: true } : {}),
  });
  if (r.refused) {
    steps.push({ node_id: nodeId, via, label, refused: true, event: r.event, why: r.why ?? "" });
  }
}

function driveRaw(steps: Step[], nodeId: string, event: ContinuumEvent, label: string): MirrorResult {
  const r = driveEvent(nodeId, TITLE, OWNER, event);
  recordResult(steps, nodeId, "driveEvent", label, r);
  return r;
}

/** A real Realm append; the adapter hook inside appendEvent does the mirror. */
function append(steps: Step[], graphId: string, worktreeId: string, from: GraphState, to: GraphState, cause?: string): void {
  const event = appendEvent(stateDir, graphId, {
    worktreeId,
    from,
    to,
    ...(cause === undefined ? {} : { cause }),
  });
  steps.push({
    node_id: deriveNodeId(graphId, worktreeId),
    via: "appendEvent",
    label: `${from}->${to}`,
    event: "APPEND",
    refused: false,
    local_seq: event.seq,
    from_state: from,
    to_state: to,
  });
}

function runConformance(): { nodes: NodeLog[]; roles: Record<string, string> } {
  const nodes: NodeLog[] = [];
  const roles: Record<string, string> = {};
  const mk = (role: string): { nodeId: string; steps: Step[] } => {
    const nodeId = deriveNodeId(GRAPH, role);
    roles[role] = nodeId;
    return { nodeId, steps: [] };
  };

  // --- guard: LAND evidence guard + landed-is-final -----------------------
  {
    const { nodeId, steps } = mk("guard");
    append(steps, GRAPH, "guard", "queued", "running");
    driveRaw(steps, nodeId, { type: "LAND", at: now(), evidenceRef: "" }, "LAND empty ref");
    driveRaw(steps, nodeId, { type: "LAND", at: now(), evidenceRef: "ledger://receipts/rcpt-realm-fabricated" }, "LAND fabricated ref");
    append(steps, GRAPH, "guard", "running", "completed");
    driveRaw(steps, nodeId, { type: "ACTIVATE", at: now() }, "ACTIVATE post-land");
    driveRaw(steps, nodeId, { type: "RESUME", at: now() }, "RESUME post-land");
    nodes.push({ node_id: nodeId, role: "guard", steps, final: nodeState(nodeId) });
  }

  // --- holds: GATE -> HOLD (origin=gated) -> RESUME -> GATE_APPROVE -> LAND
  {
    const { nodeId, steps } = mk("holds");
    append(steps, GRAPH, "holds", "queued", "running");
    driveRaw(steps, nodeId, { type: "GATE", at: now(), question: "Realm W5 conformance gate — proceed?" }, "GATE");
    append(steps, GRAPH, "holds", "running", "waiting");
    append(steps, GRAPH, "holds", "waiting", "running");
    driveRaw(steps, nodeId, { type: "GATE_APPROVE", at: now(), note: "approved in scenario" }, "GATE_APPROVE");
    append(steps, GRAPH, "holds", "running", "completed");
    nodes.push({ node_id: nodeId, role: "holds", steps, final: nodeState(nodeId) });
  }

  // --- block: BLOCK -> held -> RESUME -> LAND, all real appends -----------
  {
    const { nodeId, steps } = mk("block");
    append(steps, GRAPH, "block", "queued", "running");
    append(steps, GRAPH, "block", "running", "conflicted");
    append(steps, GRAPH, "block", "conflicted", "reconciling");
    append(steps, GRAPH, "block", "reconciling", "completed");
    nodes.push({ node_id: nodeId, role: "block", steps, final: nodeState(nodeId) });
  }

  // --- repropose: GATE_REJECT -> REPROPOSE -> ACTIVATE -> LAND ------------
  {
    const { nodeId, steps } = mk("repropose");
    append(steps, GRAPH, "repropose", "queued", "running");
    driveRaw(steps, nodeId, { type: "GATE", at: now(), question: "Realm W5 conformance gate — proceed?" }, "GATE");
    driveRaw(steps, nodeId, { type: "GATE_REJECT", at: now(), reason: "scope rejected in scenario" }, "GATE_REJECT");
    driveRaw(steps, nodeId, { type: "REPROPOSE", at: now(), note: "reproposed after gate reject" }, "REPROPOSE");
    driveRaw(steps, nodeId, { type: "ACTIVATE", at: now() }, "ACTIVATE after repropose");
    append(steps, GRAPH, "repropose", "running", "completed");
    nodes.push({ node_id: nodeId, role: "repropose", steps, final: nodeState(nodeId) });
  }

  return { nodes, roles };
}

function runProof(): NodeLog[] {
  const nodes: NodeLog[] = [];
  const walk = (worktreeId: string, role: string, path: Array<[GraphState, GraphState]>): void => {
    const nodeId = deriveNodeId(PROOF, worktreeId);
    const steps: Step[] = [];
    for (const [from, to] of path) append(steps, PROOF, worktreeId, from, to);
    nodes.push({ node_id: nodeId, role, steps, final: nodeState(nodeId) });
  };

  walk("wt-alpha", "straight-through", [
    ["queued", "running"],
    ["running", "completed"],
  ]);
  walk("wt-beta", "held-waiting", [
    ["queued", "running"],
    ["running", "waiting"],
  ]);
  walk("wt-gamma", "blocked-resumed-landed", [
    ["queued", "running"],
    ["running", "conflicted"],
    ["conflicted", "reconciling"],
    ["reconciling", "completed"],
  ]);
  walk("wt-delta", "held-paused", [
    ["queued", "running"],
    ["running", "paused"],
  ]);
  walk("wt-epsilon", "reconciling-landed", [
    ["queued", "running"],
    ["running", "reconciling"],
    ["reconciling", "completed"],
  ]);

  return nodes;
}

function main(): void {
  if (!isEnabled(process.env)) throw new Error("REALM_CONTINUUM_ADAPTER must be '1' to run the scenario");
  initContinuumAdapter(process.env);
  const [drivePath, rolesPath, proofPath] = process.argv.slice(2);
  if (!drivePath || !rolesPath || !proofPath) {
    throw new Error("usage: graph-continuum-scenario.js <drive.json> <roles.json> <proof.json>");
  }
  const conformance = runConformance();
  const proof = runProof();
  writeFileSync(drivePath, `${JSON.stringify({ graph_id: GRAPH, generated_at: now(), state_dir: stateDir, nodes: conformance.nodes }, null, 1)}\n`);
  writeFileSync(rolesPath, `${JSON.stringify(conformance.roles, null, 1)}\n`);
  writeFileSync(proofPath, `${JSON.stringify({ graph_id: PROOF, generated_at: now(), state_dir: stateDir, nodes: proof }, null, 1)}\n`);
  console.log(
    JSON.stringify(
      {
        graph_id: GRAPH,
        proof_graph_id: PROOF,
        conformance: conformance.nodes.map((n) => ({ node: n.node_id, state: n.final.state, transitions: n.final.transitions })),
        proof: proof.map((n) => ({ node: n.node_id, state: n.final.state, transitions: n.final.transitions })),
      },
      null,
      1,
    ),
  );
}

main();
