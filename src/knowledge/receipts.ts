// Tool receipts (CDP-158-05, opt-in): each ToolDispatcher call that passes validation is reported to substrate as a
// `tool.receipt` event. Only the tool, outcome, duration, argument key names and digests leave the daemon, never an argument or a
// result. Delivery is in the background over a bounded queue: it never fails or delays a call, and what is lost is
// counted and reported when the session closes.

import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { canonicalJson } from "../core/canonical-json.js";
import type { ErrorCode } from "../core/errors.js";
import { callSubstrateTool, toolPayload, type SubstrateConfig } from "./substrate.js";

export interface ToolCallCapture {
  readonly call_id: string;
  readonly tool: string;
  readonly outcome: "ok" | "error" | "denied";
  readonly started_at: string;
  readonly duration_ms: number;
  readonly args_digest: string;
  readonly args_keys: readonly string[];
  readonly result_digest?: string;
  readonly summary: string;
}

export interface ReceiptSink {
  // Never throws.
  offer(sessionId: string, capture: ToolCallCapture): void;
}

export interface DeliveringReceiptSink extends ReceiptSink {
  // Delivers what is queued, for at most one exchange bound, and reports the drop count. Never rejects.
  close(): Promise<void>;
}

const QUEUE_LIMIT = 256;
const CLOSE_BOUND_MS = 5_000;
// The refusals that are a decision against the call; every other refusal is a failure of it.
const DENIALS: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "POLICY_DENIED",
  "PATH_ESCAPE",
  "CREDENTIAL_PATH_DENIED",
  "EGRESS_DENIED",
  "SHELL_NOT_ALLOWED",
  "BUDGET_EXCEEDED",
  "LOCK_CONFLICT",
]);

export function createReceiptSink(config: SubstrateConfig, report: (line: string) => void = console.error): DeliveringReceiptSink {
  const queue: { readonly sessionId: string; readonly capture: ToolCallCapture }[] = [];
  let sending: Promise<void> | undefined;
  let closed = false;
  let dropped = 0;

  async function send(sessionId: string, capture: ToolCallCapture): Promise<void> {
    const result = await callSubstrateTool(config, "events_emit", {
      kind: "tool.call",
      summary: capture.summary,
      session_id: sessionId,
      actor: "agent",
      payload: { action: "tool.receipt", ...capture },
    });
    const reply = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : undefined;
    const payload = reply === undefined ? undefined : (toolPayload(reply) as { readonly stored?: unknown } | undefined);
    if (reply === undefined || reply["isError"] === true || payload?.stored === false) {
      dropped += 1;
    }
  }

  async function drain(): Promise<void> {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      try {
        await send(next.sessionId, next.capture);
      } catch {
        dropped += 1;
      }
    }
    sending = undefined;
  }

  return {
    offer(sessionId, capture) {
      if (closed || queue.length >= QUEUE_LIMIT) {
        dropped += 1;
        return;
      }
      queue.push({ sessionId, capture });
      sending ??= drain();
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      let bound: NodeJS.Timeout | undefined;
      const expired = new Promise<void>((resolve) => {
        bound = setTimeout(resolve, config.timeoutMs ?? CLOSE_BOUND_MS);
      });
      await Promise.race([sending, expired]);
      clearTimeout(bound);
      // What is still queued, or in flight, at the bound is counted as not delivered.
      dropped += queue.length + (sending === undefined ? 0 : 1);
      queue.length = 0;
      if (dropped > 0) {
        report(`realm: ${String(dropped)} tool receipts were not delivered to substrate`);
      }
    },
  };
}

const digest = (value: unknown): string => createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");

interface CallObservation {
  // Reports the outcome the dispatcher is about to return, and returns it unchanged.
  done<T extends { readonly outcome: "done"; readonly value: unknown } | { readonly outcome: "refused"; readonly code: ErrorCode }>(result: T): T;
  // Reports a call that is about to throw.
  failed(): void;
}

const UNOBSERVED: CallObservation = { done: (result) => result, failed: () => undefined };

// Times one call from here. Without a sink nothing is measured or hashed.
export function observeCall(sink: ReceiptSink | undefined, sessionId: string, name: string, call: object, correlationId: string): CallObservation {
  if (sink === undefined) {
    return UNOBSERVED;
  }
  // Substrate keeps one receipt per (surface, session, call_id), and an MCP caller may reuse a correlation id.
  const callId = `${correlationId}.${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const offer = (outcome: ToolCallCapture["outcome"], value?: unknown): void => {
    try {
      const args = (call as Record<string, unknown>)[name];
      // `realm_` is the prefix substrate attributes to the member realm.
      const tool = `realm_${name}`;
      const keys = typeof args === "object" && args !== null ? Object.keys(args).sort() : [];
      const durationMs = Math.round(performance.now() - start);
      sink.offer(sessionId, {
        call_id: callId,
        tool,
        outcome,
        started_at: startedAt,
        duration_ms: durationMs,
        args_digest: digest(args),
        args_keys: keys,
        ...(value === undefined ? {} : { result_digest: digest(value) }),
        summary: `${tool} ${outcome} in ${String(durationMs)} ms${keys.length > 0 ? ` (args: ${keys.join(", ")})` : ""}`,
      });
    } catch {
      // A receipt is derived: it never fails the call.
    }
  };
  return {
    done(result) {
      if (result.outcome === "done") {
        offer("ok", result.value);
      } else {
        offer(DENIALS.has(result.code) ? "denied" : "error");
      }
      return result;
    },
    failed: () => {
      offer("error");
    },
  };
}
