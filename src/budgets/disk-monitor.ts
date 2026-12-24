// The disk-budget monitor of the daemon (Realm 20, E15, FF-H-3). One timer observes the footprint of every active session that
// has a diskMb budget and folds it into the session's gate (observeDisk), so the soft and hard reports and the burn forecast
// fire from the daemon's own clock, not from whichever client happens to poll status. A tick never throws: a measurement that
// fails or runs long is a log line and the next tick tries again. A session whose measurement is still running is skipped,
// even after the tick has stopped waiting for it, so a slow walk of a large workspace never stacks walks on top of each other.

import { RealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { Logger } from "../observe/logger.js";
import type { BudgetGate } from "./gate.js";

// The longest one session's footprint is waited for in a tick.
const MEASURE_DEADLINE_MS = 60_000;

// One session the monitor may observe: its gate and the way to measure its footprint.
interface MonitoredDisk {
  readonly sessionId: string;
  readonly gate: BudgetGate;
  readonly measureBytes: () => Promise<number>;
}

interface DiskMonitorDeps {
  readonly intervalMs: number;
  // The sessions to observe on this tick: the active ones. A session with no diskMb budget is skipped without a measurement.
  readonly sessions: () => readonly MonitoredDisk[];
  readonly logger: Logger;
  readonly isStopping?: () => boolean;
}

export interface DiskMonitor {
  // Runs one observation round now and resolves when every session of it has settled. The timer calls it; a test calls it directly.
  tick(): Promise<void>;
  stop(): void;
}

export function startDiskMonitor(deps: DiskMonitorDeps): DiskMonitor {
  const inFlight = new Set<string>();
  const observeOne = async (session: MonitoredDisk): Promise<void> => {
    if (session.gate.budgets.diskMb === undefined || inFlight.has(session.sessionId)) {
      return;
    }
    inFlight.add(session.sessionId);
    // The mark is dropped in the measuring promise's own finally, before that promise settles for any awaiter, so a
    // tick starting right after this one returns can never see a settled walk still marked. The deadline stops the
    // wait, not the walk, so the session stays marked until the walk itself settles.
    const measuring = (async () => {
      try {
        return await session.measureBytes();
      } finally {
        inFlight.delete(session.sessionId);
      }
    })();
    try {
      session.gate.observeDisk(await withTimeout(measuring, MEASURE_DEADLINE_MS, "TOOL_TIMEOUT"));
    } catch (error: unknown) {
      deps.logger.warn("budget.disk_observe_failed", {
        sessionId: session.sessionId,
        code: error instanceof RealmError ? error.code : "SCHEMA_INVALID",
      });
    }
  };
  const tick = async (): Promise<void> => {
    if (deps.isStopping?.() === true) {
      return;
    }
    await Promise.all(deps.sessions().map(observeOne));
  };
  const timer = setInterval(() => {
    void tick();
  }, deps.intervalMs);
  timer.unref();
  return {
    tick,
    stop: () => {
      clearInterval(timer);
    },
  };
}
