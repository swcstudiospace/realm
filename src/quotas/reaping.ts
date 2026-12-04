// Orphan reaping, closed loop (R7, Phase 83). Persistent volumes and
// snapshots whose sessions are gone (the machine FSM's orphaned-reaped
// verdict) are reaped under the quotas system's eviction holds, with a grace
// window: a young orphan survives, an old one reaps, and every decision is
// audit-recorded (D83-3).

// One committed checkpoint of one session, for reaping decisions.
export interface OrphanCandidate {
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly mtimeMs: number;
}

export interface OrphanReapOutcome {
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly outcome: "reaped" | "protected";
  readonly reason: string;
}

export interface OrphanReapingInput {
  // Now, so the grace window is a pure function of (input).
  readonly nowMs: number;
  // The grace window: an orphan younger than this survives.
  readonly graceMs: number;
  readonly candidates: readonly OrphanCandidate[];
  // Whether the session still exists (the orphan verdict).
  readonly sessionAlive: (sessionId: string) => boolean;
  // Removes one checkpoint. Idempotent; a failure throws and aborts the pass.
  readonly evict: (sessionId: string, checkpointId: string) => void | Promise<void>;
  // Called once per candidate with the outcome (audit hook).
  readonly audit: (outcome: OrphanReapOutcome) => void;
}

// Reaps every old orphan and protects every young or live one. Decisions are
// returned newest-first and audited as they are made.
export async function reapOrphans(input: OrphanReapingInput): Promise<{ readonly reaped: readonly OrphanReapOutcome[]; readonly protected: readonly OrphanReapOutcome[] }> {
  const reaped: OrphanReapOutcome[] = [];
  const warmed: OrphanReapOutcome[] = [];
  const sorted = [...input.candidates].sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of sorted) {
    let outcome: OrphanReapOutcome;
    if (input.sessionAlive(candidate.sessionId)) {
      outcome = { sessionId: candidate.sessionId, checkpointId: candidate.checkpointId, outcome: "protected", reason: "session alive" };
    } else if (input.nowMs - candidate.mtimeMs <= input.graceMs) {
      outcome = { sessionId: candidate.sessionId, checkpointId: candidate.checkpointId, outcome: "protected", reason: "within grace window" };
    } else {
      await input.evict(candidate.sessionId, candidate.checkpointId);
      outcome = { sessionId: candidate.sessionId, checkpointId: candidate.checkpointId, outcome: "reaped", reason: "orphan past grace window" };
    }
    input.audit(outcome);
    if (outcome.outcome === "reaped") {
      reaped.push(outcome);
    } else {
      warmed.push(outcome);
    }
  }
  return { reaped, protected: warmed };
}
