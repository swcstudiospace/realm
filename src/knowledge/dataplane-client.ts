// The daemon's calls to the substrate data plane over the bridge: the dataplane_* feature tools and the events_emit
// observations the features read. Every call throws a catalogue RealmError when substrate is down or answers nonsense.

import { makeRealmError } from "../core/errors.js";
import { callSubstrateTool, toolPayload, type SubstrateConfig } from "./substrate.js";

export interface StoredRecord {
  readonly key: string;
  readonly state: string;
  readonly data: Record<string, unknown>;
}

export interface DataplaneReply {
  readonly ok: boolean;
  // Why substrate refused: `dataplane.unavailable` is substrate failing, every other code a decision.
  readonly code?: string;
  readonly record?: StoredRecord;
  readonly records?: readonly StoredRecord[];
  readonly result?: unknown;
}

export interface ListFilter {
  readonly state?: string;
  readonly keyPrefix?: string;
}

export interface DataplaneClient {
  create(feature: string, input: Record<string, unknown>): Promise<DataplaneReply>;
  act(feature: string, key: string, action: string, input?: Record<string, unknown>): Promise<DataplaneReply>;
  get(feature: string, key: string): Promise<StoredRecord | undefined>;
  list(feature: string, filter: ListFilter): Promise<readonly StoredRecord[]>;
  query(feature: string, query: string, input: Record<string, unknown>): Promise<DataplaneReply>;
  // A daemon observation in the substrate ledger.
  emit(sessionId: string, kind: "note" | "session.end", summary: string, payload: Record<string, unknown>): Promise<void>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The record of a reply that must have succeeded.
export function recordOf(reply: DataplaneReply): StoredRecord {
  if (!reply.ok || reply.record === undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  return reply.record;
}

export function createDataplaneClient(config: SubstrateConfig): DataplaneClient {
  async function call(tool: string, args: Record<string, unknown>): Promise<DataplaneReply> {
    const result = await callSubstrateTool(config, tool, args);
    const reply = isRecord(result) ? toolPayload(result) : undefined;
    if (!isRecord(reply) || typeof reply["ok"] !== "boolean") {
      throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
    }
    return reply as unknown as DataplaneReply;
  }

  return {
    create: (feature, input) => call("dataplane_act", { feature, action: "create", input }),
    act: (feature, key, action, input = {}) => call("dataplane_act", { feature, key, action, input }),
    get: async (feature, key) => (await call("dataplane_get", { feature, key })).record,
    async list(feature, filter) {
      const reply = await call("dataplane_get", {
        feature,
        ...(filter.state === undefined ? {} : { state: filter.state }),
        ...(filter.keyPrefix === undefined ? {} : { key_prefix: filter.keyPrefix }),
        limit: 500,
      });
      if (!reply.ok) {
        throw makeRealmError("POLICY_DENIED");
      }
      return reply.records ?? [];
    },
    query: (feature, query, input) => call("dataplane_query", { feature, query, input }),
    async emit(sessionId, kind, summary, payload) {
      const result = await callSubstrateTool(config, "events_emit", { kind, summary, session_id: sessionId, payload });
      if (!isRecord(result) || result["isError"] === true) {
        throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
      }
    },
  };
}
