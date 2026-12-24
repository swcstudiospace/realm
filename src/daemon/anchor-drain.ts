// The daemon's drain of the anchor queues that have no live session. A live session's ledger publishes its own queue; a
// session that was taken down, or not brought back after a restart, has no ledger, so its pending jobs are published here.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { CheckpointLedger, type AnchorPublisher } from "../audit/checkpoint-chain.js";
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

// Starts the drain and returns its stop. Passes never overlap, and the timer never keeps the process alive.
export function startAnchorDrain(options: AnchorDrainOptions): () => void {
  let running = false;
  let stopped = false;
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
        const ledger = new CheckpointLedger({ stateDir: options.stateDir, sessionId, publisher: options.publisher, now: options.clock });
        await ledger.processAnchorsNow();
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
