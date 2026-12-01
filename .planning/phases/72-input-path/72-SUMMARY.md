---
phase: 72
plan: ""
status: complete
---

# Phase 72 SUMMARY (Input path, hermetic)

Monotonic-seq FIFO capability-gated injection: `src/input/queue.ts` (cap drop-oldest, never unbounded, SCHEMA_INVALID on malformed), `src/input/apply.ts` (gate order POLICY_DENIED → REALM_NOT_ACTIVE → TOOL_TIMEOUT retryable, partial drain, injected runner only), `src/input/types.ts` (frozen types). 7 deterministic-clock hermetic tests incl. spin-free U4/U6 wiring through public APIs (validateMachineInput, decideMachineAllowed, dualHostStatus, requestMachine, execMachine). Lint/build green; committed `a12cef4`.

Verification: `node --test dist/test/input/input.test.js` 7/7.
Live proof deferred: merges land on non-live tree; re-run hermetic suite + live session after merge/deploy on the live stack (serialised live lock).
