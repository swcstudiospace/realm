// The session-leases doctor item (Realm 20, E5, SPE-51389). It reads the policy's leases member and, when the mode is enforce,
// the lease store under the state directory (src/session/lease.ts). It never throws, reads no process environment and carries
// counts only: a detail names how many leases are held, overdue or fenced, and a fix names a command or a rule, never a session
// id, a holder, a token, a policy value or a path. This module imports nothing from checks.ts or src/cli.
//
// The item has no heal repair: a lease that is merely overdue is the wedge detector's to fence and reap, and an unreadable
// record cannot be rewritten safely (a record carries the fencing counter, so deleting one would let a token be issued twice).

import { validate, type LeasePolicy, type Policy } from "../contract/validate.js";
import { RealmError } from "../core/errors.js";
import { isLeaseLive, leasePolicyOf } from "../core/lease-contract.js";
import { loadPolicyFileDetailed } from "../core/policy.js";
import { LeaseStore, type LeaseListing, type MonotonicSource } from "../session/lease.js";

interface LeaseCheckResult {
  readonly id: "session-leases";
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly fix: string | null;
}

interface LeaseCheckOptions {
  readonly stateDir: string;
  // The explicit policy path. Absent: no policy file, so the defaults (mode enforce).
  readonly policyPath?: string;
  // Test seam: the clock in epoch milliseconds. Production passes none.
  readonly now?: () => number;
  // The monotonic source the lease ages are measured on, as the daemon measures them; absent, the wall clock.
  readonly monotonic?: MonotonicSource;
}

const ID = "session-leases";

// The loaded policy, or the validated defaults when the host configures no policy path.
function policyOf(policyPath: string | undefined): Policy {
  if (policyPath !== undefined) {
    return loadPolicyFileDetailed(policyPath).policy;
  }
  const defaults = validate("policy", {});
  if (!defaults.ok) {
    throw defaults.error;
  }
  return defaults.value;
}

export function leaseCheck(options: LeaseCheckOptions): LeaseCheckResult {
  let policy: LeasePolicy;
  try {
    policy = leasePolicyOf(policyOf(options.policyPath));
  } catch {
    // The policy-file item reports why the policy did not load; this item does not repeat it.
    return { id: ID, status: "warn", detail: "session leases were not evaluated: the policy file did not load", fix: "Fix the policy file (see the policy-file item), then rerun doctor." };
  }
  if (policy.mode === "off") {
    return { id: ID, status: "pass", detail: "session leases are off (leases.mode is off): no fencing, no lease control and no wedge detector", fix: null };
  }
  const nowMs = (options.now ?? Date.now)();
  const store = new LeaseStore(options.stateDir, () => new Date(nowMs), options.monotonic);
  let listing: LeaseListing;
  try {
    listing = store.list();
  } catch (error: unknown) {
    const code = error instanceof RealmError ? error.code : "an unexpected failure";
    return {
      id: ID,
      status: "fail",
      detail: `the lease store cannot be read (${code}): mutating calls on leased sessions are refused until it can`,
      fix: "Make the leases directory of the state directory a real directory at mode 700 owned by the daemon user, with mode 600 records. Never edit a record by hand: a record carries a seal made with the daemon key, and an edited one is refused (realm lease recover repairs it).",
    };
  }
  if (listing.unreadable.length > 0) {
    return {
      id: ID,
      status: "fail",
      detail: `${String(listing.unreadable.length)} lease record(s) cannot be read or verified: mutating calls on those sessions are refused`,
      fix: "Run realm lease recover --workspace <path> for the affected workspace: it moves the unreadable record aside and restarts the session's fencing counter above every token the record could have issued. Never edit or delete a record by hand, because a record carries the fencing counter.",
    };
  }
  const leases = listing.states.flatMap((state) => (state.lease === null ? [] : [state.lease]));
  const held = leases.filter((lease) => isLeaseLive(lease, store.nowMsFor(lease))).length;
  const fenced = leases.filter((lease) => lease.status === "fenced").length;
  const overdue = leases.filter((lease) => lease.status === "held" && store.nowMsFor(lease) - Date.parse(lease.lastHeartbeatAt) > policy.wedgeAfterMs).length;
  const summary = `${String(listing.states.length)} session(s) with a lease record: ${String(held)} held, ${String(fenced)} fenced, ${String(overdue)} overdue`;
  if (fenced > 0 || overdue > 0 || listing.truncated) {
    return {
      id: ID,
      status: "warn",
      detail: `session leases enforce: ${summary}${listing.truncated ? " (the listing was truncated)" : ""}`,
      fix: "A fenced or overdue session is the daemon's wedge detector to reap while it runs; if the daemon is stopped, start it, or run realm down for the workspace.",
    };
  }
  return { id: ID, status: "pass", detail: `session leases enforce: ${summary}`, fix: null };
}
