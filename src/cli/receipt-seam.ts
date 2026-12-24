// The record of a binding-receipt seam (Realm 20 E1/E6): every issuance and every presentation of a receipt, accepted or refused,
// leaves an audit pair in the session's audit chain (`binding.issue` and `binding.verify`, an admission line then a result line
// under one correlation id) and, for a presentation, one event (`realm.binding.receipt.verified` or `.refused`). Both are written
// by the CLI process that issued or judged the receipt. The audit append is not best-effort: a seam whose verdict cannot be
// recorded does not hand out the verdict (the caller refuses), so an accepted presentation is always in the chain.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import { BINDING_RECEIPT_DEFAULT_HOST, type BindingReceipt } from "../core/binding-receipt.js";
import type { EventEmitter } from "../events/emitter.js";
import { createEventFabric, emitReceiptVerdict, type ReceiptVerdictReport } from "../events/fabric.js";
import { newCorrelationId } from "../observe/ids.js";
import { HOST_IDS } from "../host/types.js";

// Where the seam's records go. stateDir selects the production audit chain and events spool; audit and events replace them (test
// seams). With none of the three there is nothing to record to, and the seam records nothing.
export interface SeamRecordDeps {
  readonly stateDir?: string | undefined;
  readonly audit?: ((entry: AuditEntryInput) => void) | undefined;
  readonly events?: EventEmitter | undefined;
  readonly now: () => Date;
}

function auditOf(deps: SeamRecordDeps): ((entry: AuditEntryInput) => void) | undefined {
  if (deps.audit !== undefined) {
    return deps.audit;
  }
  const { stateDir } = deps;
  return stateDir === undefined
    ? undefined
    : (entry) => {
        appendAudit(stateDir, entry);
      };
}

// Appends the admission and result lines of one seam call. Returns the correlation id they share, or undefined when the audit
// chain refused a line (the caller then refuses the call: an unrecorded verdict is not handed out). Nothing is appended when no
// audit sink exists.
export function appendSeamPair(
  deps: SeamRecordDeps,
  line: {
    readonly sessionId: string;
    readonly tool: "binding.issue" | "binding.verify";
    readonly refused: boolean;
    readonly digest: string | null;
    readonly host?: string | undefined;
  },
): string | undefined {
  const correlationId = newCorrelationId();
  const audit = auditOf(deps);
  if (audit === undefined) {
    return correlationId;
  }
  const base = {
    sessionId: line.sessionId,
    tool: line.tool,
    host: line.host ?? BINDING_RECEIPT_DEFAULT_HOST,
    correlationId,
    ...(line.digest === null ? {} : { sha256: line.digest }),
  };
  try {
    audit({ ...base, outcome: "ok", phase: "admission" });
    audit({ ...base, outcome: line.refused ? "POLICY_DENIED" : "ok", phase: "result" });
  } catch {
    return undefined;
  }
  return correlationId;
}

// Runs one emit against the events sink of the deps (the injected emitter, else a fabric over the state directory, closed after).
// Emission never throws.
export function withSeamEvents(deps: SeamRecordDeps, emit: (events: EventEmitter) => void): void {
  const fabric = deps.events === undefined && deps.stateDir !== undefined ? createEventFabric({ stateDir: deps.stateDir, clock: deps.now }) : undefined;
  const events = deps.events ?? fabric;
  if (events !== undefined) {
    emit(events);
  }
  fabric?.close();
}

// Records one presentation of a receipt: the audit pair, then the verdict event. Returns false when the audit chain refused, in
// which case the caller refuses the presentation.
export function recordSeamVerdict(deps: SeamRecordDeps, report: Omit<ReceiptVerdictReport, "correlationId">, host?: string): boolean {
  const correlationId = appendSeamPair(deps, {
    host,
    sessionId: report.sessionId,
    tool: "binding.verify",
    refused: !report.accepted,
    digest: report.digest,
  });
  if (correlationId === undefined) {
    return false;
  }
  withSeamEvents(deps, (events) => {
    emitReceiptVerdict(events, { ...report, correlationId });
  });
  return true;
}

// The host a presented value names, when it is a bounded id; for the audit line, as presentedDigestOf.
export function presentedHostOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const host = (value as Partial<BindingReceipt>).host;
  return typeof host === "string" && (HOST_IDS as readonly string[]).includes(host) ? host : undefined;
}

// The digest a presented value carries when it has one, for the audit line: any 64-hex digest member, never the body.
export function presentedDigestOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const digest = (value as Partial<BindingReceipt>).digest;
  return typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}
