// Machine teardown bounds (dual-host plan Step 4, n2 Unit U2, SPE-42340).
//
// This module invents no numbers: every bound it names is re-exported from the
// single owner of that value, and the per-instance machine bounds that are
// still open (n5 OPEN-5: per-operation machine timeouts and orphan-cleanup
// owner/trigger/bound) stay injected arguments of MachineLifecycle
// (src/machine/lifecycle.ts) until the named pick lands — OPEN-5 does not
// block this unit per n7, and nothing here is defaulted.
//
// Teardown stage values, cited from the owners:
//   - TEARDOWN_TIMEOUT_MS (src/lifecycle/bounds.ts:14) is the single teardown
//     bound: SESSION_END_WORST_CASE_MS + a 3_000 ms margin. It is the only
//     teardown window this unit enforces (stopping -> stopped); expiry leaves
//     the instance in stopping, so a retry resumes (src/lifecycle/bounds.ts:8-14).
//   - The per-stage values (src/runtime/teardown-stages.ts) are the stages
//     that run in turn inside one session end and sum to
//     SESSION_END_WORST_CASE_MS, hence to TEARDOWN_TIMEOUT_MS.
export { TEARDOWN_TIMEOUT_MS } from "../lifecycle/bounds.js";
export {
  AGENTOS_STOP_DEADLINE_MS,
  CONTAINER_CONFIRM_POLL_MS,
  CONTAINER_END_CONFIRM_MS,
  CONTAINER_STOP_GRACE_MS,
  SANDBOX_DELETE_DEADLINE_MS,
  SESSION_END_WORST_CASE_MS,
} from "../runtime/teardown-stages.js";
