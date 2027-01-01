/**
 * Continuum adapter for the Realm graph substrate (Graph Phase Continuum
 * upgrade, Wave 5). Mirrors R3 graph transitions (`src/session/graph-events.ts`,
 * states in `graph-states.ts`) into the estate continuum: one kernel node per
 * (graph, worktree) pair (`<graph_id>/<worktree_id>`, sanitised), driven with
 * the kernel driver discipline (SPEC §6, following the Wave 4 Substrate
 * adapter, which is this file's structural template): send the event to the
 * node's XState actor -> if the machine's history did not grow it is a
 * refusal (returned, never mirrored) -> for LAND, resolve the evidence ref
 * against `continuum_receipts` BEFORE touching the actor -> insert one
 * `continuum_transitions` row (seq = history length) -> publish to JetStream
 * subject `continuum.machine.<node_id>` (stream CONTINUUM_MACHINES) ->
 * persist the `continuum_snapshots` row (DELETE + INSERT).
 *
 * The Realm -> kernel mapping is `kernel/adapters/realm.md` (kernel spec
 * 1.0.0, phase machine 1.1.0):
 *   - queued -> proposed; running / reconciling -> active;
 *     waiting / paused / conflicted / failed -> held (conflicted via BLOCK);
 *     completed -> landed.
 *   - queued->running is ACTIVATE; moves wholly inside kernel `active`
 *     (running<->reconciling) are documented no-ops;
 *   - ->waiting / ->paused from an active state is HOLD, ->conflicted is
 *     BLOCK, ->failed from an active state is HOLD with kind=failure in the
 *     reason text (the machine records the origin; RESUME returns there);
 *   - exits from held states: waiting->running, paused->running and
 *     conflicted->reconciling are RESUME; failed->queued and paused->queued
 *     are REPROPOSE (the only backward edge);
 *   - held->held moves and queued->paused / queued->failed are documented
 *     no-ops (the kernel has no held->held edge and no HOLD/BLOCK from
 *     proposed — the Wave 4 Swarm precedent); the local JSONL record keeps
 *     those moves;
 *   - ->completed from running/reconciling is LAND behind guard §4.1: the
 *     mirror seeds a receipt (`rcpt-realm-<graphId>-<worktreeId>-<seq>`,
 *     detail citing graphId, worktreeId, per-worktree seq and cause) first
 *     and LANDs with `ledger://receipts/<id>`.
 *
 * Strangler seam: everything is inert until a caller hands an environment to
 * {@link initContinuumAdapter} in which `REALM_CONTINUUM_ADAPTER` is exactly
 * "1" (see {@link isEnabled}). This module never reads the process
 * environment itself, and the programs it runs (bendsql and the publisher)
 * get only the variables named in CHILD_ENV_NAMES. Mirror
 * failures NEVER throw into callers: they are appended to the
 * store-and-forward outbox (env `CONTINUUM_OUTBOX`, or a temp-dir default)
 * and warned on the console; `flushOutbox()` retries them.
 *
 * The adapter dual-writes NEW transitions only. Existing graph-event logs
 * are never backfilled or migrated by this module.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { EnvironmentLike } from "./paths.js";
import type { GraphEvent } from "./graph-events.js";
import type { GraphState } from "./graph-states.js";

/** Kernel event vocabulary (SPEC §3). */
export type ContinuumEvent =
  | { type: "ACTIVATE"; at: string }
  | { type: "GATE"; at: string; question: string }
  | { type: "GATE_APPROVE"; at: string; note?: string }
  | { type: "GATE_REJECT"; at: string; reason: string }
  | { type: "LAND"; at: string; evidenceRef: string }
  | { type: "HOLD"; at: string; reason: string }
  | { type: "BLOCK"; at: string; reason: string }
  | { type: "RESUME"; at: string }
  | { type: "REPROPOSE"; at: string; note?: string };

export interface MirrorResult {
  nodeId: string;
  event: string;
  refused: boolean;
  /** Why a refusal happened (machine refusal, unresolved evidence, disabled). */
  why?: string;
  /** Ledger seq (= machine history length) when the transition mirrored. */
  seq?: number;
  toState?: string;
  /** True for a documented kernel-granularity no-op (intra-active / held->held / from-proposed hold). */
  noop?: boolean;
}

interface HistoryRecord {
  from: string;
  to: string;
  event: string;
  at: string;
  note?: string;
  origin?: string;
}

interface ActorLike {
  send(event: ContinuumEvent): void;
  getSnapshot(): {
    value: unknown;
    context: {
      history: HistoryRecord[];
      gateQuestion?: string;
      holdReason?: string;
      holdOrigin?: string;
    };
  };
  getPersistedSnapshot(): unknown;
}

interface KernelModule {
  phaseStateMachine: unknown;
  KERNEL_VERSION: string;
  PHASE_MACHINE_VERSION: string;
  createActor: (
    machine: unknown,
    options: { input?: unknown; snapshot?: unknown },
  ) => ActorLike & { start(): ActorLike };
}

/** Every Realm graph state (graph-states.ts), for coverage helpers/tests. */
export const GRAPH_STATES: readonly GraphState[] = [
  "queued",
  "running",
  "waiting",
  "reconciling",
  "conflicted",
  "paused",
  "failed",
  "completed",
];

/** The adapter-spec state map (kernel/adapters/realm.md): Realm -> kernel. */
const STATE_MAP: Readonly<Record<GraphState, string>> = Object.freeze({
  queued: "proposed",
  running: "active",
  waiting: "held",
  reconciling: "active",
  conflicted: "held",
  paused: "held",
  failed: "held",
  completed: "landed",
});

/** Kernel state for a Realm graph state. */
export function kernelStateFor(state: GraphState): string {
  return STATE_MAP[state];
}

/** Sanitise one node-identity segment: no dots or whitespace. */
export function sanitiseSegment(segment: string): string {
  return segment.replace(/[.\s]+/g, "-");
}

/** Full kernel node id `<graph_id>/<worktree_id>`, both segments sanitised. */
export function deriveNodeId(graphId: string, worktreeId: string): string {
  return `${sanitiseSegment(graphId)}/${sanitiseSegment(worktreeId)}`;
}

const now = (): string => new Date().toISOString();
const esc = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "''");

// The environment the caller of initContinuumAdapter handed over; empty until then, so the adapter is off.
let environment: EnvironmentLike = {};

// The only inherited variables bendsql and the publisher receive: what they need to start and find their own files.
// PYTHONPATH is left out, so it cannot decide which code the publisher imports: when the nats package lives
// outside the system path, point CONTINUUM_PYTHON at the interpreter that has it.
const CHILD_ENV_NAMES = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "CONTINUUM_NATS_TOKEN_FILE"];

function childEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const name of CHILD_ENV_NAMES) {
    const value = environment[name];
    if (value !== undefined) selected[name] = value;
  }
  return { ...selected, ...extra };
}

/** Whether the adapter is switched on by env (strangler seam): exactly "1". */
export function isEnabled(env: EnvironmentLike = environment): boolean {
  return env["REALM_CONTINUUM_ADAPTER"] === "1";
}

// ---------------------------------------------------------------------------
// Pure mapping (adapter-spec event rules). No I/O: unit-tested directly.
// ---------------------------------------------------------------------------

export interface GraphTransitionLike {
  from: GraphState;
  to: GraphState;
  cause?: string;
}

export type MappingPlan =
  | { kind: "events"; events: ContinuumEvent[] }
  | { kind: "noop"; why: string }
  | { kind: "refused"; event: string; why: string };

const ACTIVE_LOCAL: ReadonlySet<string> = new Set(["running", "reconciling"]);
const HELD_LOCAL: ReadonlySet<string> = new Set(["waiting", "paused", "conflicted", "failed"]);

/**
 * Decide the kernel events for one Realm graph transition. LAND is planned
 * with an empty evidenceRef placeholder: the mirror seeds the receipt and
 * fills the ref in at mirror time (the pure planner never invents a ref).
 */
export function planKernelEvents(input: GraphTransitionLike, at: string = now()): MappingPlan {
  const { from, to } = input;
  const fromK = kernelStateFor(from);
  const toK = kernelStateFor(to);
  const reason = input.cause ?? `graph ${from}->${to}`;

  // queued->running: work begins.
  if (from === "queued" && to === "running") {
    return { kind: "events", events: [{ type: "ACTIVATE", at }] };
  }
  // ->completed from an active kernel state: LAND behind guard §4.1.
  if (to === "completed" && ACTIVE_LOCAL.has(from)) {
    return { kind: "events", events: [{ type: "LAND", at, evidenceRef: "" }] };
  }
  // Exits from held states.
  if (HELD_LOCAL.has(from)) {
    if (
      (from === "waiting" && to === "running") ||
      (from === "paused" && to === "running") ||
      (from === "conflicted" && to === "reconciling")
    ) {
      // RESUME returns the node to its recorded origin (active in every
      // reachable case here); the local target is intra-active detail.
      return { kind: "events", events: [{ type: "RESUME", at }] };
    }
    if ((from === "failed" && to === "queued") || (from === "paused" && to === "queued")) {
      return { kind: "events", events: [{ type: "REPROPOSE", at, note: `graph ${from}->${to}` }] };
    }
    if (HELD_LOCAL.has(to)) {
      return {
        kind: "noop",
        why: `held->held move ${from} -> ${to}: documented no-op (the kernel has no held->held edge); the local graph record keeps the move`,
      };
    }
  }
  // Entries into held states from an active kernel state.
  if (ACTIVE_LOCAL.has(from)) {
    if (to === "waiting" || to === "paused") {
      return { kind: "events", events: [{ type: "HOLD", at, reason }] };
    }
    if (to === "conflicted") {
      return { kind: "events", events: [{ type: "BLOCK", at, reason }] };
    }
    if (to === "failed") {
      return { kind: "events", events: [{ type: "HOLD", at, reason: `${reason}; kind=failure` }] };
    }
    if (ACTIVE_LOCAL.has(to)) {
      return {
        kind: "noop",
        why: `intra-active move ${from} -> ${to}: documented no-op at kernel granularity; the local graph record keeps the fine-grained move`,
      };
    }
  }
  // Holds attempted while still proposed: the kernel has no HOLD/BLOCK from
  // proposed (Wave 4 Swarm precedent, recorded) — documented no-op.
  if (from === "queued" && (to === "paused" || to === "failed")) {
    return {
      kind: "noop",
      why: `${from} -> ${to} while proposed: documented no-op (the kernel has no HOLD/BLOCK from proposed); the local graph record keeps the move`,
    };
  }
  return {
    kind: "refused",
    event: "UNKNOWN",
    why: `no kernel mapping for ${from} (${fromK}) -> ${to} (${toK}) in kernel/adapters/realm.md`,
  };
}

// ---------------------------------------------------------------------------
// Plane plumbing (Databend via bendsql, JetStream via the sibling publisher).
// ---------------------------------------------------------------------------

interface AdapterConfig {
  outboxPath: string;
  bendsql: string;
  passFile: string;
  python: string;
  natsUrl: string;
  publishScript: string;
  schemaFile: string;
}

let config: AdapterConfig | undefined;
let kernel: KernelModule | undefined;
let kernelLoadError: string | undefined;
let schemaApplied = false;
const actors = new Map<string, ActorLike>();
const registeredGraphs = new Set<string>();

/**
 * Resolve a sibling artefact (publisher script, vendored schema). Under
 * `bun`/ts source the file sits beside this module; under the compiled
 * `dist/` tree tsc does not copy .py/.sql files, so fall back to the
 * source-tree location (`dist/src/session` -> `<root>/src/session`).
 */
function siblingFile(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const direct = join(here, name);
  if (existsSync(direct)) return direct;
  const fromSource = join(here, "..", "..", "..", "src", "session", name);
  return existsSync(fromSource) ? fromSource : direct;
}

function defaultConfig(): AdapterConfig {
  const env = environment;
  // initContinuumAdapter refuses to start without HOME; nothing is ever written under this stand-in.
  const home = env["HOME"] ?? "/nonexistent";
  return {
    // Under the user's own directory: a fixed name in the shared temp directory could be pre-planted by another user.
    outboxPath: env["CONTINUUM_OUTBOX"] ?? join(home, ".continuum", "realm-continuum-outbox.jsonl"),
    bendsql: env["CONTINUUM_BENDSQL"] ?? "bendsql",
    passFile: env["CONTINUUM_PASS_FILE"] ?? join(home, ".continuum/databend-omega.pass"),
    python: env["CONTINUUM_PYTHON"] ?? "python3",
    natsUrl: env["CONTINUUM_NATS_URL"] ?? "nats://127.0.0.1:4422",
    publishScript: siblingFile("graph-continuum-publish.py"),
    schemaFile: siblingFile("graph-continuum-schema.sql"),
  };
}

/**
 * Take the caller's environment and initialise the adapter (idempotent). Safe
 * to call when disabled or without HOME: it then stays a no-op. Applies the vendored ledger
 * schema idempotently on first successful init.
 */
export function initContinuumAdapter(env: EnvironmentLike): boolean {
  // A copy, so a later change to the caller's object cannot change what the mirror does.
  environment = { ...env };
  if (!isEnabled() || environment["HOME"] === undefined) {
    // Switched on but unusable is a caller mistake, so say so rather than look switched off.
    if (isEnabled()) console.warn("[graph-continuum-adapter] REALM_CONTINUUM_ADAPTER=1 but HOME is not set: the mirror stays off");
    config = undefined;
    return false;
  }
  const ready = defaultConfig();
  config = ready;
  guarded("ensureSchema", {}, () => {
    ensureSchema(ready);
  });
  return true;
}

/** Whether init has run with the adapter enabled. */
function continuumReady(): boolean {
  return config !== undefined && isEnabled();
}

// Loaded only when the mirror is on: xstate is an optional dependency and the adapter is off by default.
function loadKernel(): KernelModule {
  if (kernel) return kernel;
  if (kernelLoadError) throw new Error(kernelLoadError);
  try {
    const req = createRequire(import.meta.url);
    const machine = req(siblingFile("continuum/phase-state.machine.mjs")) as {
      phaseStateMachine: unknown;
      PHASE_MACHINE_VERSION: string;
    };
    const xstate = req("xstate") as {
      createActor: KernelModule["createActor"];
    };
    kernel = { ...machine, KERNEL_VERSION: "1.0.0", createActor: xstate.createActor };
    return kernel;
  } catch (error) {
    kernelLoadError = `continuum kernel load failed: ${error instanceof Error ? error.message : String(error)}`;
    throw new Error(kernelLoadError, { cause: error });
  }
}

function dsn(cfg: AdapterConfig): string {
  const pass = readFileSync(cfg.passFile, "utf8").trim();
  return `databend://omega_prime:${pass}@127.0.0.1:18000/default?sslmode=disable`;
}

// The DSN carries the password, so it goes in the environment: an argv is readable by every local user.
function sql(cfg: AdapterConfig, query: string): string {
  return execFileSync(cfg.bendsql, [`--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`], {
    encoding: "utf8",
    env: childEnv({ BENDSQL_DSN: dsn(cfg) }),
  });
}

function sqlRows(cfg: AdapterConfig, query: string): string[][] {
  const out = sql(cfg, query).trim();
  return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

/** bendsql CSV-unquoting for a single raw field (kernel driver DF-064 shape). */
function unquoteField(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
}

function publish(cfg: AdapterConfig, subject: string, payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "continuum-realm-pub-"));
  try {
    const file = join(dir, "payload.json");
    writeFileSync(file, JSON.stringify(payload));
    return execFileSync(cfg.python, [cfg.publishScript, subject, file], {
      encoding: "utf8",
      env: childEnv({ CONTINUUM_NATS_URL: cfg.natsUrl }),
    }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function toOutbox(cfg: AdapterConfig, op: string, args: unknown, error: unknown): void {
  const line = JSON.stringify({
    at: now(),
    op,
    args,
    error: error instanceof Error ? error.message : String(error),
  });
  try {
    mkdirSync(dirname(cfg.outboxPath), { recursive: true, mode: 0o700 });
    appendFileSync(cfg.outboxPath, `${line}\n`);
  } catch {
    // The outbox itself is best-effort; the warning below still fires.
  }
  console.warn(`[graph-continuum-adapter] ${op} failed, queued to outbox: ${line}`);
}

/** Run one mirror op; on failure queue it in the outbox instead of throwing. */
function guarded<T>(op: string, args: unknown, run: () => T): T | undefined {
  const cfg = config ?? defaultConfig();
  try {
    return run();
  } catch (error) {
    toOutbox(cfg, op, args, error);
    return undefined;
  }
}

/** Apply the vendored ledger schema (idempotent; CREATE TABLE IF NOT EXISTS). */
function ensureSchema(cfg: AdapterConfig = config ?? defaultConfig()): void {
  if (schemaApplied) return;
  const raw = readFileSync(cfg.schemaFile, "utf8");
  const stmts = raw
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("CREATE TABLE"));
  for (const stmt of stmts) sql(cfg, stmt);
  schemaApplied = true;
}

function ensureGraph(cfg: AdapterConfig, graphId: string, title?: string, owner?: string): void {
  if (registeredGraphs.has(graphId)) return;
  const k = loadKernel();
  const existing = sqlRows(cfg, `SELECT graph_id FROM continuum_graphs WHERE graph_id = '${esc(graphId)}'`);
  if (!existing.length) {
    sql(
      cfg,
      `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES ('${esc(graphId)}', '${esc(title ?? `realm graph ${graphId}`)}', '${esc(owner ?? "realm")}', '${esc(k.KERNEL_VERSION)}', '${esc(k.PHASE_MACHINE_VERSION)}', '${now()}')`,
    );
  }
  registeredGraphs.add(graphId);
}

function restoreOrCreateActor(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): ActorLike {
  const cached = actors.get(nodeId);
  if (cached) return cached;
  const k = loadKernel();
  const rows = sqlRows(cfg, `SELECT snapshot FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`);
  let actor: ActorLike;
  if (rows.length) {
    const raw = unquoteField((rows[0] as string[]).join("\t"));
    actor = k.createActor(k.phaseStateMachine, { snapshot: JSON.parse(raw) }).start();
  } else {
    actor = k
      .createActor(k.phaseStateMachine, {
        input: { nodeId, title: title ?? nodeId, owner: owner ?? "realm" },
      })
      .start();
  }
  actors.set(nodeId, actor);
  return actor;
}

function persistSnapshot(cfg: AdapterConfig, actor: ActorLike, nodeId: string): void {
  const k = loadKernel();
  const snap = actor.getSnapshot();
  const ctx = snap.context;
  sql(cfg, `DELETE FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`);
  sql(
    cfg,
    `INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', '${esc(String(snap.value))}', '${esc(ctx.gateQuestion ?? "")}', '${esc(ctx.holdReason ?? "")}', '${esc(ctx.holdOrigin ?? "")}', '${esc(JSON.stringify(actor.getPersistedSnapshot()))}', '${esc(`${k.KERNEL_VERSION}/${k.PHASE_MACHINE_VERSION}`)}', '${now()}')`,
  );
}

/** Guard §4.1: a LAND ref resolves only against a real continuum_receipts row. */
function resolveEvidence(cfg: AdapterConfig, ref: string | undefined): boolean {
  if (!ref) return false;
  const match = /^ledger:\/\/receipts\/(.+)$/.exec(ref);
  if (!match) return false;
  const rows = sqlRows(cfg, `SELECT receipt_id FROM continuum_receipts WHERE receipt_id = '${esc(match[1] as string)}'`);
  return rows.length > 0;
}

/** Seed (replace) one evidence receipt row. */
function seedReceipt(id: string, tool: string, outcome: string, detail: string, correlationId = ""): void {
  if (!continuumReady()) return;
  const cfg = config as AdapterConfig;
  guarded("seedReceipt", { id, tool, outcome, detail }, () => {
    sql(cfg, `DELETE FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`);
    sql(
      cfg,
      `INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '${esc(correlationId)}', 'realm-continuum-adapter', '${esc(tool)}', '${esc(outcome)}', '${esc(detail)}')`,
    );
  });
}

/**
 * The driver discipline for one node (SPEC §6). Never throws: a machine
 * refusal or an unresolved LAND ref returns `{ refused: true, why }` and
 * mirrors nothing; an infrastructure failure is queued to the outbox and
 * reported as a refusal with the error as its reason.
 */
export function mirrorEvent(nodeId: string, event: ContinuumEvent, title?: string, owner?: string): MirrorResult {
  const base: MirrorResult = { nodeId, event: event.type, refused: true };
  if (!continuumReady()) return { ...base, why: "realm continuum adapter disabled or not initialised" };
  const cfg = config as AdapterConfig;
  const result = guarded("mirrorEvent", { nodeId, event }, (): MirrorResult => {
    ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
    // LAND evidence resolves BEFORE the actor is touched (guard §4.1).
    if (event.type === "LAND" && !resolveEvidence(cfg, event.evidenceRef)) {
      return { ...base, why: `evidence ref does not resolve: ${event.evidenceRef || "(empty)"}` };
    }
    const actor = restoreOrCreateActor(cfg, nodeId, title, owner);
    const before = actor.getSnapshot().context.history.length;
    actor.send(event);
    const history = actor.getSnapshot().context.history;
    if (history.length === before) {
      return {
        ...base,
        why: `machine refused ${event.type} in state ${String(actor.getSnapshot().value)}`,
      };
    }
    const rec = history[history.length - 1] as HistoryRecord;
    const origin = rec.origin ?? "";
    const evidenceRef = rec.event === "LAND" && event.type === "LAND" ? event.evidenceRef : "";
    sql(
      cfg,
      `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', ${String(history.length)}, '${esc(rec.from)}', '${esc(rec.to)}', '${esc(rec.event)}', ${origin ? `'${esc(origin)}'` : "NULL"}, ${evidenceRef ? `'${esc(evidenceRef)}'` : "NULL"}, '${esc(rec.at)}', '${esc(rec.note ?? "")}')`,
    );
    publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec });
    persistSnapshot(cfg, actor, nodeId);
    return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
  });
  return result ?? { ...base, why: "mirror failed; queued to outbox" };
}

/** Receipt id seeded for a worktree node's completion LAND. */
function completionReceiptId(graphId: string, worktreeId: string, seq: number): string {
  return `rcpt-realm-${sanitiseSegment(graphId)}-${sanitiseSegment(worktreeId)}-${String(seq)}`;
}

/**
 * Mirror one Realm graph event (as appended by `appendEvent`) per the
 * adapter spec. Returns one result per kernel event driven, a single no-op
 * result for documented kernel-granularity no-ops, or a single refusal
 * result. Never throws; a no-op when the adapter is disabled.
 */
export function mirrorGraphTransition(event: GraphEvent): MirrorResult[] {
  const nodeId = deriveNodeId(event.graphId, event.worktreeId);
  if (!continuumReady()) {
    return [{ nodeId, event: "MIRROR", refused: true, why: "realm continuum adapter disabled or not initialised" }];
  }
  try {
    const plan = planKernelEvents({
      from: event.from,
      to: event.to,
      ...(event.cause === undefined ? {} : { cause: event.cause }),
    });
    if (plan.kind === "refused") {
      return [{ nodeId, event: plan.event, refused: true, why: plan.why }];
    }
    if (plan.kind === "noop") {
      return [{ nodeId, event: "NOOP", refused: false, noop: true, why: plan.why }];
    }
    const results: MirrorResult[] = [];
    for (const kernelEvent of plan.events) {
      if (kernelEvent.type === "LAND") {
        // Guard §4.1: seed the receipt citing the completed graph event
        // BEFORE the LAND, then land behind it.
        const receiptId = completionReceiptId(event.graphId, event.worktreeId, event.seq);
        const detail = `realm graph completion graphId ${event.graphId} worktreeId ${event.worktreeId} seq ${String(event.seq)} cause ${event.cause ?? ""}`;
        seedReceipt(receiptId, "realm-graph-events", "completed", detail, event.graphId);
        results.push(mirrorEvent(nodeId, { ...kernelEvent, evidenceRef: `ledger://receipts/${receiptId}` }));
      } else {
        results.push(mirrorEvent(nodeId, kernelEvent));
      }
    }
    return results;
  } catch (error) {
    // Mirror failures never throw into the graph-event log.
    console.warn(
      `[graph-continuum-adapter] mirrorGraphTransition failed for ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [{ nodeId, event: "MIRROR", refused: true, why: "mirror failed; see console warning" }];
  }
}

/**
 * Drive one raw kernel event on a node (scenario/proof use: fabricated-ref
 * LAND attempts, gate shapes Realm's vocabulary cannot mint, post-land
 * attempts). `nodeId` is the full `<graph>/<node>` id. Returns the driver
 * result/refusal.
 */
export function driveEvent(nodeId: string, title: string, owner: string, event: ContinuumEvent): MirrorResult {
  return mirrorEvent(nodeId, event, title, owner);
}

/** Current snapshot summary for one node, or `{ exists: false }`. */
export function nodeState(nodeId: string): Record<string, unknown> {
  if (!continuumReady()) return { exists: false, node_id: nodeId, why: "adapter disabled or not initialised" };
  const cfg = config as AdapterConfig;
  const result = guarded("nodeState", { nodeId }, (): Record<string, unknown> => {
    const rows = sqlRows(
      cfg,
      `SELECT state, gate_question, hold_reason, hold_origin, kernel_version, saved_at FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`,
    );
    if (!rows.length) return { exists: false, node_id: nodeId };
    const [state, gate_question, hold_reason, hold_origin, kernel_version, saved_at] = rows[0] as string[];
    const count = Number(sqlRows(cfg, `SELECT count() FROM continuum_transitions WHERE node_id = '${esc(nodeId)}'`)[0]?.[0] ?? 0);
    return { exists: true, node_id: nodeId, state, gate_question, hold_reason, hold_origin, kernel_version, saved_at, transitions: count };
  });
  return result ?? { exists: false, node_id: nodeId, why: "nodeState failed; queued to outbox" };
}

/** Held + gated nodes under a node-id prefix (the board view). */
export function board(prefix: string): Array<Record<string, string>> {
  if (!continuumReady()) return [];
  const cfg = config as AdapterConfig;
  const result = guarded("board", { prefix }, (): Array<Record<string, string>> => {
    const rows = sqlRows(
      cfg,
      `SELECT node_id, state, gate_question, hold_reason, hold_origin FROM continuum_snapshots WHERE node_id LIKE '${esc(prefix)}%' AND state IN ('held', 'gated') ORDER BY node_id`,
    );
    return rows.map(([node_id, state, gate_question, hold_reason, hold_origin]) => ({
      node_id: node_id as string,
      state: state as string,
      gate_question: gate_question as string,
      hold_reason: hold_reason as string,
      hold_origin: hold_origin as string,
    }));
  });
  return result ?? [];
}

/**
 * Retry every queued outbox entry (mirrorEvent ops are replayed through
 * the driver; seedReceipt ops re-seed). Entries that fail again stay in
 * the outbox. Returns how many flushed and how many remain.
 */
export function flushOutbox(): { flushed: number; remaining: number } {
  if (!config) return { flushed: 0, remaining: 0 };
  const cfg = config;
  let lines: string[];
  try {
    lines = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((line) => line.trim());
  } catch {
    return { flushed: 0, remaining: 0 };
  }
  const remaining: string[] = [];
  let flushed = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        op: string;
        args: { nodeId?: string; event?: ContinuumEvent; id?: string; tool?: string; outcome?: string; detail?: string };
      };
      if (entry.op === "mirrorEvent" && entry.args.nodeId && entry.args.event) {
        const res = mirrorEvent(entry.args.nodeId, entry.args.event);
        if (res.refused && res.why?.includes("outbox")) throw new Error(res.why);
        flushed++;
      } else if (entry.op === "seedReceipt" && entry.args.id) {
        seedReceipt(entry.args.id, entry.args.tool ?? "", entry.args.outcome ?? "", entry.args.detail ?? "");
        flushed++;
      } else {
        remaining.push(line);
      }
    } catch {
      remaining.push(line);
    }
  }
  writeFileSync(cfg.outboxPath, remaining.length ? `${remaining.join("\n")}\n` : "");
  return { flushed, remaining: remaining.length };
}
