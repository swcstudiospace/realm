// The one tool.result log line of the daemon's tool path (D-1704): the session scope of the call (its ids and tenancy kind,
// each present only when the session carries it), the tool, the outcome and the bounded code. A call that was refused,
// completed or failed writes it exactly once, so the four exits of the tool case share one shape instead of four copies.

import type { ErrorCode } from "../core/errors.js";
import type { Logger } from "../observe/logger.js";

// The session a call acted for.
export interface ToolLogScope {
  readonly sessionId: string;
  readonly upId: string | undefined;
  readonly graphId: string | undefined;
  readonly tenancyKind: string | undefined;
}

// What the call did. code and causeCode are catalogue codes only, so no free text can reach the line.
export interface ToolLogLine {
  readonly correlationId: string;
  readonly tool: string;
  readonly outcome: "done" | "refused" | "error";
  readonly durationMs: number;
  readonly code?: ErrorCode;
  readonly causeCode?: ErrorCode;
}

export function logToolResult(logger: Logger, scope: ToolLogScope, line: ToolLogLine): void {
  logger.info("tool.result", {
    correlationId: line.correlationId,
    sessionId: scope.sessionId,
    ...(scope.upId === undefined ? {} : { upId: scope.upId }),
    ...(scope.graphId === undefined ? {} : { graphId: scope.graphId }),
    ...(scope.tenancyKind === undefined ? {} : { tenancyKind: scope.tenancyKind }),
    tool: line.tool,
    outcome: line.outcome,
    ...(line.code === undefined ? {} : { code: line.code }),
    ...(line.causeCode === undefined ? {} : { causeCode: line.causeCode }),
    durationMs: line.durationMs,
  });
}
