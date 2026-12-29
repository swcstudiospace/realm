// The rollback-plan and rollback-execute control methods (n2-4, SPE-45731), split out of daemon.ts so the daemon module keeps
// its size ceiling. Each takes the daemon's own pieces through RollbackMethodContext and the selection the daemon resolved,
// and answers exactly as the daemon's dispatch always did: a refusal after the target is resolved is a refusal reply under the
// request id; a session that is not admitted is REALM_NOT_ACTIVE thrown for the dispatcher's own refusal path.

import { appendAudit } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { makeRealmError } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { executeRollback, planRollback } from "../rollback/replay.js";
import type { CallLease } from "../tools/dispatch.js";
import type { ControlId, ControlReply } from "./channel.js";
import { enqueueRollbackReceiptDigest, refusalReply } from "./seams.js";
import type { ResolvedSelection } from "./sessions.js";

export interface RollbackMethodContext {
  readonly stateDir: string;
  readonly logger: Logger;
  readonly policy: Policy;
  // Resolves a session id to the pseudonym its anchored digests are published under; absent, the enqueue is skipped.
  readonly pseudonymOf: ((sessionId: string) => string | undefined) | undefined;
  // Refuses (throws) when the session's lease fence does not admit a mutating call (Realm 20 E5), given the fencing token the
  // frame presented (undefined when it carried none), and returns the admitted lease so the replay can ask it again before
  // each step; absent, nothing is checked.
  readonly fenceGuard?: (sessionId: string, fence: number | undefined, correlationId: string) => CallLease | undefined;
}

export interface RollbackFrame {
  readonly toSeq: number;
  readonly planDigest?: string;
  // The fencing token of the session's lease holder, when the frame carried one.
  readonly fence?: number;
}

export async function rollbackPlanReply(
  context: RollbackMethodContext,
  id: ControlId,
  resolved: ResolvedSelection,
  rollback: RollbackFrame | undefined,
): Promise<ControlReply> {
  if (resolved.entry === null) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  try {
    // parseControlSelection validated the frame; the dispatch carries the values, so this lifts them without re-reading params.
    const toSeq = rollback?.toSeq;
    if (toSeq === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const plan = planRollback({ stateDir: context.stateDir, sessionId: resolved.sessionId, toSeq });
    context.logger.info("rollback.plan", {
      sessionId: resolved.sessionId,
      toSeq: plan.toSeq,
      headSeq: plan.headSeq,
      steps: plan.steps.length,
    });
    // Effects outside the workspace are listed before anything runs.
    const dataplane = resolved.entry.handle.dataplane;
    return { id, result: dataplane === undefined ? plan : { ...plan, externalEffects: await dataplane.externalEffects(toSeq) } };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}

export async function rollbackExecuteReply(
  context: RollbackMethodContext,
  id: ControlId,
  resolved: ResolvedSelection,
  rollback: RollbackFrame | undefined,
): Promise<ControlReply> {
  const entry = resolved.entry;
  if (entry === null) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  const toSeq = rollback?.toSeq;
  const planDigest = rollback?.planDigest;
  if (toSeq === undefined || planDigest === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const correlationId = newCorrelationId();
  try {
    const lease = context.fenceGuard?.(resolved.sessionId, rollback?.fence, correlationId);
    const receipt = await executeRollback({
      stateDir: context.stateDir,
      sessionId: resolved.sessionId,
      toSeq,
      planDigest,
      deps: {
        pinned: resolved.pinned,
        locks: entry.handle.locks,
        credentialAllow: context.policy.credentialAllow,
        audit: (line) => {
          appendAudit(context.stateDir, line);
        },
        // Delete steps ask the gate, so the lease is asked there too; restore steps carry it into their write.
        mutationGate: () => {
          lease?.recheck();
          return entry.handle.controller.mutationGate();
        },
        dispatcherCall: (tool, callId) =>
          entry.handle.dispatcher.call(tool, { correlationId: callId, ...(lease === undefined ? {} : { lease }) }),
      },
    });
    // Feature 9 (event-driven, not cadence-polled): a returned receipt enqueues its digest on this session's ledger. Enqueue
    // failure never fails the rollback: the receipt still returns and the failure logs one warn line. Without a pseudonym
    // resolver the enqueue is skipped fail-closed (a sessionId-bearing cadence record is never minted).
    const enqueue = enqueueRollbackReceiptDigest({
      ledger: entry.handle.ledger,
      sessionId: resolved.sessionId,
      receipt,
      pseudonymOf: context.pseudonymOf,
    });
    if (enqueue.outcome === "failed") {
      context.logger.warn("rollback.anchor-enqueue-failed", { code: enqueue.code, sessionId: resolved.sessionId });
    }
    context.logger.info("rollback.result", {
      correlationId,
      sessionId: resolved.sessionId,
      toSeq,
      done: receipt.done.length,
      blockedAt: receipt.blockedAt?.seq ?? null,
    });
    // compensated is null when substrate could not be asked: the effects stay journalled and uncompensated.
    const dataplane = entry.handle.dataplane;
    return {
      id,
      result: dataplane === undefined ? receipt : { ...receipt, compensated: await dataplane.compensateEffects(toSeq).catch(() => null) },
    };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
