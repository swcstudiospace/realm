// Graph-derived confinement (Realm 20, E4): derive a sandbox policy overlay from a confinement graph, and compare
// any overlay with the grants of a base policy, grant by grant. Pure: no file system, environment, clock or I/O.
//
// Hard limits, in the order the code enforces them:
//   (a) The base policy is only read. The overlay is a separate artifact (src/core/confinement-graph.ts) that
//       policy.ts merges at load, and applyConfinementOverlay returns a new Policy value; it writes nothing.
//   (b) Derived confinement reproduces or tightens every grant of the base. A phase that asks for a grant the base
//       does not hold is refused with POLICY_DENIED, named in the trace, and left out of the overlay: the overlay
//       can only ever be a subset of the base. The merge intersects; it never widens.
//   (c) compare() classifies every grant as reproduced, tightened or WIDENED. Any WIDENED grant fails closed: the
//       CLI exits 1 and the loader refuses the overlay with POLICY_DENIED.
//
// The grant inventory is derived in-repo from the loaded policy and the keys documented in docs/policy-reference.md, so
// comparing an overlay with it alone is self-referential (inventory.source is "in-repo-derived"). When the policy names an
// environment-parity inventory (confinement.parityPath, src/core/confinement-parity.ts), compare() also holds every grant that
// stays in force to it: a grant the inventory does not admit is WIDENED even when the base policy and the overlay both keep it.
// Without one, the report says the external baseline has not been consumed.

import type { Policy } from "../contract/validate.js";
import { compileBrokerRegistry } from "./broker-registry.js";
import {
  CONFINEMENT_OVERLAY_KIND,
  CONFINEMENT_OVERLAY_VERSION,
  CONFINEMENT_TOOLS,
  confinementDigest,
  confinementGraphDigest,
  egressKey,
  isPathInside,
  type ConfinementGraph,
  type ConfinementOverlay,
  type ConfinementTool,
} from "./confinement-graph.js";
import type { ParityInventory } from "./confinement-parity.js";
import { makeRealmError } from "./errors.js";

// The kinds of grant a confinement overlay can carry and the base policy can hold.
export type GrantKind = "egress" | "workspace-root" | "capability" | "shell" | "credential" | "broker";

// One authority the policy grants. The id is stable and human-readable:
//   egress:<host>:<port>, workspace-root:<absolute path>, capability:<host or *>:<capability>, shell:enabled,
//   credential:<pattern>, broker:<capability id> (only for a phase's brokers scope, never a base inventory grant).
// `*` stands for every host without an entry in capabilityTokens.profiles.
export interface Grant {
  readonly id: string;
  readonly kind: GrantKind;
}

// The grants of a base policy, by kind, that an overlay is compared against.
export interface GrantInventory {
  readonly source: "in-repo-derived";
  readonly grants: readonly Grant[];
  // The ids of the policy's brokered capabilities (`git` for gitCredentials), sorted; absent when it declares none. They are not
  // grants of the inventory: the overlay has no session-wide broker list, so they only bound what a phase's brokers scope may name.
  readonly brokers?: readonly string[];
}

// How an overlay grant relates to the base policy: equal, narrower, or wider (refused).
export type GrantStatus = "reproduced" | "tightened" | "WIDENED";

// The status of one overlay grant against the base policy grant it was compared to.
export interface GrantComparison {
  readonly grant: string;
  readonly kind: GrantKind;
  readonly status: GrantStatus;
}

// The comparison of every overlay grant against the base inventory, with the overall verdict.
export interface ComparisonReport {
  readonly source: "in-repo-derived";
  // Whether the comparison held the grants to an environment-parity inventory.
  readonly baseline: "external baseline not yet consumed" | "environment-parity inventory consumed";
  readonly entries: readonly GrantComparison[];
  readonly reproduced: number;
  readonly tightened: number;
  readonly widened: number;
  // False when any grant is WIDENED.
  readonly ok: boolean;
}

// One derivation step: a grant a graph phase asked for and whether it was admitted or refused.
export interface TraceEntry {
  readonly grant: string;
  readonly kind: GrantKind;
  // The phases that asked for the grant; empty for an implicit grant.
  readonly phases: readonly string[];
  readonly outcome: "granted" | "refused";
  // The base grants that cover it; empty when refused.
  readonly basis: readonly string[];
  readonly code: "POLICY_DENIED" | null;
  readonly reason: "covered-by-base" | "implicit" | "not-in-base";
}

// The result of `derive`: the overlay, the grant-by-grant trace and the comparison against the base policy.
export interface DerivationResult {
  // True only when nothing was refused and nothing is WIDENED.
  readonly ok: boolean;
  readonly overlay: ConfinementOverlay;
  readonly trace: readonly TraceEntry[];
  readonly comparison: ComparisonReport;
}

const EGRESS_PREFIX = "egress:";
const ROOT_PREFIX = "workspace-root:";
const CAPABILITY_PREFIX = "capability:";
const BROKER_PREFIX = "broker:";
const DEFAULT_HOST = "*";
const SHELL_ID = "shell:enabled";
const ATTACH_ID = `${CAPABILITY_PREFIX}${DEFAULT_HOST}:daemon.attach`;

function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function capabilityOf(grantId: string): string {
  return grantId.slice(grantId.lastIndexOf(":") + 1);
}

// The grants of a policy. A policy that already carries a confinement ceiling (a loaded, merged policy) reports the
// narrowed capabilities, so the inventory is always what the daemon enforces.
export function inventoryOf(policy: Policy): GrantInventory {
  const byId = new Map<string, Grant>();
  const add = (id: string, kind: GrantKind): void => {
    byId.set(id, { id, kind });
  };
  for (const rule of policy.egressAllow) {
    add(`${EGRESS_PREFIX}${egressKey(rule)}`, "egress");
  }
  for (const root of policy.workspaceRoots) {
    add(`${ROOT_PREFIX}${root}`, "workspace-root");
  }
  const ceiling = policy.capabilityTokens?.ceiling;
  const admitted = (capabilities: readonly string[]): readonly string[] =>
    capabilities.filter((capability) => ceiling === undefined || ceiling.includes(capability));
  for (const capability of admitted(CONFINEMENT_TOOLS)) {
    add(`${CAPABILITY_PREFIX}${DEFAULT_HOST}:${capability}`, "capability");
  }
  for (const [host, capabilities] of Object.entries(policy.capabilityTokens?.profiles ?? {})) {
    for (const capability of admitted(capabilities)) {
      add(`${CAPABILITY_PREFIX}${host}:${capability}`, "capability");
    }
  }
  if (policy.shellEnabled) {
    add(SHELL_ID, "shell");
  }
  for (const pattern of policy.credentialAllow) {
    add(`credential:${pattern}`, "credential");
  }
  const grants = [...byId.values()].sort((left, right) => byCodeUnit(left.id, right.id));
  const brokers = compileBrokerRegistry(policy)
    .map((capability) => capability.id)
    .sort(byCodeUnit);
  return { source: "in-repo-derived", grants, ...(brokers.length === 0 ? {} : { brokers }) };
}

// The digest an overlay records of the inventory it was derived against. The broker ids are left out on purpose: they are no
// session-wide grant, so a policy's digest stays what it was before per-phase scoping existed and an overlay derived then still loads.
export function inventoryDigest(inventory: GrantInventory): string {
  return confinementDigest(inventory.grants.map((grant) => grant.id));
}

// The grants an overlay leaves in force over an inventory. Egress, roots and capabilities are the overlay's own lists;
// a capability a host's own profile grants stays only when the overlay's ceiling keeps it; the shell grant stays only
// when the ceiling carries exec.shell; credentials are not an overlay dimension and pass through unchanged.
function derivedGrantsOf(overlay: ConfinementOverlay, inventory: GrantInventory): readonly Grant[] {
  const derived = new Map<string, Grant>();
  const add = (grant: Grant): void => {
    derived.set(grant.id, grant);
  };
  for (const rule of overlay.egressAllow) {
    add({ id: `${EGRESS_PREFIX}${egressKey(rule)}`, kind: "egress" });
  }
  for (const root of overlay.workspaceRoots) {
    add({ id: `${ROOT_PREFIX}${root}`, kind: "workspace-root" });
  }
  const ceiling = new Set<string>(overlay.capabilities);
  for (const capability of overlay.capabilities) {
    add({ id: `${CAPABILITY_PREFIX}${DEFAULT_HOST}:${capability}`, kind: "capability" });
  }
  if (ceiling.has("exec.shell")) {
    add({ id: SHELL_ID, kind: "shell" });
  }
  for (const grant of inventory.grants) {
    if (grant.kind === "credential") {
      add(grant);
    } else if (grant.kind === "capability" && ceiling.has(capabilityOf(grant.id))) {
      add(grant);
    }
  }
  return [...derived.values()];
}

// Compares an overlay with a base inventory, grant by grant. Every base grant is reproduced (the overlay keeps it) or
// tightened (the overlay drops it, or narrows a root to a path inside it). A grant the overlay holds that the base does
// not is WIDENED, except a path inside a base root, which is the narrowing of that root and has no entry of its own. With an
// environment-parity inventory, every grant left in force (the base's own included) must also be one the inventory admits, or a
// path inside a root it admits; a grant it does not admit is WIDENED.
export function compare(overlay: ConfinementOverlay, inventory: GrantInventory, parity?: ParityInventory): ComparisonReport {
  const derived = derivedGrantsOf(overlay, inventory);
  const derivedIds = new Set(derived.map((grant) => grant.id));
  const baseIds = new Set(inventory.grants.map((grant) => grant.id));
  const baseRoots = inventory.grants.filter((grant) => grant.kind === "workspace-root").map((grant) => grant.id.slice(ROOT_PREFIX.length));
  const entries: GrantComparison[] = inventory.grants.map((grant) => ({
    grant: grant.id,
    kind: grant.kind,
    status: derivedIds.has(grant.id) ? "reproduced" : "tightened",
  }));
  for (const grant of derived) {
    if (baseIds.has(grant.id)) {
      continue;
    }
    const narrowed =
      grant.kind === "workspace-root" && baseRoots.some((root) => isPathInside(root, grant.id.slice(ROOT_PREFIX.length)));
    if (!narrowed) {
      entries.push({ grant: grant.id, kind: grant.kind, status: "WIDENED" });
    }
  }
  if (parity !== undefined) {
    const admitted = new Set(parity.grants);
    const admittedRoots = parity.grants.filter((id) => id.startsWith(ROOT_PREFIX)).map((id) => id.slice(ROOT_PREFIX.length));
    for (const grant of derived) {
      const inParity =
        admitted.has(grant.id) ||
        (grant.kind === "workspace-root" && admittedRoots.some((root) => isPathInside(root, grant.id.slice(ROOT_PREFIX.length))));
      if (inParity) {
        continue;
      }
      const at = entries.findIndex((entry) => entry.grant === grant.id);
      if (at >= 0) {
        entries[at] = { grant: grant.id, kind: grant.kind, status: "WIDENED" };
      } else {
        entries.push({ grant: grant.id, kind: grant.kind, status: "WIDENED" });
      }
    }
  }
  // A phase's scopes can only narrow (FF-C-5): a path outside every overlay root, a tool outside the overlay's capabilities and a
  // broker the base policy does not declare are WIDENED, however the overlay was produced (a hand-built one included).
  const baseBrokers = new Set(inventory.brokers ?? []);
  const widen = (grant: Grant): void => {
    const at = entries.findIndex((entry) => entry.grant === grant.id);
    entries[at >= 0 ? at : entries.length] = { grant: grant.id, kind: grant.kind, status: "WIDENED" };
  };
  for (const phase of overlay.phases) {
    for (const path of phase.paths ?? []) {
      if (!overlay.workspaceRoots.some((root) => isPathInside(root, path))) {
        widen({ id: `${ROOT_PREFIX}${path}`, kind: "workspace-root" });
      }
    }
    for (const tool of phase.tools ?? []) {
      if (!overlay.capabilities.includes(tool)) {
        widen({ id: `${CAPABILITY_PREFIX}${DEFAULT_HOST}:${tool}`, kind: "capability" });
      }
    }
    for (const broker of phase.brokers ?? []) {
      if (!baseBrokers.has(broker)) {
        widen({ id: `${BROKER_PREFIX}${broker}`, kind: "broker" });
      }
    }
  }
  entries.sort((left, right) => byCodeUnit(left.grant, right.grant));
  const count = (status: GrantStatus): number => entries.filter((entry) => entry.status === status).length;
  const widened = count("WIDENED");
  return {
    source: inventory.source,
    baseline: parity === undefined ? "external baseline not yet consumed" : "environment-parity inventory consumed",
    entries,
    reproduced: count("reproduced"),
    tightened: count("tightened"),
    widened,
    ok: widened === 0,
  };
}

interface AskedGrant {
  readonly kind: GrantKind;
  readonly phases: string[];
}

// Derives the overlay a graph needs from a base policy, with the grant-by-grant trace and the comparison against the
// base inventory. The base is only read. A grant the base does not hold is refused, named in the trace with
// POLICY_DENIED, and left out of the overlay (and out of the phase contracts); the result is then not ok. The same
// graph and policy always give the same result, in the same order. With an environment-parity inventory the comparison also
// holds the derived grants to it (compare).
export function derive(graph: ConfinementGraph, base: Policy, parity?: ParityInventory): DerivationResult {
  const inventory = inventoryOf(base);
  const baseIds = new Set(inventory.grants.map((grant) => grant.id));
  const baseRoots = base.workspaceRoots;
  const baseBrokers = new Set(inventory.brokers ?? []);
  const requests = new Map<string, AskedGrant>();
  const request = (id: string, kind: GrantKind, phase: string): void => {
    const existing = requests.get(id);
    if (existing === undefined) {
      requests.set(id, { kind, phases: [phase] });
    } else if (!existing.phases.includes(phase)) {
      existing.phases.push(phase);
    }
  };
  for (const phase of graph.phases) {
    for (const rule of phase.hosts) {
      request(`${EGRESS_PREFIX}${egressKey(rule)}`, "egress", phase.id);
    }
    for (const path of phase.paths) {
      request(`${ROOT_PREFIX}${path}`, "workspace-root", phase.id);
    }
    for (const tool of phase.tools) {
      request(`${CAPABILITY_PREFIX}${DEFAULT_HOST}:${tool}`, "capability", phase.id);
    }
    for (const broker of phase.brokers ?? []) {
      request(`${BROKER_PREFIX}${broker}`, "broker", phase.id);
    }
  }
  const trace: TraceEntry[] = [];
  const granted = new Set<string>();
  for (const [id, asked] of requests) {
    const basis = basisOf(id, asked.kind, baseIds, baseRoots, baseBrokers);
    if (basis.length > 0) {
      granted.add(id);
      trace.push({ grant: id, kind: asked.kind, phases: asked.phases, outcome: "granted", basis, code: null, reason: "covered-by-base" });
    } else {
      trace.push({ grant: id, kind: asked.kind, phases: asked.phases, outcome: "refused", basis: [], code: "POLICY_DENIED", reason: "not-in-base" });
    }
  }
  // daemon.attach is the one capability every host token needs to attach at all: always in the ceiling when the base has it.
  if (baseIds.has(ATTACH_ID) && !granted.has(ATTACH_ID)) {
    granted.add(ATTACH_ID);
    trace.push({ grant: ATTACH_ID, kind: "capability", phases: [], outcome: "granted", basis: [ATTACH_ID], code: null, reason: "implicit" });
  }
  trace.sort((left, right) => byCodeUnit(left.grant, right.grant));

  const egressByKey = new Map<string, { host: string; port: number }>();
  for (const phase of graph.phases) {
    for (const rule of phase.hosts) {
      if (granted.has(`${EGRESS_PREFIX}${egressKey(rule)}`)) {
        egressByKey.set(egressKey(rule), { host: rule.host, port: rule.port });
      }
    }
  }
  const egressAllow = [...egressByKey.values()].sort((left, right) => byCodeUnit(left.host, right.host) || left.port - right.port);
  const workspaceRoots = [...granted]
    .filter((id) => id.startsWith(ROOT_PREFIX))
    .map((id) => id.slice(ROOT_PREFIX.length))
    .sort(byCodeUnit);
  const capabilities = CONFINEMENT_TOOLS.filter((tool: ConfinementTool) => granted.has(`${CAPABILITY_PREFIX}${DEFAULT_HOST}:${tool}`));
  const overlay: ConfinementOverlay = {
    version: CONFINEMENT_OVERLAY_VERSION,
    kind: CONFINEMENT_OVERLAY_KIND,
    graphDigest: confinementGraphDigest(graph),
    inventoryDigest: inventoryDigest(inventory),
    egressAllow,
    workspaceRoots,
    capabilities,
    initial: graph.initial,
    phases: graph.phases.map((phase) => ({
      id: phase.id,
      justification: phase.justification,
      egress: phase.hosts.filter((rule) => granted.has(`${EGRESS_PREFIX}${egressKey(rule)}`)),
      // A dimension the phase declares is scoped to what the base admits (what it asked for beyond that is refused in the trace and
      // left out, so a phase that asked for nothing admissible is scoped to nothing); one it does not declare is left unscoped.
      ...(phase.paths.length === 0 ? {} : { paths: phase.paths.filter((path) => granted.has(`${ROOT_PREFIX}${path}`)) }),
      ...(phase.tools.length === 0
        ? {}
        : {
            // daemon.attach is what a host needs to attach and retry at all, so a scoped phase keeps it when the ceiling has it.
            tools: CONFINEMENT_TOOLS.filter(
              (tool: ConfinementTool) =>
                granted.has(`${CAPABILITY_PREFIX}${DEFAULT_HOST}:${tool}`) && (phase.tools.includes(tool) || `${CAPABILITY_PREFIX}${DEFAULT_HOST}:${tool}` === ATTACH_ID),
            ),
          }),
      ...(phase.brokers === undefined ? {} : { brokers: phase.brokers.filter((broker) => granted.has(`${BROKER_PREFIX}${broker}`)) }),
    })),
    edges: graph.edges,
  };
  const comparison = compare(overlay, inventory, parity);
  return { ok: comparison.ok && !trace.some((entry) => entry.outcome === "refused"), overlay, trace, comparison };
}

// The base grants that cover one requested grant: empty when the base does not hold it.
function basisOf(
  id: string,
  kind: GrantKind,
  baseIds: ReadonlySet<string>,
  baseRoots: readonly string[],
  baseBrokers: ReadonlySet<string>,
): readonly string[] {
  if (kind === "broker") {
    return baseBrokers.has(id.slice(BROKER_PREFIX.length)) ? [id] : [];
  }
  if (kind === "workspace-root") {
    const path = id.slice(ROOT_PREFIX.length);
    return baseRoots
      .filter((root) => isPathInside(root, path))
      .map((root) => `${ROOT_PREFIX}${root}`)
      .sort(byCodeUnit);
  }
  if (!baseIds.has(id)) {
    return [];
  }
  // A shell call needs both the capability and the policy's shellEnabled.
  if (kind === "capability" && capabilityOf(id) === "exec.shell") {
    return baseIds.has(SHELL_ID) ? [id, SHELL_ID] : [];
  }
  return [id];
}

// Merges an overlay into a base policy and returns the effective policy. It compares first: an overlay that widens any
// grant of the base is refused with POLICY_DENIED and nothing is merged. Otherwise every dimension is an intersection
// with the base, so the result can only be narrower:
//   egressAllow      the base rules that the initial phase's contract names (the session starts in that phase);
//   workspaceRoots   the overlay's roots that lie inside a base root;
//   shellEnabled     the base value, and the overlay's ceiling carries exec.shell;
//   capabilityTokens the base, plus the ceiling that profileFor applies to every host's profile;
//   confinement      the base's overlayPath, graphPath, parityPath and requireBindingReceipt, plus `resolved`: the phase contracts and edges the daemon switches over.
// An overlay applied to a policy whose capabilityTokens.mode is not enforce is refused with POLICY_DENIED (see below).
// The base policy value is not modified.
export function applyConfinementOverlay(policy: Policy, overlay: ConfinementOverlay, parity?: ParityInventory): Policy {
  if (!compare(overlay, inventoryOf(policy), parity).ok) {
    throw makeRealmError("POLICY_DENIED");
  }
  const initial = overlay.phases.find((phase) => phase.id === overlay.initial);
  const tokens = policy.capabilityTokens;
  if (initial === undefined || tokens === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  // The overlay's capability ceiling is applied by profileFor, which only the capability gate consults, and the gate exists only
  // under mode enforce. With the opt-out (mode off) the ceiling would be recorded and reported as tightened while every tool
  // stayed callable, so the merge refuses instead of giving that assurance.
  if (tokens.mode !== "enforce") {
    throw makeRealmError("POLICY_DENIED");
  }
  const initialKeys = new Set(initial.egress.map(egressKey));
  const { overlayPath, graphPath, parityPath, requireBindingReceipt } = policy.confinement ?? {};
  return {
    ...policy,
    egressAllow: policy.egressAllow.filter((rule) => initialKeys.has(egressKey(rule))),
    workspaceRoots: overlay.workspaceRoots.filter((path) => policy.workspaceRoots.some((root) => isPathInside(root, path))),
    shellEnabled: policy.shellEnabled && overlay.capabilities.includes("exec.shell"),
    capabilityTokens: { ...tokens, ceiling: overlay.capabilities },
    confinement: {
      ...(overlayPath === undefined ? {} : { overlayPath }),
      ...(graphPath === undefined ? {} : { graphPath }),
      ...(parityPath === undefined ? {} : { parityPath }),
      ...(requireBindingReceipt === undefined ? {} : { requireBindingReceipt }),
      resolved: { initial: overlay.initial, phases: overlay.phases, edges: overlay.edges },
    },
  };
}
