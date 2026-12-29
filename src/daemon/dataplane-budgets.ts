// The daemon's half of mid-run budget extension (CF-REALM-10): it declares the host's spare capacity, asks for an
// extension when a session's gate refused on a limit, and raises the limit an operator granted. The grant is read back
// from substrate each tick, so it is applied again (to no further effect) after a daemon restart.

import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { cpus, hostname, loadavg } from "node:os";
import type { BudgetGate, RaisableDimension } from "../budgets/gate.js";
import { BUDGET_RANGES } from "../core/budgets.js";
import { recordOf, type DataplaneClient } from "../knowledge/dataplane-client.js";
import { eachInTurn } from "../knowledge/each-in-turn.js";

const FEATURE = "CF-REALM-10";
const MIB = 1024 * 1024;

const RESOURCES: readonly { readonly resource: "disk" | "exec"; readonly dimension: RaisableDimension }[] = [
  { resource: "disk", dimension: "diskMb" },
  { resource: "exec", dimension: "execWallMs" },
];

// A stable identity of this host that does not name it.
const HOST_ID = `h-${createHash("sha256").update(hostname(), "utf8").digest("hex").slice(0, 16)}`;

export interface BudgetExtensions {
  declareCapacity(): Promise<void>;
  tick(sessionId: string, gate: BudgetGate): Promise<void>;
}

export interface CapacityReading {
  readonly diskMb: number;
  readonly idleCores: number;
}

async function readCapacity(stateDir: string): Promise<CapacityReading> {
  const info = await statfs(stateDir);
  return {
    diskMb: Math.floor((info.bavail * info.bsize) / MIB),
    idleCores: Math.max(0, cpus().length - Math.ceil(loadavg()[0] ?? 0)),
  };
}

export function createBudgetExtensions(
  client: DataplaneClient,
  stateDir: string,
  capacity: (stateDir: string) => Promise<CapacityReading> = readCapacity,
  options?: { readonly isStopped?: () => boolean },
): BudgetExtensions {
  const stopped = (): boolean => options?.isStopped?.() === true;
  // What each gate has already had: the grants raised, so a later tightening of the session is not undone, and the
  // refusals an extension was asked for, so one refusal asks once.
  const raised = new WeakMap<BudgetGate, Set<string>>();
  const asked = new WeakSet<object>();

  return {
    async declareCapacity() {
      if (stopped()) return;
      const { diskMb, idleCores } = await capacity(stateDir);
      // An idle core can carry one more exec deadline at its longest.
      const execMs = idleCores * (BUDGET_RANGES.execWallMs.max ?? 0);
      for (const [resource, available] of [["disk", diskMb], ["exec", execMs]] as const) {
        if (stopped()) return;
        await client.emit(`realm-host:${HOST_ID}`, "note", "host capacity", { action: "realm.host.capacity", resource, available });
      }
    },
    async tick(sessionId, gate) {
      if (stopped()) return;
      const records = await client.list(FEATURE, { keyPrefix: `${sessionId}:` });
      const applied = raised.get(gate) ?? new Set<string>();
      raised.set(gate, applied);
      // A grant the gate refuses is reported, without holding up the other grants or the other resource.
      await eachInTurn(RESOURCES, async ({ resource, dimension }) => {
        const own = records.filter((record) => record.data["resource"] === resource);
        await eachInTurn(own, async (record) => {
          const newLimit = record.data["newLimit"];
          if ((record.state !== "granted" && record.state !== "applied") || typeof newLimit !== "number") {
            return;
          }
          if (gate.budgets[dimension] === undefined) {
            return;
          }
          const enforced = applied.has(record.key) ? gate.budgets[dimension] : gate.raise(dimension, newLimit)[dimension];
          applied.add(record.key);
          if (record.state === "granted" && enforced !== undefined && enforced >= newLimit && !stopped()) {
            recordOf(await client.act(FEATURE, record.key, "apply", { enforcedLimit: newLimit }));
          }
        });
        const breach = gate.exhausted.get(dimension);
        const limit = gate.budgets[dimension];
        if (breach === undefined || limit === undefined || asked.has(breach) || own.some((record) => record.state === "open" || record.state === "granted")) {
          return;
        }
        const max = BUDGET_RANGES[dimension].max;
        const requested = Math.min(Math.ceil(limit / 2), max === undefined ? Number.MAX_SAFE_INTEGER : max - limit);
        if (requested < 1 || stopped()) {
          return;
        }
        recordOf(
          await client.create(FEATURE, {
            sessionId,
            host: HOST_ID,
            resource,
            limitEpoch: own.length,
            used: Math.ceil(breach.observed),
            currentLimit: limit,
            requested,
          }),
        );
        asked.add(breach);
      });
    },
  };
}
