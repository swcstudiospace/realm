// The emitters of the lifecycle facts the events fabric carries besides the lifecycle bus (Realm 20, E19): a phase-boundary
// checkpoint, a lease fence, a wedge reap, a clean-room run and a session reset. Each takes a structural view of the fact it
// reports (so this module imports no session, daemon or CLI code), builds one payload of numbers, digests and closed words, and
// hands it to the emitter, which never throws. Nothing secret enters a payload: no fencing token, no command text and no
// workspace path; the audit line or receipt of the same flight is joined through the correlation id or the digest.

import type { EventEmitter } from "./emitter.js";

type Emitter = Pick<EventEmitter, "emit">;

// What a phase-boundary snapshot reports (src/session/checkpoint-lineage.ts BoundaryResult, as far as the event reads it).
export interface BoundaryFact {
  readonly checkpointId: string;
  readonly nodeId: string;
  readonly phase: string;
  readonly label?: string;
  readonly contentDigest: string;
  readonly receiptDigest?: string;
  readonly seq: number;
  readonly hash: string;
  readonly reused: boolean;
}

// Emits `realm.checkpoint.boundary` under the session the snapshot belongs to.
export function emitCheckpointBoundary(events: Emitter, sessionId: string, fact: BoundaryFact, correlationId?: string): void {
  events.emit({
    name: "realm.checkpoint.boundary",
    sessionId,
    ...(correlationId === undefined ? {} : { correlationId }),
    payload: {
      checkpointId: fact.checkpointId,
      nodeId: fact.nodeId,
      phase: fact.phase,
      ...(fact.label === undefined ? {} : { label: fact.label }),
      contentDigest: fact.contentDigest,
      ...(fact.receiptDigest === undefined ? {} : { receiptDigest: fact.receiptDigest }),
      lineageSeq: fact.seq,
      lineageHash: fact.hash,
      reused: fact.reused,
    },
  });
}

// Emits `realm.lease.fenced`: the wedge detector advanced a held lease's fencing counter. The tokens stay in the lease record.
export function emitLeaseFenced(events: Emitter, fact: { readonly sessionId: string; readonly holder: string; readonly overdueMs: number }): void {
  events.emit({ name: "realm.lease.fenced", sessionId: fact.sessionId, payload: { holder: fact.holder, overdueMs: fact.overdueMs } });
}

// What a wedge reap reports (the reap receipt of src/core/lease-contract.ts, as far as the event reads it).
export interface ReapFact {
  readonly sessionId: string;
  readonly holder: string;
  readonly overdueMs: number;
  readonly stateBefore: string;
  readonly digest: string;
  readonly contractVersion: string;
}

// Emits `realm.lease.reaped`: the detector reaped a wedged session. `digest` is the digest of the reap receipt the audit chain holds.
export function emitLeaseReaped(events: Emitter, fact: ReapFact): void {
  events.emit({
    name: "realm.lease.reaped",
    sessionId: fact.sessionId,
    payload: { holder: fact.holder, overdueMs: fact.overdueMs, stateBefore: fact.stateBefore, digest: fact.digest, contractVersion: fact.contractVersion },
  });
}

// What a finished clean-room call reports: the receipt's facts when one was issued, the failing catalogue code when not.
export interface CleanRoomFact {
  // The bound workspace's session id, the scope of the event: the room's own one-shot id is only in the payload.
  readonly workspaceSessionId: string;
  readonly correlationId: string;
  readonly roomId?: string;
  readonly outcome: "exited" | "timeout" | "failed";
  readonly exitCode?: number | null;
  readonly durationMs?: number;
  readonly receiptDigest?: string;
  readonly code?: string;
}

// Emits `realm.cleanroom.completed` under the workspace's session, joined to the `verify.clean` audit pair by the correlation id.
export function emitCleanRoomCompleted(events: Emitter, fact: CleanRoomFact): void {
  events.emit({
    name: "realm.cleanroom.completed",
    sessionId: fact.workspaceSessionId,
    correlationId: fact.correlationId,
    payload: {
      outcome: fact.outcome,
      ...(fact.roomId === undefined ? {} : { roomId: fact.roomId }),
      ...(fact.exitCode === undefined ? {} : { exitCode: fact.exitCode }),
      ...(fact.durationMs === undefined ? {} : { durationMs: fact.durationMs }),
      ...(fact.receiptDigest === undefined ? {} : { receiptDigest: fact.receiptDigest }),
      ...(fact.code === undefined ? {} : { code: fact.code }),
    },
  });
}

// What a finished reset (or a finished rollback of one) reports. A reset whose rollback could not finish is `rollback-failed`,
// with the code the undo failed on.
export interface ResetFact {
  readonly sessionId: string;
  readonly resetId: string;
  readonly outcome: "committed" | "rolled-back" | "rollback-failed";
  readonly receiptDigest?: string;
  readonly failure?: { readonly step: string; readonly code: string };
  readonly rollbackCode?: string;
}

// Emits `realm.reset.completed`, joined to the `reset.begin` and `reset.end` audit lines by the reset id.
export function emitResetCompleted(events: Emitter, fact: ResetFact): void {
  events.emit({
    name: "realm.reset.completed",
    sessionId: fact.sessionId,
    correlationId: fact.resetId,
    payload: {
      resetId: fact.resetId,
      outcome: fact.outcome,
      ...(fact.receiptDigest === undefined ? {} : { receiptDigest: fact.receiptDigest }),
      ...(fact.failure === undefined ? {} : { failureStep: fact.failure.step, failureCode: fact.failure.code }),
      ...(fact.rollbackCode === undefined ? {} : { rollbackCode: fact.rollbackCode }),
    },
  });
}
