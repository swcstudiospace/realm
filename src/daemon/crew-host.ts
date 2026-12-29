// The daemon's wiring of the loop-crew service (Realm 20, E13). It binds the service of src/session/crew.ts to the daemon's session
// registry, admission ledger, session locks and policy, and holds the `crew` control method: the strict parse of the request frame
// and the reply shapes. The service owns the protocol (src/session/crew.ts); this module owns only what the daemon alone knows.
//
// The ports:
//   - resolve: a workspace root becomes a member only under the policy's workspace roots and the daemon's configured root, exactly as
//     a selection does, and its session id is the one its canonical path names;
//   - isRunning: a session whose sandbox exists in any state but unbound (the checkpoint library's stopped proof);
//   - admit: the admission ledger's own reservation refusal is the capacity error. Every member that is not yet committed is
//     reserved at once and every reservation this check made is released before it returns, so the check holds no slot and a member
//     is admitted, or refused for the cap, when its own sandbox is: member sandboxes count against the one cap and nothing raises it;
//   - withSessions: the in-process session locks of both sessions of a handoff, taken in one fixed order so two handoffs never
//     deadlock, so no `up` or `down` of a member interleaves with the copy.

import { makeRealmError } from "../core/errors.js";
import { crewsPolicyOf, isCrewId, isCrewRole } from "../core/crew-contract.js";
import { isFencingToken, leasePolicyOf } from "../core/lease-contract.js";
import type { Policy } from "../contract/validate.js";
import type { EventEmitter } from "../events/emitter.js";
import { bindWorkspaceUnderPolicy } from "../fs/root.js";
import type { Logger } from "../observe/logger.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import {
  createCrewService,
  type CrewCreated,
  type CrewDissolved,
  type CrewListing,
  type CrewMemberInput,
  type CrewPorts,
  type CrewService,
  type CrewView,
  type HandoffOutcome,
} from "../session/crew.js";
import type { CrewStore } from "../session/crew-store.js";
import type { MonotonicSource } from "../session/lease.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { readWorkspaceEntry, workspaceEntryOf } from "../session/workspace-registry.js";
import type { AdmissionLedger } from "./admission.js";
import { isRecord, type ControlSelection } from "./channel.js";
import type { SessionAccessLocks } from "./method-locks.js";
import { withSessionLock, type ResolvedSelection, type SessionRegistry } from "./sessions.js";

// The longest a handoff waits for the in-process lock of one member's session: a down of that session is bounded by its teardown, so
// the wait is the daemon's own bound for a queued request.
const SESSION_LOCK_WAIT_MS = 120_000;

// One crew control request, parsed.
type CrewRequest =
  | { readonly op: "create"; readonly members: readonly CrewMemberInput[] }
  | { readonly op: "status"; readonly crewId?: string }
  | { readonly op: "handoff"; readonly crewId: string; readonly token: number }
  | { readonly op: "dissolve"; readonly crewId: string };

// What the crew control method replies.
export type CrewControlResult =
  | ({ readonly op: "create" } & CrewCreated)
  | { readonly op: "status"; readonly crew: CrewView }
  | ({ readonly op: "status" } & CrewListing)
  | ({ readonly op: "handoff" } & HandoffOutcome)
  | ({ readonly op: "dissolve" } & CrewDissolved);

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function memberOf(value: unknown): CrewMemberInput {
  if (!isRecord(value) || !hasExactKeys(value, ["role", "workspaceRoot"])) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const role = value["role"];
  const workspaceRoot = value["workspaceRoot"];
  if (!isCrewRole(role) || typeof workspaceRoot !== "string" || !workspaceRoot.startsWith("/")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { role, workspaceRoot };
}

// Parses the params of a crew control request: the channel has checked only that params is a record with an op, so this checks the
// closed key set of each op and every member's shape. Every refusal is SCHEMA_INVALID.
function parseCrewRequest(params: unknown): CrewRequest {
  if (!isRecord(params)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const op = params["op"];
  const crewId = params["crewId"];
  if (op === "create" && hasExactKeys(params, ["op", "members"]) && Array.isArray(params["members"])) {
    return { op, members: params["members"].map((member: unknown) => memberOf(member)) };
  }
  if (op === "status" && hasExactKeys(params, ["op"])) {
    return { op };
  }
  if (op === "status" && hasExactKeys(params, ["op", "crewId"]) && isCrewId(crewId)) {
    return { op, crewId };
  }
  if (op === "dissolve" && hasExactKeys(params, ["op", "crewId"]) && isCrewId(crewId)) {
    return { op, crewId };
  }
  const token = params["token"];
  if (op === "handoff" && hasExactKeys(params, ["op", "crewId", "token"]) && isCrewId(crewId) && isFencingToken(token)) {
    return { op, crewId, token };
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// Runs one parsed-and-checked crew control request against the service.
export async function runCrewRequest(service: CrewService, params: unknown): Promise<CrewControlResult> {
  const request = parseCrewRequest(params);
  switch (request.op) {
    case "create":
      return { op: "create", ...service.create(request.members) };
    case "status": {
      const status = service.status(request.crewId);
      return "crews" in status ? { op: "status", ...status } : { op: "status", crew: status };
    }
    case "handoff":
      return { op: "handoff", ...(await service.handoff(request.crewId, request.token)) };
    case "dissolve":
      return { op: "dissolve", ...service.dissolve(request.crewId) };
  }
}

// The capacity check of a crew: reserves every session that is not already committed, then releases what it reserved. The ledger's
// own refusal (POLICY_DENIED naming the counts) escapes when they would not all fit; the release runs on that path too.
function admitAll(ledger: Pick<AdmissionLedger, "isCommitted" | "reserve" | "release">, sessionIds: readonly string[]): void {
  const reserved: string[] = [];
  try {
    for (const sessionId of sessionIds) {
      const committed = ledger.isCommitted(sessionId);
      ledger.reserve(sessionId);
      if (!committed) {
        reserved.push(sessionId);
      }
    }
  } finally {
    for (const sessionId of reserved) {
      ledger.release(sessionId);
    }
  }
}

// Runs work holding every id's access lock, exclusive so that no call which uses a member's sandbox runs beside the
// copy, and then its session lock. Ids are taken in sorted order, the two locks in the order a down takes them.
function holdingAll<T>(access: SessionAccessLocks, sessionIds: readonly string[], work: () => Promise<T>): Promise<T> {
  const [head, ...rest] = sessionIds;
  if (head === undefined) {
    return work();
  }
  return access.run(head, "exclusive", SESSION_LOCK_WAIT_MS, () => withSessionLock(head, () => holdingAll(access, rest, work), SESSION_LOCK_WAIT_MS));
}

export interface DaemonCrewsDeps {
  readonly stateDir: string;
  readonly policy: Policy;
  readonly clock: () => Date;
  readonly leaseMonotonic?: MonotonicSource;
  readonly logger: Logger;
  readonly events: Pick<EventEmitter, "emit">;
  readonly quota: QuotaLimits;
  readonly registry: SessionRegistry;
  // The daemon's reader/writer locks, which its control methods hold while they use a session's sandbox.
  readonly access: SessionAccessLocks;
  readonly ledger: Pick<AdmissionLedger, "isCommitted" | "reserve" | "release">;
  readonly store: CrewStore;
  // The daemon's resolution of a selection (its pins, its ceiling and its pending hydrations).
  readonly resolveTarget: (selection: ControlSelection) => ResolvedSelection;
}

function crewPortsOver(deps: DaemonCrewsDeps): CrewPorts {
  return {
    resolve: (workspaceRoot) => {
      const bound = bindWorkspaceUnderPolicy(deps.policy.workspaceRoots, workspaceRoot);
      const sessionId = sessionIdOfWorkspace(bound.realPath);
      const resolved = deps.resolveTarget({ workspaceRoot: bound.realPath, sessionId });
      return {
        sessionId,
        workspaceRoot: resolved.pinned.realPath,
        entry: readWorkspaceEntry(deps.stateDir, sessionId) ?? workspaceEntryOf(resolved.pinned, sessionId),
      };
    },
    isRunning: (sessionId) => {
      const entry = deps.registry.get(sessionId);
      return entry !== undefined && entry.handle.controller.snapshot().state !== "unbound";
    },
    admit: (sessionIds) => {
      admitAll(deps.ledger, sessionIds);
    },
    withSessions: (sessionIds, work) => holdingAll(deps.access, [...new Set(sessionIds)].sort(), work),
  };
}

// The daemon's crew service, over the shared store its lease service also reads.
export function createDaemonCrews(deps: DaemonCrewsDeps): CrewService {
  return createCrewService({
    stateRoot: deps.stateDir,
    policy: crewsPolicyOf(deps.policy),
    leasePolicy: leasePolicyOf(deps.policy),
    clock: deps.clock,
    ...(deps.leaseMonotonic === undefined ? {} : { leaseMonotonic: deps.leaseMonotonic }),
    logger: deps.logger,
    ports: crewPortsOver(deps),
    quota: deps.quota,
    events: deps.events,
    store: deps.store,
  });
}
