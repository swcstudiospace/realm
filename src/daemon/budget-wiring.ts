// Binds the disk-budget monitor (src/budgets/disk-monitor.ts) to the daemon's session registry, so daemon.ts carries one call.
// The monitor observes the sessions the daemon holds that are not unbound: their workspace plus checkpoint footprint, folded into
// each session's budget gate.

import { sessionFootprintBytes } from "../budgets/footprint.js";
import { startDiskMonitor, type DiskMonitor } from "../budgets/disk-monitor.js";
import type { Logger } from "../observe/logger.js";
import type { SessionRegistry } from "./sessions.js";

// The cadence of the disk observation, in milliseconds. The daemon entry enables it by passing it (daemon/main.ts); without it no
// timer runs and the gate's disk level is observed only by what calls observeDisk directly.
export interface DaemonBudgetOptions {
  readonly intervalMs: number;
}

interface DaemonBudgetInputs {
  readonly options: { readonly budgetMonitor?: DaemonBudgetOptions };
  readonly stateDir: string;
  readonly registry: SessionRegistry;
  readonly logger: Logger;
  readonly isStopping: () => boolean;
}

// The monitor of a daemon started with the budgetMonitor option, or undefined when it was started without it.
export function startDaemonBudgetMonitor(inputs: DaemonBudgetInputs): DiskMonitor | undefined {
  const cadence = inputs.options.budgetMonitor;
  if (cadence === undefined) {
    return undefined;
  }
  return startDiskMonitor({
    intervalMs: cadence.intervalMs,
    logger: inputs.logger,
    isStopping: inputs.isStopping,
    sessions: () =>
      [...inputs.registry.values()].flatMap((entry) => {
        const { budgets } = entry.handle;
        if (budgets === undefined || entry.handle.controller.snapshot().state === "unbound") {
          return [];
        }
        return [
          {
            sessionId: entry.sessionId,
            gate: budgets,
            measureBytes: async () => {
              let unreadable = 0;
              const bytes = await sessionFootprintBytes(
                { stateDir: inputs.stateDir, sessionId: entry.sessionId, workspaceRoot: entry.pinned.realPath },
                () => {
                  unreadable += 1;
                },
              );
              if (unreadable > 0) {
                inputs.logger.warn("budget.disk_unreadable", { sessionId: entry.sessionId, count: unreadable });
              }
              return bytes;
            },
          },
        ];
      }),
  });
}
