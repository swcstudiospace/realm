// The client side of the `lease` control method (Realm 20, E5): the request a session driver sends and the strict check of what
// the daemon answers. A reply that is not exactly one of the shapes below is SCHEMA_INVALID, so a host never acts on a fencing
// token or a cadence the daemon did not issue. The daemon's own check of the request is src/daemon/lease-service.ts.

import { makeRealmError } from "../core/errors.js";
import { isFencingToken, type LeaseClientReply, type LeaseClientRequest, type LeaseGrant } from "../core/lease-contract.js";
import { isFencingToken, type LeaseGrant } from "../core/lease-contract.js";

// One lease request of a driver for its own session: read the policy cadence, take the lease, heartbeat it, release it.
export type LeaseClientRequest =
  | { readonly op: "status" }
  | { readonly op: "acquire"; readonly holder: string }
  | { readonly op: "renew" | "release"; readonly holder: string; readonly token: number };

// What the daemon answers, by op. status carries the cadence of the leases policy and whether it asks hosts to take the lease
// (`leases.hostAcquire`); acquire and renew carry the grant; release acknowledges.
export type LeaseClientReply =
  | { readonly op: "status"; readonly hostAcquire: boolean; readonly ttlMs: number; readonly heartbeatMs: number }
  | { readonly op: "acquire" | "renew"; readonly grant: LeaseGrant }
  | { readonly op: "release"; readonly released: true };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fieldOf = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function grantOf(value: unknown, holder: string): LeaseGrant {
  if (
    !isRecord(value) ||
    value["holder"] !== holder ||
    !isFencingToken(value["token"]) ||
    !isCount(value["ttlMs"]) ||
    !isCount(value["heartbeatMs"]) ||
    typeof value["sessionId"] !== "string" ||
    typeof value["acquiredAt"] !== "string" ||
    typeof value["lastHeartbeatAt"] !== "string" ||
    typeof value["expiresAt"] !== "string"
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    sessionId: value["sessionId"],
    holder,
    token: value["token"],
    ttlMs: value["ttlMs"],
    heartbeatMs: value["heartbeatMs"],
    acquiredAt: value["acquiredAt"],
    lastHeartbeatAt: value["lastHeartbeatAt"],
    expiresAt: value["expiresAt"],
  };
}

// Checks the daemon's answer to one lease request. Throws SCHEMA_INVALID for any shape that is not the op's own.
export function leaseReplyOf(request: LeaseClientRequest, value: unknown): LeaseClientReply {
  if (!isRecord(value) || value["op"] !== request.op) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  switch (request.op) {
    case "status": {
      const lease = value["lease"];
      const ttlMs = fieldOf(lease, "ttlMs");
      const heartbeatMs = fieldOf(lease, "heartbeatMs");
      const hostAcquire = fieldOf(lease, "hostAcquire");
      if (!isCount(ttlMs) || !isCount(heartbeatMs) || (hostAcquire !== undefined && hostAcquire !== true)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return { op: "status", hostAcquire: hostAcquire === true, ttlMs, heartbeatMs };
    }
    case "acquire":
    case "renew":
      return { op: request.op, grant: grantOf(value["grant"], request.holder) };
    case "release":
      if (value["released"] !== true) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return { op: "release", released: true };
  }
}
