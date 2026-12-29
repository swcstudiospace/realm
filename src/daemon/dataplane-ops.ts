// The daemon's data plane work beyond the per-call gates, started only when the operator opted in: a periodic pass over
// the admitted sessions (audit recovery, compensations, budget extensions, fork races, quarantined artefacts) and the
// fork, finish and export ops of the `dataplane` control method. A pass that cannot reach substrate changes nothing and is retried.

import { makeRealmError } from "../core/errors.js";
import { createDataplaneClient } from "../knowledge/dataplane-client.js";
import type { SubstrateConfig } from "../knowledge/substrate.js";
import type { Logger } from "../observe/logger.js";
import { isRecord } from "./channel.js";
import { createAuditRepairer } from "./dataplane-audit.js";
import { createBudgetExtensions } from "./dataplane-budgets.js";
import { createExports, type ExportResult } from "./dataplane-export.js";
import { createForkRaces, type ForkHost, type ForkStarted } from "./dataplane-forks.js";
import type { SessionEntry } from "./sessions.js";

export interface DaemonDataplaneDeps {
  readonly substrate: SubstrateConfig | undefined;
  readonly stateDir: string;
  readonly credentialAllow: readonly string[];
  readonly logger: Logger;
  readonly now: () => Date;
  readonly sessions: () => Iterable<SessionEntry>;
  readonly host: ForkHost;
  // The period of the pass in milliseconds. Defaults to DATAPLANE_TICK_MS; 0 runs no timer.
  readonly intervalMs?: number;
}

export type DataplaneControlResult = ForkStarted | ExportResult | { readonly race: string; readonly passed: boolean };

export interface DaemonDataplane {
  tick(): Promise<void>;
  control(entry: SessionEntry, params: unknown): Promise<DataplaneControlResult>;
  // Ends the timer and starts no further step. Resolves once the pass under way has ended, so no
  // substrate write can land after shutdown has proceeded past this stop.
  stop(): Promise<void>;
}

const DATAPLANE_TICK_MS = 15_000;
// How long stop() waits for a pass under way before abandoning it.
const STOP_WAIT_MS = 1_000;

// The members of each op's frame beside selection, op and the fence and token of a guarded control call.
const OP_KEYS: Readonly<Record<string, { readonly required: readonly string[]; readonly optional: readonly string[] }>> = {
  fork: { required: ["checkpointId", "raceKey", "workers", "judge"], optional: ["timeoutSeconds"] },
  finish: { required: ["argv"], optional: [] },
  export: { required: ["path", "destination"], optional: ["retentionSeconds"] },
};

export function isDaemonOp(op: unknown): boolean {
  return typeof op === "string" && Object.hasOwn(OP_KEYS, op);
}

function text(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 4096) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function texts(value: unknown, max: number): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value.map(text);
}

function seconds(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function parseFrame(params: unknown): { readonly op: string; readonly frame: Record<string, unknown> } {
  if (!isRecord(params)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const op = text(params["op"]);
  const keys = Object.hasOwn(OP_KEYS, op) ? OP_KEYS[op] : undefined;
  const allowed = ["selection", "op", "fence", "token", ...(keys?.required ?? []), ...(keys?.optional ?? [])];
  if (keys === undefined || !keys.required.every((key) => key in params) || !Object.keys(params).every((key) => allowed.includes(key))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { op, frame: params };
}

export function startDaemonDataplane(deps: DaemonDataplaneDeps): DaemonDataplane | undefined {
  if (deps.substrate?.dataplane !== true) {
    return undefined;
  }
  const { stateDir, logger } = deps;
  const client = createDataplaneClient(deps.substrate);
  let stopped = false;
  const audit = createAuditRepairer({ stateDir, client, logger, now: deps.now, isStopped: () => stopped });
  const budgets = createBudgetExtensions(client, stateDir);
  const forks = createForkRaces({ stateDir, client, host: deps.host, logger, isStopped: () => stopped });
  const exports = createExports({ stateDir, client, logger, isStopped: () => stopped });

  async function step(name: string, run: () => Promise<void>): Promise<void> {
    if (stopped) {
      return;
    }
    try {
      await run();
    } catch {
      logger.warn(`dataplane.${name}_failed`);
    }
  }

  async function pass(): Promise<void> {
    await step("capacity", () => budgets.declareCapacity());
    for (const entry of [...deps.sessions()]) {
      const { sessionId, handle } = entry;
      await step("audit", () => audit.detect({ sessionId, workspaceRoot: entry.pinned.realPath }));
      await step("compensation", async () => handle.dataplane?.resumeCompensations());
      await step("budget", async () => {
        if (handle.budgets !== undefined) {
          await budgets.tick(sessionId, handle.budgets);
        }
      });
    }
    await step("audit_repair", () => audit.advanceFenced());
    await step("forks", () => forks.tick());
    await step("exports", () => exports.tick());
  }

  // One pass at a time: a slow pass is not run twice over the same records.
  let running: Promise<void> | undefined;
  const tick = (): Promise<void> => {
    if (stopped) {
      return Promise.resolve();
    }
    running ??= pass().finally(() => {
      running = undefined;
    });
    return running;
  };
  const interval = deps.intervalMs ?? DATAPLANE_TICK_MS;
  const timer = interval > 0 ? setInterval(() => void tick().catch(() => { logger.warn("dataplane.pass_failed"); }), interval) : undefined;
  timer?.unref();

  return {
    tick,
    async control(entry, params) {
      const { op, frame } = parseFrame(params);
      if (op === "fork") {
        const timeoutSeconds = seconds(frame["timeoutSeconds"]);
        return forks.start(entry, {
          checkpointId: text(frame["checkpointId"]),
          raceKey: text(frame["raceKey"]),
          workers: texts(frame["workers"], 8),
          judge: text(frame["judge"]),
          ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        });
      }
      if (op === "finish") {
        return forks.finish(entry.sessionId, texts(frame["argv"], 256));
      }
      const retentionSeconds = seconds(frame["retentionSeconds"]);
      return exports.export({
        sessionId: entry.sessionId,
        boundRoot: entry.pinned,
        credentialAllow: deps.credentialAllow,
        path: text(frame["path"]),
        destination: text(frame["destination"]),
        ...(retentionSeconds === undefined ? {} : { retentionSeconds }),
      });
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      // A pass under way winds down between items once stopped; wait for it only to a bound,
      // so a pass stuck in a call that never resolves cannot hang shutdown indefinitely.
      if (running !== undefined) {
        let bound: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            running,
            new Promise<void>((resolve) => {
              bound = setTimeout(resolve, STOP_WAIT_MS);
              bound.unref?.();
            }),
          ]);
        } finally {
          if (bound !== undefined) {
            clearTimeout(bound);
          }
        }
      }
    },
  };
}
