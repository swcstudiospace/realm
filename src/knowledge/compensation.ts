// The compensation runner of the external effect journal (CF-REALM-09). A rollback the session owner executes reaches the
// journalled effects newer than its target, newest first, and stops at the first that nothing can undo. An undo left in
// flight by a crash, or retried by an operator, is run again with the same token.

import type { CompensatorRegistry } from "../effects/compensators.js";
import { recordOf, type DataplaneClient, type StoredRecord } from "./dataplane-client.js";
import { eachInTurn } from "./each-in-turn.js";

export interface EffectOutcome {
  readonly callSeq: number;
  readonly effect: string;
  readonly undone: boolean;
}

export interface Compensation {
  // Runs as part of an executed rollback to toSeq.
  compensate(toSeq: number): Promise<readonly EffectOutcome[]>;
  // Runs every effect left in "undoing".
  resume(): Promise<void>;
}

const FEATURE = "CF-REALM-09";
const WHY_MAX_CHARS = 500;

export function createCompensation(client: DataplaneClient, registry: CompensatorRegistry, sessionId: string): Compensation {
  // A rollback and the daemon's resume never run one effect side by side.
  const running = new Map<string, Promise<boolean>>();

  async function attempt(record: StoredRecord): Promise<boolean> {
    const { compensator, token, callSeq, effect } = record.data;
    if (typeof token !== "string" || typeof callSeq !== "number" || typeof effect !== "string") {
      return false;
    }
    const run = typeof compensator === "string" ? registry.find(compensator) : undefined;
    try {
      if (run === undefined) {
        throw new Error("no compensator is registered on this host");
      }
      await run({ sessionId, callSeq, effect, token });
    } catch (error: unknown) {
      const why = (error instanceof Error ? error.message : "the compensator failed").slice(0, WHY_MAX_CHARS);
      await client.act(FEATURE, record.key, "fail", { token, why });
      return false;
    }
    recordOf(await client.act(FEATURE, record.key, "confirm", { token }));
    return true;
  }

  function undo(record: StoredRecord): Promise<boolean> {
    let pending = running.get(record.key);
    if (pending === undefined) {
      pending = attempt(record).finally(() => running.delete(record.key));
      running.set(record.key, pending);
    }
    return pending;
  }

  return {
    async compensate(toSeq) {
      const reply = await client.query(FEATURE, "plan", { sessionId, toSeq });
      const result = reply.result as { readonly effects?: readonly { readonly key: string; readonly compensator: string | null }[] } | undefined;
      const outcomes: EffectOutcome[] = [];
      for (const planned of result?.effects ?? []) {
        if (planned.compensator === null) {
          break;
        }
        let record = await client.get(FEATURE, planned.key);
        if (record?.state === "recorded") {
          record = recordOf(await client.act(FEATURE, planned.key, "reach", { toSeq }));
        }
        if (record?.state === "pending_undo") {
          record = recordOf(await client.act(FEATURE, planned.key, "approve"));
        }
        if (record === undefined) {
          continue;
        }
        const undone = record.state === "undoing" ? await undo(record) : record.state === "undone";
        outcomes.push({ callSeq: Number(record.data["callSeq"]), effect: String(record.data["effect"]), undone });
        if (!undone) {
          break;
        }
      }
      return outcomes;
    },
    async resume() {
      await eachInTurn(await client.list(FEATURE, { state: "undoing", keyPrefix: `${sessionId}:` }), async (record) => {
        await undo(record);
      });
    },
  };
}
