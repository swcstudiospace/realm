// The daemon's `desktop-attach` control reply (Phase 71 U2, WS2 allow path), moved out of the dispatch switch of daemon.ts
// unchanged so that file stays under its module-size ceiling. The admitted attach: the capability gate checks the attach
// capability first (without it the refusal path, 0 session bytes); the transport then probes the controller seam thrice under
// its own bound and decides by the pure rules. No input path, no viewer, no transport beyond this single attach.

import { performance } from "node:perf_hooks";
import { isLiveState } from "../lifecycle/session-state.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";
import { runDesktopAttachRoute, type DesktopAttachRouteInput } from "../runtime/desktop-transport.js";
import { isRecord, type ControlId, type ControlReply } from "./channel.js";
import type { SessionEntry } from "./sessions.js";

export interface DesktopAttachReplyInput {
  readonly id: ControlId;
  readonly entry: SessionEntry;
  readonly gate: DesktopAttachRouteInput["gate"];
  readonly params: unknown;
  // The caller's valid correlation id, flowing verbatim; absent, one is minted here and joins the refusal or the receipt.
  readonly callerCorrelationId: string | undefined;
  readonly logger: Logger;
}

export async function desktopAttachReply(input: DesktopAttachReplyInput): Promise<ControlReply> {
  const { id, entry, gate, params, logger } = input;
  const { sessionId } = entry;
  const frame = isRecord(params) ? params : {};
  // The caller's valid id flows verbatim; absent or malformed mints once here, then joins the refusal or the receipt
  // (dispatcher #audited pattern: one id on every line of the call).
  const correlationId = input.callerCorrelationId ?? newCorrelationId();
  const startedAt = performance.now();
  const outcome = await runDesktopAttachRoute({
    gate,
    sessionId,
    correlationId,
    token: frame["token"],
    admitted: true,
    machinePresent: false,
    readActive: () => isLiveState(entry.handle.controller.snapshot().state),
  });
  const durationMs = Math.round(performance.now() - startedAt);
  if (!outcome.ok) {
    logger.info("desktop.attach", { correlationId, sessionId, outcome: "refused", code: outcome.refusal.code, durationMs });
    return { id, error: { code: outcome.refusal.code } };
  }
  logger.info("desktop.attach", {
    correlationId,
    sessionId,
    outcome: "done",
    policyDecision: outcome.response.policyDecision,
    capabilityTokenHash: outcome.record.capabilityTokenHash,
    timeoutMs: outcome.response.timeoutMs,
    durationMs,
  });
  return { id, result: outcome.response };
}
