// Gateway audit lines (FAB-17). Every issuance and refusal is one line on the reserved `gateway` session chain
// of src/audit/log.ts. A line carries only a closed event name, the catalogue outcome, the bot id (the audit
// host field) and a canonical workspace path; it never carries a bearer token, a receipt body, a digest or a
// signature. A writer failure is reported to the caller as false so issuance fails closed, never as a throw
// that would leave an unrecorded credential handed out.

import type { AuditEntryInput, AuditOutcome } from "../audit/log.js";

export type GatewayAuditWriter = (entry: AuditEntryInput) => void;

export interface GatewayAuditEvent {
  readonly tool:
    | "gateway.auth.refuse"
    | "gateway.rate.refuse"
    | "gateway.session.refuse"
    | "gateway.request.refuse"
    | "gateway.receipt.issue"
    | "gateway.receipt.refuse"
    | "gateway.call";
  readonly outcome: AuditOutcome;
  readonly botId?: string;
  readonly workspace?: string;
}

const AUDIT_SESSION_ID = "gateway";
const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function createGatewayAudit(writer: GatewayAuditWriter): (event: GatewayAuditEvent) => boolean {
  return (event) => {
    const entry: AuditEntryInput = {
      sessionId: AUDIT_SESSION_ID,
      tool: event.tool,
      outcome: event.outcome,
      ...(event.botId !== undefined && BOT_ID_PATTERN.test(event.botId) ? { host: event.botId } : {}),
      ...(event.workspace === undefined ? {} : { path: event.workspace }),
    };
    try {
      writer(entry);
      return true;
    } catch {
      return false;
    }
  };
}
