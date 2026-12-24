// The publish pass over one session's anchor queue. Every ledger of a queue (a session's live one, and the daemon's
// drain of queues with no live session) goes through here, one pass at a time per queue, so a job is never published twice.
// A job that keeps failing is held: it is still retried, but no sooner than ANCHOR_HELD_RETRY_MS.

import { RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { AnchorError } from "./anchor.js";
import type { AnchorJob, AnchorPublisher } from "./checkpoint-chain.js";

const ANCHOR_RETRY_BASE_MS = 5_000;
const ANCHOR_RETRY_MAX_MS = 300_000;
// Failed attempts after which a job is held.
const ANCHOR_HOLD_ATTEMPTS = 12;
const ANCHOR_HELD_RETRY_MS = 3_600_000;
const ANCHOR_PUBLISH_TIMEOUT_MS = 60_000;

// The backoff of one failed publish: it doubles from the base up to the cap.
export function anchorRetryDelayMs(attempts: number): number {
  const doublings = Math.max(0, attempts - 1);
  return Math.min(ANCHOR_RETRY_BASE_MS * 2 ** doublings, ANCHOR_RETRY_MAX_MS);
}

// The queue lines a publish pass appends.
export type AnchorOutcomeLine =
  | {
      readonly kind: "attempt";
      readonly receiptId: string;
      readonly at: string;
      readonly attempts: number;
      readonly lastError: ErrorCode;
      readonly nextAttemptAt: string;
    }
  | { readonly kind: "anchored"; readonly receiptId: string; readonly at: string; readonly signature: string };

export interface PublishPass {
  // Identifies the queue: passes with one key never overlap in this process.
  readonly key: string;
  readonly jobs: () => readonly AnchorJob[];
  readonly append: (line: AnchorOutcomeLine) => void;
  readonly publisher: AnchorPublisher;
  readonly now: () => Date;
}

const passes = new Map<string, Promise<void>>();

// Publishes the due pending jobs. Rejects when the queue cannot be read or written.
export function publishDueAnchors(pass: PublishPass): Promise<void> {
  const run = (): Promise<void> => publish(pass);
  const next = (passes.get(pass.key) ?? Promise.resolve()).then(run, run);
  passes.set(pass.key, next);
  const clear = (): void => {
    if (passes.get(pass.key) === next) {
      passes.delete(pass.key);
    }
  };
  void next.then(clear, clear);
  return next;
}

async function publish(pass: PublishPass): Promise<void> {
  const nowMs = pass.now().getTime();
  for (const job of pass.jobs()) {
    if (job.state !== "pending" || (job.nextAttemptAt !== undefined && Date.parse(job.nextAttemptAt) > nowMs)) {
      continue;
    }
    try {
      const { signature } = await withTimeout(pass.publisher(job.record), ANCHOR_PUBLISH_TIMEOUT_MS, "TOOL_TIMEOUT");
      pass.append({ kind: "anchored", receiptId: job.receiptId, at: pass.now().toISOString(), signature });
    } catch (error: unknown) {
      const attempts = job.attempts + 1;
      const delayMs = attempts >= ANCHOR_HOLD_ATTEMPTS ? ANCHOR_HELD_RETRY_MS : anchorRetryDelayMs(attempts);
      pass.append({
        kind: "attempt",
        receiptId: job.receiptId,
        at: pass.now().toISOString(),
        attempts,
        lastError: error instanceof AnchorError || error instanceof RealmError ? error.code : "AUDIT_WRITE_FAILED",
        nextAttemptAt: new Date(pass.now().getTime() + delayMs).toISOString(),
      });
    }
  }
}
