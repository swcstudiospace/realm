// The session lease fence for the mutating operations that run in the CLI process (Realm 20, E5, FF-S-10): `realm checkpoint
// restore`, the in-process boundary snapshot, and `realm reset run` and `rollback`. The daemon fences a tool call, a rollback
// replay and the daemon-side control methods (src/daemon/control-fence.ts); an operation the CLI runs itself reached the workspace
// with no token at all, so a fenced or second driver could overwrite it through them.
//
// The decision is the daemon's own: the lease record lives in the state directory (src/session/lease.ts), so this reads it with the
// same store and the same monotonic clock and applies the same rule (decideFence). A session that was never leased, or whose
// lease expired, is unaffected; a live lease admits the operation only under the holder's current fencing token. A refusal leaves
// one `lease.reject` audit line, as the daemon's does; a refusal whose line cannot be written is AUDIT_WRITE_FAILED (the
// operation does not run either way). With `leases.mode` off nothing is checked, as in the daemon.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { leasePolicyOf } from "../core/lease-contract.js";
import { loadPolicyFile } from "../core/policy.js";
import { LeaseStore } from "./lease.js";
import { productionLeaseMonotonic } from "./lease-monotonic.js";

export interface LocalFenceInput {
  readonly stateDir: string;
  readonly sessionId: string;
  // The fencing token the caller presented, if any.
  readonly fence: number | undefined;
  // The operation the fence guards, named in the refusal's audit line (for example "checkpoint-restore").
  readonly operation: string;
  // The policy file whose `leases` key says whether the fence applies.
  readonly policyPath: string;
  // Test seams. Production passes none.
  readonly readPolicy?: (path: string) => Policy;
  readonly store?: LeaseStore;
  readonly audit?: (stateDir: string, entry: AuditEntryInput) => void;
  readonly clock?: () => Date;
}

// Applies the lease fence to one operation of the session, or throws the typed refusal: LEASE_HELD (a live lease, no token),
// LEASE_STALE_TOKEN, SESSION_FENCED, LEASE_STORE_FAILED (an unreadable record), or AUDIT_WRITE_FAILED when the refusal could not
// be recorded. A policy that cannot be loaded fails the call with the loader's own refusal.
export function checkLocalLeaseFence(input: LocalFenceInput): void {
  const policy = (input.readPolicy ?? loadPolicyFile)(input.policyPath);
  if (leasePolicyOf(policy).mode !== "enforce") {
    return;
  }
  const clock = input.clock ?? ((): Date => new Date());
  const store = input.store ?? new LeaseStore(input.stateDir, clock, productionLeaseMonotonic());
  try {
    store.check(input.sessionId, input.fence);
  } catch (error: unknown) {
    const code: ErrorCode = error instanceof RealmError ? error.code : "LEASE_STORE_FAILED";
    let audited = true;
    try {
      (input.audit ?? appendAudit)(input.stateDir, {
        sessionId: input.sessionId,
        tool: "lease.reject",
        outcome: code,
        phase: "result",
        path: `tool:${input.operation}`,
      });
    } catch {
      audited = false;
    }
    throw audited ? makeRealmError(code) : makeRealmError("AUDIT_WRITE_FAILED", code);
  }
}
