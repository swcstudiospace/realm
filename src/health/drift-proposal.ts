// The drift sentinel's coverage of the warm pool and its reprovision proposals (Realm 20 E11, FF-H-10).
//
// Pool. A warm slot (src/session/warm-pool.ts) is a durable readiness record for the configured digest-pinned image; it holds no
// container. Its "template" drifts when the slot was probed for another image than the daemon is configured with, when it is older
// than its readiness window, or when its file cannot be read. The pool evicts such slots itself at a claim or a tick; the sentinel
// is the independent observer that reports a pool that has stopped doing so.
//
// Proposal. Drift is never repaired here (the sentinel is read-only and heal has no repair for it). What the sentinel emits instead
// is a proposal: a closed, digested statement of what the owner should do (recreate the session's sandbox from the pinned image and
// the current policy; let the pool evict and refill), carried by an audit line, an event and a log line. A dimension the sentinel could
// not observe (an engine blip) is drift but is not a ground to recreate a sandbox, so it never makes a proposal.

import type { WarmSlot } from "../session/warm-pool.js";
import { domainDigest } from "./digest.js";
import { DRIFT_UNAVAILABLE, type DriftDimensionId, type DriftReport } from "./drift.js";

// What the owner is proposed to do about a drifted session.
const SESSION_ACTION = "realm down, then realm up: the sandbox is created again from the pinned image and the current policy";
// What is proposed about a drifted warm pool.
const POOL_ACTION = "evict the listed slots and let the pool refill them from the configured image";

// A reprovision proposal. It changes nothing by itself.
export interface ReprovisionProposal {
  readonly target: "session" | "pool";
  // The session id, or the slot ids for the pool.
  readonly subjects: readonly string[];
  // The drifted dimensions of a session, or the slot finding reasons of the pool.
  readonly grounds: readonly string[];
  readonly action: string;
  readonly digest: string;
}

function proposalOf(target: ReprovisionProposal["target"], subjects: readonly string[], grounds: readonly string[], action: string): ReprovisionProposal {
  const body = { target, subjects, grounds, action };
  return { ...body, digest: domainDigest("realm.drift.proposal.v1", body) };
}

// The proposal for the dimensions of a report that started drifting, or undefined when none of them was observed (a dimension whose
// actual value is unavailable proves nothing to act on).
export function sessionProposalOf(report: DriftReport, started: readonly DriftDimensionId[]): ReprovisionProposal | undefined {
  const grounds = report.dimensions.filter((entry) => started.includes(entry.id) && entry.actual !== DRIFT_UNAVAILABLE).map((entry) => entry.id);
  return grounds.length === 0 ? undefined : proposalOf("session", [report.sessionId], grounds, SESSION_ACTION);
}

// Why a warm slot is drifted.
export type PoolFindingReason = "image-changed" | "expired" | "malformed";

export interface PoolFinding {
  readonly slotId: string;
  readonly reason: PoolFindingReason;
}

// What a scan of the warm pool read: the valid slots and the ids of the corrupt ones.
export interface PoolScan {
  readonly valid: readonly WarmSlot[];
  readonly malformedIds: readonly string[];
}

// The drifted slots of a scan, in slot id order: a slot probed for another image than the configured one, a slot past maxAgeMs, and a
// slot file that cannot be read.
export function evaluatePoolDrift(scan: PoolScan, image: string, nowMs: number, maxAgeMs: number): readonly PoolFinding[] {
  const findings: PoolFinding[] = scan.malformedIds.map((slotId): PoolFinding => ({ slotId, reason: "malformed" }));
  for (const slot of scan.valid) {
    if (slot.image !== image) {
      findings.push({ slotId: slot.slotId, reason: "image-changed" });
    } else if (nowMs - slot.readyAtMs > maxAgeMs) {
      findings.push({ slotId: slot.slotId, reason: "expired" });
    }
  }
  return findings.sort((left, right) => left.slotId.localeCompare(right.slotId));
}

// The stable key of one finding, so a finding that persists is not reported again.
export function poolFindingKey(finding: PoolFinding): string {
  return `${finding.slotId}:${finding.reason}`;
}

// The proposal for newly drifted slots, or undefined when there are none.
export function poolProposalOf(findings: readonly PoolFinding[]): ReprovisionProposal | undefined {
  if (findings.length === 0) {
    return undefined;
  }
  return proposalOf(
    "pool",
    findings.map((finding) => finding.slotId),
    [...new Set(findings.map((finding) => finding.reason))].sort(),
    POOL_ACTION,
  );
}
