// The daemon's drain of the anchor queues that have no live session. A live session's ledger publishes its own queue; a
// session that was taken down, or not brought back after a restart, has no ledger, so its pending jobs are published here.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CheckpointLedger, type AnchorJob, type AnchorPublisher } from "../audit/checkpoint-chain.js";
import { RealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import type { Logger } from "../observe/logger.js";

const ANCHOR_DRAIN_INTERVAL_MS = 30_000;
const QUEUE_SUFFIX = ".anchors.jsonl";

export interface AnchorDrainOptions {
  readonly stateDir: string;
  readonly publisher: AnchorPublisher;
  readonly clock: () => Date;
  readonly isLive: (sessionId: string) => boolean;
  readonly logger: Logger;
  readonly intervalMs?: number;
}

// What the last pass left of one queue: the file it read, and when the earliest of its pending jobs is due.
interface DrainedQueue {
  readonly size: number;
  readonly mtimeMs: number;
  readonly dueAtMs: number;
}

// When the earliest of the pending jobs is due: at once for a job never tried, never when there are none. Folded rather than spread
// into one call, because a queue can hold more jobs than a call takes arguments.
function earliestDueAt(jobs: readonly Pick<AnchorJob, "nextAttemptAt">[]): number {
  return jobs.reduce((due, { nextAttemptAt }) => Math.min(due, nextAttemptAt === undefined ? 0 : Date.parse(nextAttemptAt)), Infinity);
}

// Starts the drain and returns its stop. Passes never overlap, and the timer never keeps the process alive.
export function startAnchorDrain(options: AnchorDrainOptions): () => void {
  let running = false;
  let stopped = false;
  // A queue that has not changed and has nothing due is not read again.
  const drained = new Map<string, DrainedQueue>();
  const drain = async (): Promise<void> => {
    let names: string[];
    try {
      names = readdirSync(join(options.stateDir, "ledger"));
    } catch (error: unknown) {
      if (errnoOf(error) !== "ENOENT") {
        options.logger.warn("anchor.drain_failed", { code: "AUDIT_WRITE_FAILED" });
      }
      return;
    }
    for (const name of names) {
      const sessionId = name.slice(0, -QUEUE_SUFFIX.length);
      if (stopped || !name.endsWith(QUEUE_SUFFIX) || options.isLive(sessionId)) {
        continue;
      }
      try {
        const { size, mtimeMs } = statSync(join(options.stateDir, "ledger", name));
        const last = drained.get(name);
        if (last !== undefined && last.size === size && last.mtimeMs === mtimeMs && options.clock().getTime() < last.dueAtMs) {
          continue;
        }
        const ledger = new CheckpointLedger({ stateDir: options.stateDir, sessionId, publisher: options.publisher, now: options.clock });
        await ledger.processAnchorsNow();
        const dueAtMs = earliestDueAt(ledger.pendingJobs());
        // A queue that could not be read or written is tried again on the next pass.
        if (ledger.lastError === undefined) {
          drained.set(name, { size, mtimeMs, dueAtMs });
        }
      } catch (error: unknown) {
        // A queue file whose name is no session id is refused by the ledger; the other queues are still drained.
        options.logger.warn("anchor.drain_failed", { code: error instanceof RealmError ? error.code : "AUDIT_WRITE_FAILED" });
      }
    }
  };
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void drain().finally(() => {
      running = false;
    });
  }, options.intervalMs ?? ANCHOR_DRAIN_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
