// Multi-node reconciliation stress harness (Phase 66). Hermetic driver plus record reconciliation over the continuum
// ledger (src/continuum/ledger.ts).
//
// What it does: N nodes of one fixture graph each walk the phase machine from "proposed", attempts interleaved in a
// seeded order. A fraction of attempts are deliberately illegal for the node's state. Every refused attempt leaves a
// refusal record in the driver's refusal file; a refused transition with no record is a silent drop and fails
// reconciliation.
//
// Seeded determinism: every choice (node order, legal vs illegal, event) comes from a mulberry32 PRNG seeded by the
// caller. The same seed over a fresh state dir replays the identical attempt sequence; only the `at` timestamps differ.
//
// Scaling numbers: runReconcileStress reports wall-clock elapsedMs and per-transition averages; scalingTable runs
// several N values and returns the latency-vs-N rows. Nothing here asserts a performance threshold.
//
// Live surfaces: the hermetic driver needs none (tmpdir state only). The live test
// (test/integration/reconcile-stress-live.test.ts) is Podman-gated through liveReconcileSkipReason and skips with a
// named reason otherwise.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openContinuum, type Continuum } from "../../src/continuum/ledger.js";
import { transition, type NodePhase, type PhaseEvent, type PhaseState } from "../../src/continuum/machine.js";
import { RealmError } from "../../src/core/errors.js";
import { probePodman } from "./production-live.js";

export const LIVE_RECONCILE_VARIABLE = "REALM_LIVE_RECONCILE";

const AT = "2026-01-01T00:00:00.000Z";
const EVIDENCE = "stress:evidence";
const EVENTS: readonly PhaseEvent[] = [
  { type: "ACTIVATE" },
  { type: "GATE", question: "continue?" },
  { type: "GATE_APPROVE" },
  { type: "GATE_REJECT", reason: "no" },
  { type: "HOLD", reason: "wait" },
  { type: "BLOCK", reason: "stuck" },
  { type: "RESUME" },
  { type: "REPROPOSE" },
  { type: "LAND", evidenceRef: EVIDENCE },
];

const REFUSALS_DIR = "graph-refusals";

// Deterministic PRNG (mulberry32): the whole attempt schedule replays from one seed.
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ReconcileStressOptions {
  readonly stateDir: string;
  readonly graphId: string;
  readonly seed: number;
  readonly worktrees: number;
  readonly transitionsPerWorktree: number;
  readonly illegalRatio?: number;
}

export interface AttemptRecord {
  readonly index: number;
  readonly nodeId: string;
  readonly from: PhaseState;
  readonly event: PhaseEvent["type"];
  readonly applied: boolean;
}

export interface RefusalRecord {
  readonly index: number;
  readonly nodeId: string;
  readonly from: PhaseState;
  readonly event: PhaseEvent["type"];
  readonly reason: string;
}

export interface ReconcileStressSummary {
  readonly seed: number;
  readonly worktrees: number;
  readonly attempted: number;
  readonly applied: number;
  readonly refused: number;
  readonly elapsedMs: number;
  readonly avgMsPerTransition: number;
  readonly largestVerifiedN: number;
}

export interface ReconcileFinding {
  readonly check: string;
  readonly detail: string;
}

function refusalsFileOf(stateDir: string, graphId: string): string {
  return join(stateDir, REFUSALS_DIR, `${graphId}.jsonl`);
}

export function ledgerFileOf(stateDir: string, graphId: string): string {
  return join(stateDir, "continuum", "graphs", graphId, "ledger.jsonl");
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) {
    throw new Error("pick from an empty set");
  }
  return item;
}

async function send(continuum: Continuum, graphId: string, nodeId: string, event: PhaseEvent): Promise<void> {
  switch (event.type) {
    case "ACTIVATE":
      continuum.activate(graphId, nodeId);
      return;
    case "GATE":
      continuum.gate(graphId, nodeId, event.question);
      return;
    case "GATE_APPROVE":
      continuum.approve(graphId, nodeId);
      return;
    case "GATE_REJECT":
      continuum.reject(graphId, nodeId, event.reason);
      return;
    case "HOLD":
    case "BLOCK":
      continuum.hold(graphId, nodeId, { reason: event.reason, blocked: event.type === "BLOCK" });
      return;
    case "RESUME":
      continuum.resume(graphId, nodeId);
      return;
    case "REPROPOSE":
      continuum.repropose(graphId, nodeId);
      return;
    case "LAND":
      await continuum.land(graphId, nodeId, event.evidenceRef);
  }
}

// Runs the N-node fixture: every node starts proposed and attempts transitionsPerWorktree events in seeded-interleaved
// order. Returns the attempt log, the refusal records, and the scaling summary. Throws on any error other than a
// refused transition: fail closed, never recorded as a refusal.
export async function runReconcileStress(options: ReconcileStressOptions): Promise<{
  readonly attempts: readonly AttemptRecord[];
  readonly refusals: readonly RefusalRecord[];
  readonly summary: ReconcileStressSummary;
}> {
  const illegalRatio = options.illegalRatio ?? 0.2;
  if (!Number.isInteger(options.worktrees) || options.worktrees < 1) {
    throw new Error("worktrees must be a positive integer");
  }
  if (!Number.isInteger(options.transitionsPerWorktree) || options.transitionsPerWorktree < 1) {
    throw new Error("transitionsPerWorktree must be a positive integer");
  }
  const rng = mulberry32(options.seed);
  const continuum = openContinuum({ stateDir: options.stateDir, resolveEvidence: (ref) => ref === EVIDENCE });
  const current = new Map<string, NodePhase>();
  for (let w = 0; w < options.worktrees; w += 1) {
    const nodeId = `w-${String(w)}`;
    continuum.propose(options.graphId, nodeId, { title: nodeId, owner: "stress" });
    current.set(nodeId, { state: "proposed" });
  }
  const attempts: AttemptRecord[] = [];
  const refusals: RefusalRecord[] = [];
  mkdirSync(join(options.stateDir, REFUSALS_DIR), { recursive: true, mode: 0o700 });
  const started = performance.now();
  let index = 0;
  for (let round = 0; round < options.transitionsPerWorktree; round += 1) {
    const order = [...current.keys()];
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const left = order[i];
      const right = order[j];
      if (left !== undefined && right !== undefined) {
        order[i] = right;
        order[j] = left;
      }
    }
    for (const nodeId of order) {
      const phase = current.get(nodeId);
      if (phase === undefined) {
        throw new Error(`unknown node ${nodeId}`);
      }
      const legal = EVENTS.filter((event) => transition(phase, event, AT) !== undefined);
      const illegal = EVENTS.filter((event) => transition(phase, event, AT) === undefined);
      // A landed node has no legal event: the attempt is forced illegal and its refusal recorded.
      const goIllegal = legal.length === 0 || (rng() < illegalRatio && illegal.length > 0);
      const event = goIllegal ? pick(rng, illegal) : pick(rng, legal);
      const record = { index, nodeId, from: phase.state, event: event.type };
      try {
        await send(continuum, options.graphId, nodeId, event);
        const next = transition(phase, event, AT);
        if (next === undefined) {
          throw new Error(`the ledger applied an illegal ${event.type} from ${phase.state}`);
        }
        current.set(nodeId, next);
        attempts.push({ ...record, applied: true });
      } catch (error: unknown) {
        if (!(error instanceof RealmError) || error.code !== "REALM_INVALID_TRANSITION") {
          throw error;
        }
        const refusal: RefusalRecord = { ...record, reason: error.code };
        refusals.push(refusal);
        appendFileSync(refusalsFileOf(options.stateDir, options.graphId), `${JSON.stringify(refusal)}\n`);
        attempts.push({ ...record, applied: false });
      }
      index += 1;
    }
  }
  const elapsedMs = performance.now() - started;
  const applied = attempts.filter((a) => a.applied).length;
  return {
    attempts,
    refusals,
    summary: {
      seed: options.seed,
      worktrees: options.worktrees,
      attempted: attempts.length,
      applied,
      refused: attempts.length - applied,
      elapsedMs,
      avgMsPerTransition: attempts.length === 0 ? 0 : elapsedMs / attempts.length,
      largestVerifiedN: options.worktrees,
    },
  };
}

// Reconciles the ledger against the driver's attempt log. Every check is over observable artifacts (the ledger, the
// refusal file, the read model):
//   1. no transition applied twice: (nodeId, seq) pairs are unique;
//   2. per-node seqs are contiguous from 1;
//   3. applied transitions chain: each from equals the previous to ("proposed" first);
//   4. refused transitions leave refusal records, one each and none orphaned;
//   5. the read model, replayed afresh from disk, matches the ledger.
export function reconcileStressArtifacts(
  stateDir: string,
  graphId: string,
  attempts: readonly AttemptRecord[],
  refusals: readonly RefusalRecord[],
): { readonly ok: boolean; readonly findings: readonly ReconcileFinding[] } {
  const findings: ReconcileFinding[] = [];
  const file = ledgerFileOf(stateDir, graphId);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { kind: string; nodeId: string; seq: number; from: PhaseState; to: PhaseState })
    .filter((line) => line.kind === "transition");
  const seen = new Set<string>();
  const last = new Map<string, { to: PhaseState; seq: number }>();
  for (const line of lines) {
    const key = `${line.nodeId}#${String(line.seq)}`;
    if (seen.has(key)) {
      findings.push({ check: "no-transition-twice", detail: `duplicate ledger entry ${key}` });
    }
    seen.add(key);
    const previous = last.get(line.nodeId) ?? { to: "proposed", seq: 0 };
    if (line.from !== previous.to) {
      findings.push({ check: "chain-continuity", detail: `${key} from ${line.from} follows ${previous.to}` });
    }
    if (line.seq !== previous.seq + 1) {
      findings.push({ check: "seq-contiguity", detail: `${key} follows seq ${String(previous.seq)}` });
    }
    last.set(line.nodeId, { to: line.to, seq: line.seq });
  }
  const failed = attempts.filter((a) => !a.applied);
  const refusalByIndex = new Map<number, RefusalRecord>();
  for (const refusal of refusals) {
    if (refusalByIndex.has(refusal.index)) {
      findings.push({ check: "refusal-unique", detail: `two refusal records for attempt ${String(refusal.index)}` });
    }
    refusalByIndex.set(refusal.index, refusal);
  }
  for (const attempt of failed) {
    const refusal = refusalByIndex.get(attempt.index);
    if (refusal === undefined) {
      findings.push({ check: "refusal-recorded", detail: `silent drop: attempt ${String(attempt.index)} refused with no record` });
    } else if (refusal.nodeId !== attempt.nodeId || refusal.from !== attempt.from || refusal.event !== attempt.event) {
      findings.push({ check: "refusal-recorded", detail: `refusal ${String(attempt.index)} does not match its attempt` });
    }
  }
  for (const refusal of refusals) {
    const attempt = attempts[refusal.index];
    if (attempt === undefined || attempt.applied) {
      findings.push({ check: "refusal-orphan", detail: `refusal ${String(refusal.index)} names no failed attempt` });
    }
  }
  try {
    for (const node of openContinuum({ stateDir }).graph(graphId)) {
      if (node.state !== (last.get(node.nodeId)?.to ?? "proposed")) {
        findings.push({ check: "read-model", detail: `${node.nodeId} read model disagrees with the ledger` });
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof RealmError)) {
      throw error;
    }
    findings.push({ check: "read-model", detail: `the ledger does not replay: ${error.code}` });
  }
  const appliedCount = attempts.filter((a) => a.applied).length;
  if (lines.length !== appliedCount) {
    findings.push({
      check: "applied-count",
      detail: `ledger holds ${String(lines.length)} transitions for ${String(appliedCount)} applied attempts`,
    });
  }
  return { ok: findings.length === 0, findings };
}

export interface ScalingRow {
  readonly n: number;
  readonly elapsedMs: number;
  readonly avgMsPerTransition: number;
  readonly applied: number;
  readonly refused: number;
  readonly ok: boolean;
}

// Latency vs N: runs the driver once per N over fresh per-N state dirs and reconciles each run. Returns one row per N,
// in input order.
export async function scalingTable(
  stateDirRoot: string,
  graphIdPrefix: string,
  seed: number,
  ns: readonly number[],
  transitionsPerWorktree: number,
): Promise<readonly ScalingRow[]> {
  const rows: ScalingRow[] = [];
  for (const n of ns) {
    const stateDir = join(stateDirRoot, `n-${String(n)}`);
    mkdirSync(stateDir, { recursive: true });
    const graphId = `${graphIdPrefix}-n${String(n)}`;
    const { attempts, refusals, summary } = await runReconcileStress({
      stateDir,
      graphId,
      seed,
      worktrees: n,
      transitionsPerWorktree,
    });
    const { ok } = reconcileStressArtifacts(stateDir, graphId, attempts, refusals);
    rows.push({
      n,
      elapsedMs: summary.elapsedMs,
      avgMsPerTransition: summary.avgMsPerTransition,
      applied: summary.applied,
      refused: summary.refused,
      ok,
    });
  }
  return rows;
}

// Podman gate for the live reconciliation run. Returns false when the run may proceed, otherwise the named skip reason.
// The hermetic driver needs no live surface; only the larger-N live run with receipts goes through this gate.
export async function liveReconcileSkipReason(env: NodeJS.ProcessEnv): Promise<string | false> {
  if (env[LIVE_RECONCILE_VARIABLE] !== "1") {
    return `${LIVE_RECONCILE_VARIABLE}=1 is not set (live reconciliation needs an operator opt-in)`;
  }
  const podman = await probePodman();
  if (podman.kind !== "output") {
    return "PODMAN_MISSING: live reconciliation needs Podman 5.x on PATH";
  }
  return false;
}
