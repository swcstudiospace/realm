// The confinement graph and the confinement overlay (Realm 20, E4 and E10). Both are small versioned JSON
// documents, parsed here and nowhere else; the derivation of one from the other is src/core/confinement-derive.ts.
//
// The graph is the declarative input: phases (nodes) that each declare what they need, and edges that order them.
// A phase declares `hosts` (its egress contract: exact host:port destinations, with one justification for the
// contract), `paths` (absolute directories it works in), `tools` (the host capabilities it calls) and optionally `brokers` (the
// brokered capabilities it uses). The overlay is
// the derived output: the session-wide ceiling (the union over the phases, already narrowed to the base policy), the
// per-phase egress contracts (and, optionally, the per-phase paths, tools and brokers scopes), and the order. The overlay is a separate file named by the policy key
// confinement.overlayPath; the base policy file is never rewritten by it (policy.ts merges it at load, and the merge
// can only narrow).
//
// Every parser here fails closed: any deviation from the closed schema, any bound exceeded, a cycle, a dangling edge,
// a phase the initial phase cannot reach, or text that is not valid JSON is SCHEMA_INVALID. The error carries no value
// read from the document, so a refused document never reaches a log. Nothing here touches the file system, the
// environment or a clock.

import { createHash } from "node:crypto";
import { isAbsolute, normalize, relative, sep } from "node:path";
import type { EgressRule } from "../contract/validate.js";
import { validateEgressAllow } from "../runtime/egress.js";
import { CAPABILITY_ID_PATTERN } from "./broker-registry.js";
import { makeRealmError } from "./errors.js";

const CONFINEMENT_GRAPH_VERSION = 1;
// The version of the overlay document format.
export const CONFINEMENT_OVERLAY_VERSION = 1;
// The `kind` field every confinement overlay document carries.
export const CONFINEMENT_OVERLAY_KIND = "realm-confinement-overlay";

// The largest document either parser reads, in UTF-8 bytes. Callers that read a file check its size first.
export const CONFINEMENT_MAX_BYTES = 262_144;
const MAX_PHASES = 64;
const MAX_HOSTS = 64;
const MAX_PATHS = 64;
const MAX_BROKERS = 64;
const MAX_EDGES = 512;
const MAX_JUSTIFICATION_CHARS = 256;
const MAX_PATH_CHARS = 4096;

// The nine capabilities a host token can carry (policy.schema.json capabilityTokens.profiles). A test pins this list
// to TOKEN_CAPABILITIES so the two cannot drift. Sorted by code unit.
export const CONFINEMENT_TOOLS = [
  "daemon.attach",
  "exec.argv",
  "exec.shell",
  "fs.destructive",
  "fs.list",
  "fs.read",
  "fs.write",
  "knowledge.read",
  "realm.heal",
] as const;
// A tool name a graph phase may declare it needs.
export type ConfinementTool = (typeof CONFINEMENT_TOOLS)[number];

const PHASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

// One phase of the graph: its egress contract and the other needs it declares. Lists are deduplicated and sorted.
//
// Each of `paths`, `tools` and `brokers` scopes its dimension for that phase (Realm 20 E4, FF-C-5): a phase that declares a
// non-empty `paths` or `tools` may use only those while it is in force, and one that declares none keeps the session-wide
// list of the overlay (the union over the phases), as before per-phase scoping existed. `brokers` has no always-needed entry
// to fall back on, so its absence keeps every broker and a declared empty list means no broker in that phase.
export interface GraphPhase {
  readonly id: string;
  // Why the egress contract exists. Empty only when the phase declares no hosts.
  readonly justification: string;
  readonly hosts: readonly EgressRule[];
  readonly paths: readonly string[];
  readonly tools: readonly ConfinementTool[];
  // The ids of the brokered capabilities the phase may use (policy keys brokers and gitCredentials, where git is `git`).
  readonly brokers?: readonly string[];
}

// One ordering edge of the confinement graph: phase `from` precedes phase `to`.
export interface GraphEdge {
  readonly from: string;
  readonly to: string;
}

// A parsed, normalised graph. Phases are in topological order (ties broken by id), edges are sorted, and `initial` is
// the one phase the session starts in. The same document in any phase or edge order parses to the same value.
export interface ConfinementGraph {
  readonly version: typeof CONFINEMENT_GRAPH_VERSION;
  readonly initial: string;
  readonly phases: readonly GraphPhase[];
  readonly edges: readonly GraphEdge[];
}

// One phase of the overlay: the egress contract the daemon applies while the session is in that phase, and the scopes of the
// other dimensions. A member that is present scopes its dimension for the phase (an empty list admits nothing); an absent
// member leaves the dimension at the session-wide overlay list. Each scope can only narrow: `paths` lie inside the overlay's
// workspaceRoots, `tools` inside its capabilities, and `brokers` are checked against the base policy by compare.
export interface OverlayPhase {
  readonly id: string;
  readonly justification: string;
  readonly egress: readonly EgressRule[];
  readonly paths?: readonly string[];
  readonly tools?: readonly ConfinementTool[];
  readonly brokers?: readonly string[];
}

// The derived artifact. egressAllow, workspaceRoots and capabilities are session-wide ceilings that the loader
// intersects with the base policy; phases carry the per-phase contracts, each a subset of egressAllow.
export interface ConfinementOverlay {
  readonly version: typeof CONFINEMENT_OVERLAY_VERSION;
  readonly kind: typeof CONFINEMENT_OVERLAY_KIND;
  // Digest of the graph the overlay was derived from, and of the base grant inventory it was derived against.
  readonly graphDigest: string;
  readonly inventoryDigest: string;
  readonly egressAllow: readonly EgressRule[];
  readonly workspaceRoots: readonly string[];
  readonly capabilities: readonly ConfinementTool[];
  readonly initial: string;
  readonly phases: readonly OverlayPhase[];
  readonly edges: readonly GraphEdge[];
}

function fail(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The record, when it has no key outside the allowed set.
function closedRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) {
    return fail();
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail();
    }
  }
  return value;
}

function listOf(value: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    return fail();
  }
  return value;
}

// Plain code-unit order, so the result does not depend on the locale.
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseText(text: unknown): unknown {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > CONFINEMENT_MAX_BYTES) {
    return fail();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser message can quote document content, so it is discarded.
    return fail();
  }
}

function phaseIdOf(value: unknown): string {
  if (typeof value !== "string" || !PHASE_ID_PATTERN.test(value)) {
    return fail();
  }
  return value;
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function justificationOf(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_JUSTIFICATION_CHARS || hasControlCharacter(value)) {
    return fail();
  }
  return value;
}

// An absolute, already-normalised path with no trailing separator (the root itself excepted) and no NUL.
function pathOf(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_PATH_CHARS ||
    value.includes("\0") ||
    !isAbsolute(value) ||
    normalize(value) !== value ||
    (value.length > 1 && value.endsWith("/"))
  ) {
    return fail();
  }
  return value;
}

function pathsOf(value: unknown): readonly string[] {
  return [...new Set(listOf(value, MAX_PATHS).map(pathOf))].sort(byCodeUnit);
}

function isConfinementTool(value: unknown): value is ConfinementTool {
  return typeof value === "string" && (CONFINEMENT_TOOLS as readonly string[]).includes(value);
}

function toolsOf(value: unknown): readonly ConfinementTool[] {
  const tools = listOf(value, CONFINEMENT_TOOLS.length * 2).map((item): ConfinementTool => {
    if (!isConfinementTool(item)) {
      return fail();
    }
    return item;
  });
  return [...new Set(tools)].sort(byCodeUnit);
}

function brokersOf(value: unknown): readonly string[] {
  const ids = listOf(value, MAX_BROKERS).map((item): string => {
    if (typeof item !== "string" || !CAPABILITY_ID_PATTERN.test(item)) {
      return fail();
    }
    return item;
  });
  return [...new Set(ids)].sort(byCodeUnit);
}

// The grant key of an egress rule: the host is matched case-insensitively, as the supervisor resolves it.
export function egressKey(rule: EgressRule): string {
  return `${rule.host.toLowerCase()}:${String(rule.port)}`;
}

function compareRules(left: EgressRule, right: EgressRule): number {
  return byCodeUnit(left.host, right.host) || left.port - right.port;
}

// Validates the rules through the egress seam (validateEgressAllow, the one validator), lowercases the hosts,
// deduplicates and sorts. Each entry must carry exactly host and port.
function rulesOf(value: unknown, max: number): readonly EgressRule[] {
  const raw = listOf(value, max).map((entry) => {
    const record = closedRecord(entry, ["host", "port"]);
    return { host: record["host"], port: record["port"] };
  });
  const validated = validateEgressAllow(raw);
  const byKey = new Map<string, EgressRule>();
  for (const rule of validated) {
    const normalised = { host: rule.host.toLowerCase(), port: rule.port };
    byKey.set(egressKey(normalised), normalised);
  }
  return [...byKey.values()].sort(compareRules);
}

function edgesOf(value: unknown, phaseIds: ReadonlySet<string>): readonly GraphEdge[] {
  const byKey = new Map<string, GraphEdge>();
  for (const entry of listOf(value, MAX_EDGES)) {
    const record = closedRecord(entry, ["from", "to"]);
    const from = phaseIdOf(record["from"]);
    const to = phaseIdOf(record["to"]);
    if (from === to || !phaseIds.has(from) || !phaseIds.has(to)) {
      fail();
    }
    byKey.set(`${from}\0${to}`, { from, to });
  }
  return [...byKey.values()].sort((left, right) => byCodeUnit(left.from, right.from) || byCodeUnit(left.to, right.to));
}

// Orders the phases topologically (Kahn's algorithm; the ready set is kept sorted, so ties break by id) and checks
// that the graph is acyclic, that `initial` has no incoming edge, and that every phase is reachable from it. A phase
// nobody can enter would widen the ceiling for nothing, so it is refused rather than ignored. Returns the order.
function orderOf(phaseIds: readonly string[], edges: readonly GraphEdge[], initial: string): readonly string[] {
  const indegree = new Map<string, number>(phaseIds.map((id): [string, number] => [id, 0]));
  const successors = new Map<string, string[]>(phaseIds.map((id): [string, string[]] => [id, []]));
  for (const edge of edges) {
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    successors.get(edge.from)?.push(edge.to);
  }
  if (indegree.get(initial) !== 0) {
    return fail();
  }
  const ready = phaseIds.filter((id) => indegree.get(id) === 0).sort(byCodeUnit);
  const order: string[] = [];
  while (ready.length > 0) {
    const next = ready.shift();
    if (next === undefined) {
      break;
    }
    order.push(next);
    for (const successor of successors.get(next) ?? []) {
      const remaining = (indegree.get(successor) ?? 0) - 1;
      indegree.set(successor, remaining);
      if (remaining === 0) {
        ready.push(successor);
      }
    }
    ready.sort(byCodeUnit);
  }
  if (order.length !== phaseIds.length) {
    return fail();
  }
  const reached = new Set<string>([initial]);
  const frontier = [initial];
  while (frontier.length > 0) {
    const current = frontier.pop();
    for (const successor of current === undefined ? [] : (successors.get(current) ?? [])) {
      if (!reached.has(successor)) {
        reached.add(successor);
        frontier.push(successor);
      }
    }
  }
  if (reached.size !== phaseIds.length) {
    return fail();
  }
  return order;
}

// The `initial` a graph names, or its one source phase when it names none. Several sources and none are both refused.
function initialOf(value: unknown, phaseIds: readonly string[], edges: readonly GraphEdge[]): string {
  if (value !== undefined) {
    return phaseIdOf(value);
  }
  const targets = new Set(edges.map((edge) => edge.to));
  const sources = phaseIds.filter((id) => !targets.has(id));
  const [only] = sources;
  if (sources.length !== 1 || only === undefined) {
    return fail();
  }
  return only;
}

function graphPhaseOf(value: unknown): GraphPhase {
  const record = closedRecord(value, ["id", "justification", "needs"]);
  const needs = closedRecord(record["needs"] ?? {}, ["hosts", "paths", "tools", "brokers"]);
  const hosts = rulesOf(needs["hosts"] ?? [], MAX_HOSTS);
  const justification =
    record["justification"] === undefined && hosts.length === 0 ? "" : justificationOf(record["justification"]);
  return {
    id: phaseIdOf(record["id"]),
    justification,
    hosts,
    paths: pathsOf(needs["paths"] ?? []),
    tools: toolsOf(needs["tools"] ?? []),
    ...(needs["brokers"] === undefined ? {} : { brokers: brokersOf(needs["brokers"]) }),
  };
}

// Parses and normalises a confinement graph document. Throws SCHEMA_INVALID for anything malformed.
export function parseConfinementGraph(text: string): ConfinementGraph {
  const root = closedRecord(parseText(text), ["version", "initial", "phases", "edges"]);
  if (root["version"] !== CONFINEMENT_GRAPH_VERSION) {
    fail();
  }
  const parsed = listOf(root["phases"], MAX_PHASES).map(graphPhaseOf);
  const ids = parsed.map((phase) => phase.id);
  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    fail();
  }
  const edges = edgesOf(root["edges"] ?? [], new Set(ids));
  const initial = initialOf(root["initial"], ids, edges);
  const order = orderOf(ids, edges, initial);
  const byId = new Map(parsed.map((phase): [string, GraphPhase] => [phase.id, phase]));
  const phases = order.map((id): GraphPhase => byId.get(id) ?? fail());
  return { version: CONFINEMENT_GRAPH_VERSION, initial, phases, edges };
}

function digestOf(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

// The digest of a normalised graph: the same graph in any input order has the same digest.
export function confinementGraphDigest(graph: ConfinementGraph): string {
  return digestOf({
    version: graph.version,
    initial: graph.initial,
    phases: graph.phases.map((phase) => ({
      id: phase.id,
      justification: phase.justification,
      hosts: phase.hosts,
      paths: phase.paths,
      tools: phase.tools,
      // Only a declared list is digested, so the digest of a graph that declares none is what it was before brokers existed.
      ...(phase.brokers === undefined ? {} : { brokers: phase.brokers }),
    })),
    edges: graph.edges,
  });
}

// The digest of any plain value, in the form the overlay carries.
export function confinementDigest(value: unknown): string {
  return digestOf(value);
}

function digestField(value: unknown): string {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) {
    return fail();
  }
  return value;
}

function overlayPhaseOf(value: unknown): OverlayPhase {
  const record = closedRecord(value, ["id", "justification", "egress", "paths", "tools", "brokers"]);
  const egress = rulesOf(record["egress"], MAX_HOSTS);
  const justification = record["justification"];
  if (typeof justification !== "string" || justification.length > MAX_JUSTIFICATION_CHARS || hasControlCharacter(justification)) {
    return fail();
  }
  if (egress.length > 0 && justification.length === 0) {
    return fail();
  }
  return {
    id: phaseIdOf(record["id"]),
    justification,
    egress,
    ...(record["paths"] === undefined ? {} : { paths: pathsOf(record["paths"]) }),
    ...(record["tools"] === undefined ? {} : { tools: toolsOf(record["tools"]) }),
    ...(record["brokers"] === undefined ? {} : { brokers: brokersOf(record["brokers"]) }),
  };
}

// Parses an overlay document. Besides the closed schema it checks that every phase contract is a subset of the
// session-wide egress ceiling, that every phase's paths and tools lie inside the overlay's workspaceRoots and capabilities,
// and that the phases and edges form the same kind of graph the parser above admits. Whether the overlay narrows a given base policy is not decided here (compare and
// applyConfinementOverlay do).
export function parseConfinementOverlay(text: string): ConfinementOverlay {
  const root = closedRecord(parseText(text), [
    "version",
    "kind",
    "graphDigest",
    "inventoryDigest",
    "egressAllow",
    "workspaceRoots",
    "capabilities",
    "initial",
    "phases",
    "edges",
  ]);
  if (root["version"] !== CONFINEMENT_OVERLAY_VERSION || root["kind"] !== CONFINEMENT_OVERLAY_KIND) {
    fail();
  }
  const egressAllow = rulesOf(root["egressAllow"], MAX_PHASES * MAX_HOSTS);
  const ceiling = new Set(egressAllow.map(egressKey));
  const phases = listOf(root["phases"], MAX_PHASES).map(overlayPhaseOf);
  const ids = phases.map((phase) => phase.id);
  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    fail();
  }
  const workspaceRoots = pathsOf(root["workspaceRoots"]);
  const capabilities = toolsOf(root["capabilities"]);
  for (const phase of phases) {
    // A phase's scopes are subsets of the session-wide lists: a phase can narrow the overlay, never widen it.
    if (
      !phase.egress.every((rule) => ceiling.has(egressKey(rule))) ||
      !(phase.paths ?? []).every((path) => workspaceRoots.some((rootPath) => isPathInside(rootPath, path))) ||
      !(phase.tools ?? []).every((tool) => capabilities.includes(tool))
    ) {
      fail();
    }
  }
  const edges = edgesOf(root["edges"], new Set(ids));
  const initial = phaseIdOf(root["initial"]);
  orderOf(ids, edges, initial);
  return {
    version: CONFINEMENT_OVERLAY_VERSION,
    kind: CONFINEMENT_OVERLAY_KIND,
    graphDigest: digestField(root["graphDigest"]),
    inventoryDigest: digestField(root["inventoryDigest"]),
    egressAllow,
    workspaceRoots,
    capabilities,
    initial,
    phases,
    edges,
  };
}

// The one serialisation of an overlay: two-space JSON with a trailing newline, keys in the declared order, so the same
// overlay is the same bytes.
export function renderConfinementOverlay(overlay: ConfinementOverlay): string {
  return `${JSON.stringify(overlay, null, 2)}\n`;
}

// Segment comparison, not a string prefix: /ws-other is not inside /ws. Equality counts as inside.
export function isPathInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  if (rel === "") {
    return true;
  }
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}
