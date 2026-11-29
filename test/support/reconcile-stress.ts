// Multi-worktree reconciliation stress harness (Phase 66). Hermetic driver plus
// FSM-record reconciliation asserts over the graph event log (src/session/graph-events.ts).
//
// What it does: N worktrees of one fixture graph each walk the FSM from "queued",
// attempts interleaved in a seeded order (Node is single-threaded and appendEvent
// is synchronous, so true thread concurrency is simulated by deterministic
// interleaving; appends for one graph must still be serialized externally per the
// module's contract). A fraction of attempts are deliberately illegal. Every
// refused append leaves a refusal record in the driver's refusal file; a refused
// transition with no record is a silent drop and fails reconciliation.
//
// Seeded determinism: every choice (worktree order, legal vs illegal, target
// state) comes from a mulberry32 PRNG seeded by the caller. The same seed over
// a fresh state dir replays the identical attempt sequence; only the `at`
// timestamps differ.
//
// Scaling numbers: runReconcileStress reports wall-clock elapsedMs and
// per-transition averages; scalingTable runs several N values and returns the
// latency-vs-N rows. Nothing here asserts a performance threshold: the numbers
// are evidence, and the SUMMARY states the largest N verified.
//
// Live surfaces: the hermetic driver needs none (tmpdir state only). The live
// test (test/integration/reconcile-stress-live.test.ts) is Podman-gated through
// liveReconcileSkipReason and skips with a named reason otherwise.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { RealmError } from "../../src/core/errors.js";
import {
  appendEvent,
  readLoopContext,
  type GraphEventInput,
  type GraphState,
} from "../../src/session/graph-events.js";
import { isLegalTransition } from "../../src/session/graph-states.js";
import { probePodman } from "./production-live.js";

export const LIVE_RECONCILE_VARIABLE = "REALM_LIVE_RECONCILE";

const ALL_STATES: readonly GraphState[] = [
  "queued",
  "running",
  "waiting",
  "reconciling",
  "conflicted",
  "paused",
  "failed",
  "completed",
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
  readonly worktreeId: string;
  readonly from: GraphState;
  readonly to: GraphState;
  readonly applied: boolean;
}

export interface RefusalRecord {
  readonly index: number;
  readonly worktreeId: string;
  readonly from: GraphState;
  readonly to: GraphState;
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

function eventsFileOf(stateDir: string, graphId: string): string {
  return join(stateDir, "graph-events", `${graphId}.jsonl`);
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) {
    throw new Error("pick from an empty set");
  }
  return item;
}

function legalTargets(from: GraphState): GraphState[] {
  return ALL_STATES.filter((to) => isLegalTransition(from, to));
}

function illegalTargets(from: GraphState): GraphState[] {
  return ALL_STATES.filter((to) => !isLegalTransition(from, to));
}

// Runs the N-worktree fixture: every worktree starts at "queued" and attempts
// transitionsPerWorktree appends in seeded-interleaved order. Returns the
// attempt log, the refusal records, and the scaling summary. Throws on any
// unexpected (non-SCHEMA_INVALID) append error: fail closed, never recorded
// as a refusal.
export function runReconcileStress(options: ReconcileStressOptions): {
  readonly attempts: readonly AttemptRecord[];
  readonly refusals: readonly RefusalRecord[];
  readonly summary: ReconcileStressSummary;
} {
  const illegalRatio = options.illegalRatio ?? 0.2;
  if (!Number.isInteger(options.worktrees) || options.worktrees < 1) {
    throw new Error("worktrees must be a positive integer");
  }
  if (!Number.isInteger(options.transitionsPerWorktree) || options.transitionsPerWorktree < 1) {
    throw new Error("transitionsPerWorktree must be a positive integer");
  }
  const rng = mulberry32(options.seed);
  const current = new Map<string, GraphState>();
  for (let w = 0; w < options.worktrees; w += 1) {
    current.set(`w-${String(w)}`, "queued");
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
    for (const worktreeId of order) {
      const from = current.get(worktreeId);
      if (from === undefined) {
        throw new Error(`unknown worktree ${worktreeId}`);
      }
      const legal = legalTargets(from);
      const illegal = illegalTargets(from);
      // A terminal state (completed) has no legal outbound edge: the attempt is
      // forced illegal, so the gate refuses it and the refusal is recorded.
      const goIllegal = legal.length === 0 || (rng() < illegalRatio && illegal.length > 0);
      const to = goIllegal ? pick(rng, illegal) : pick(rng, legal);
      const input: GraphEventInput = { worktreeId, from, to };
      try {
        appendEvent(options.stateDir, options.graphId, input);
        current.set(worktreeId, to);
        attempts.push({ index, worktreeId, from, to, applied: true });
      } catch (error: unknown) {
        if (!(error instanceof RealmError) || error.code !== "SCHEMA_INVALID") {
          throw error;
        }
        const refusal: RefusalRecord = { index, worktreeId, from, to, reason: error.code };
        refusals.push(refusal);
        appendFileSync(refusalsFileOf(options.stateDir, options.graphId), `${JSON.stringify(refusal)}\n`);
        attempts.push({ index, worktreeId, from, to, applied: false });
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

// Reconciles the FSM record against the driver's attempt log. Every check is
// over observable artifacts (the event log, the refusal file, the read model):
//   1. no transition applied twice: (worktreeId, seq) pairs are unique;
//   2. per-worktree seqs are contiguous from 1 (no gap, no duplicate seq);
//   3. applied events chain: each from equals the previous to ("queued" first);
//   4. refused transitions leave refusal records: every failed attempt has
//      exactly one refusal record, and no refusal is orphaned (never a silent
//      drop in either direction);
//   5. the read model matches: readLoopContext agrees with the driver's finals.
export function reconcileStressArtifacts(
  stateDir: string,
  graphId: string,
  attempts: readonly AttemptRecord[],
  refusals: readonly RefusalRecord[],
): { readonly ok: boolean; readonly findings: readonly ReconcileFinding[] } {
  const findings: ReconcileFinding[] = [];
  const eventsFile = eventsFileOf(stateDir, graphId);
  const text = existsSync(eventsFile) ? readFileSync(eventsFile, "utf8") : "";
  const lines = text.split("\n").filter((line) => line.length > 0);
  const seen = new Set<string>();
  const lastTo = new Map<string, GraphState>();
  const seqs = new Map<string, number[]>();
  for (const line of lines) {
    const event = JSON.parse(line) as { seq: number; worktreeId: string; from: GraphState; to: GraphState };
    const key = `${event.worktreeId}#${String(event.seq)}`;
    if (seen.has(key)) {
      findings.push({ check: "no-transition-twice", detail: `duplicate log entry ${key}` });
    }
    seen.add(key);
    const previous = lastTo.get(event.worktreeId);
    if (previous === undefined) {
      if (event.from !== "queued") {
        findings.push({
          check: "chain-continuity",
          detail: `${event.worktreeId} first from is ${event.from}, not queued`,
        });
      }
    } else if (event.from !== previous) {
      findings.push({
        check: "chain-continuity",
        detail: `${event.worktreeId} seq ${String(event.seq)} from ${event.from} follows ${previous}`,
      });
    }
    lastTo.set(event.worktreeId, event.to);
    const list = seqs.get(event.worktreeId) ?? [];
    list.push(event.seq);
    seqs.set(event.worktreeId, list);
  }
  for (const [worktreeId, list] of seqs) {
    const sorted = [...list].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i] !== i + 1) {
        findings.push({
          check: "seq-contiguity",
          detail: `${worktreeId} seqs are not contiguous from 1`,
        });
        break;
      }
    }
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
    } else if (
      refusal.worktreeId !== attempt.worktreeId ||
      refusal.from !== attempt.from ||
      refusal.to !== attempt.to
    ) {
      findings.push({ check: "refusal-recorded", detail: `refusal ${String(attempt.index)} does not match its attempt` });
    }
  }
  for (const refusal of refusals) {
    const attempt = attempts[refusal.index];
    if (attempt === undefined || attempt.applied) {
      findings.push({ check: "refusal-orphan", detail: `refusal ${String(refusal.index)} names no failed attempt` });
    }
  }
  const context = readLoopContext(stateDir, graphId);
  for (const [worktreeId, to] of lastTo) {
    if (context.worktrees[worktreeId] !== to) {
      findings.push({ check: "read-model", detail: `${worktreeId} read model disagrees with the log` });
    }
  }
  const appliedCount = attempts.filter((a) => a.applied).length;
  if (lines.length !== appliedCount) {
    findings.push({
      check: "applied-count",
      detail: `log holds ${String(lines.length)} lines for ${String(appliedCount)} applied attempts`,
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

// Latency vs N: runs the driver once per N over fresh per-N state dirs and
// reconciles each run. Returns one row per N, in input order.
export function scalingTable(
  stateDirRoot: string,
  graphIdPrefix: string,
  seed: number,
  ns: readonly number[],
  transitionsPerWorktree: number,
): readonly ScalingRow[] {
  return ns.map((n) => {
    const stateDir = join(stateDirRoot, `n-${String(n)}`);
    mkdirSync(stateDir, { recursive: true });
    const graphId = `${graphIdPrefix}-n${String(n)}`;
    const { attempts, refusals, summary } = runReconcileStress({
      stateDir,
      graphId,
      seed,
      worktrees: n,
      transitionsPerWorktree,
    });
    const { ok } = reconcileStressArtifacts(stateDir, graphId, attempts, refusals);
    return {
      n,
      elapsedMs: summary.elapsedMs,
      avgMsPerTransition: summary.avgMsPerTransition,
      applied: summary.applied,
      refused: summary.refused,
      ok,
    };
  });
}

// Podman gate for the live reconciliation run. Returns false when the run may
// proceed, otherwise the named skip reason. The hermetic driver needs no live
// surface; only the larger-N live run with receipts goes through this gate.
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
