// An in-memory DataplaneClient for the daemon's data plane tests: records per feature, a handler for each act, and the
// observations emitted.

import type { DataplaneClient, DataplaneReply, StoredRecord } from "../../src/knowledge/dataplane-client.js";

export interface Emitted {
  readonly sessionId: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
}

export interface FakeDataplane {
  readonly client: DataplaneClient;
  readonly records: Map<string, StoredRecord>;
  readonly emitted: Emitted[];
  readonly acts: { readonly key: string; readonly action: string; readonly input: Record<string, unknown> }[];
}

export interface FakeRules {
  // The record a create stores.
  readonly create: (feature: string, input: Record<string, unknown>) => StoredRecord;
  // The record after an act, or undefined when substrate refuses it.
  readonly act: (record: StoredRecord, action: string, input: Record<string, unknown>) => StoredRecord | undefined;
}

export function fakeDataplane(rules: FakeRules): FakeDataplane {
  const records = new Map<string, StoredRecord>();
  const emitted: Emitted[] = [];
  const acts: FakeDataplane["acts"] = [];
  const reply = (record: StoredRecord | undefined): DataplaneReply => (record === undefined ? { ok: false } : { ok: true, record });
  return {
    records,
    emitted,
    acts,
    client: {
      create(feature, input) {
        const made = rules.create(feature, input);
        const stored = records.get(made.key) ?? made;
        records.set(stored.key, stored);
        return Promise.resolve(reply(stored));
      },
      act(_feature, key, action, input = {}) {
        acts.push({ key, action, input });
        const current = records.get(key);
        const next = current === undefined ? undefined : rules.act(current, action, input);
        if (next !== undefined) {
          records.set(key, next);
        }
        return Promise.resolve(reply(next));
      },
      get: (_feature, key) => Promise.resolve(records.get(key)),
      list: (_feature, filter) =>
        Promise.resolve(
          [...records.values()].filter(
            (record) => (filter.state === undefined || record.state === filter.state) && record.key.startsWith(filter.keyPrefix ?? ""),
          ),
        ),
      query: () => Promise.resolve({ ok: true, result: { effects: [...records.values()].map((record) => ({ key: record.key, compensator: record.data["compensator"] })) } }),
      emit: (sessionId, _kind, summary, payload) => {
        emitted.push({ sessionId, summary, payload });
        return Promise.resolve();
      },
    },
  };
}
