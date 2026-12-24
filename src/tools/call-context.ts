// Shape checks for the call context the daemon hands the dispatcher: the verified principal and the
// session's tenancy. A malformed value is rejected before any audit line.

import type { AuditTenancy, AuditTenancyWork } from "../audit/log.js";

// The graph id shape (src/audit/log.ts holds the same pattern for the persisted line): a refused context id is
// rejected here before any audit line, never written and relied on to fail at the log.
export const SAFE_GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The verified principal the daemon passes when a capability token authorised the call: exactly host and kid, plus
// the final rcap2 token's audience did when the gate verified one.
export interface CallPrincipal {
  readonly host: string;
  readonly kid: string;
  readonly did?: string;
}

const PRINCIPAL_HOST = /^[a-z][a-z0-9-]{0,31}$/;
const PRINCIPAL_KID = /^[a-z0-9]{1,16}$/;
const PRINCIPAL_DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{32,64}$/;

// Exactly the keys host and kid (and optionally did), each a string of its shape. Anything else is malformed.
export function isPrincipal(value: unknown): value is CallPrincipal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const names = Object.keys(value);
  const host: unknown = Reflect.getOwnPropertyDescriptor(value, "host")?.value;
  const kid: unknown = Reflect.getOwnPropertyDescriptor(value, "kid")?.value;
  const did: unknown = Reflect.getOwnPropertyDescriptor(value, "did")?.value;
  return (
    (names.length === 2 || (names.length === 3 && names.includes("did"))) &&
    names.includes("host") &&
    names.includes("kid") &&
    typeof host === "string" &&
    typeof kid === "string" &&
    PRINCIPAL_HOST.test(host) &&
    PRINCIPAL_KID.test(kid) &&
    (did === undefined || (typeof did === "string" && PRINCIPAL_DID.test(did)))
  );
}
// The tenancy shape (src/audit/log.ts holds the same pattern for the persisted line): exactly
// { kind, work }, where work is exactly one of a claim, a plan phase, or a machine, every id SAFE_ID.
// A malformed tenancy is rejected here before any audit line, never written and relied on to fail at the log.
const TENANCY_KINDS: readonly string[] = ["swarm-lane", "gsd-phase", "autonogrammer-machine", "human", "other"];

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_GRAPH_ID.test(value);
}

function isTenancyWork(value: unknown): value is AuditTenancyWork {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const own = Object.keys(value);
  const exact = (keys: readonly string[]): boolean =>
    own.length === keys.length && keys.every((key) => own.includes(key));
  if (exact(["claimId"]) || exact(["claimId", "correlation"])) {
    const claimId: unknown = Reflect.getOwnPropertyDescriptor(value, "claimId")?.value;
    const correlation: unknown = Reflect.getOwnPropertyDescriptor(value, "correlation")?.value;
    return isSafeId(claimId) && (correlation === undefined || isSafeId(correlation));
  }
  if (exact(["planPhase"]) || exact(["planPhase", "planStep"])) {
    const planPhase: unknown = Reflect.getOwnPropertyDescriptor(value, "planPhase")?.value;
    const planStep: unknown = Reflect.getOwnPropertyDescriptor(value, "planStep")?.value;
    return isSafeId(planPhase) && (planStep === undefined || isSafeId(planStep));
  }
  if (exact(["machineId"])) {
    return isSafeId(Reflect.getOwnPropertyDescriptor(value, "machineId")?.value);
  }
  return false;
}

// Exactly { kind, work } with a known kind and a valid work shape. Anything else is malformed.
export function isTenancy(value: unknown): value is AuditTenancy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const own = Object.keys(value);
  if (own.length !== 2 || !own.includes("kind") || !own.includes("work")) {
    return false;
  }
  const kind: unknown = Reflect.getOwnPropertyDescriptor(value, "kind")?.value;
  const work: unknown = Reflect.getOwnPropertyDescriptor(value, "work")?.value;
  return typeof kind === "string" && TENANCY_KINDS.includes(kind) && isTenancyWork(work);
}
