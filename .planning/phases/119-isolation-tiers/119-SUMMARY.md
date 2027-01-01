# Phase 119: Isolation tiers — Summary

## Status

Implemented in the v19.0 multi-agent Realm fabric phase PR. Hermetic: policy schema and loader, containment helpers, session execution enforcement, status and doctor reporting, session record field, and tests. Full CI must be green on the phase PR before merge; live proof is not required by the PRD (`Deploy: none`).

## Requirements

- **FAB-01** — `isolation.tier` (`workspace` default | `standard`) and optional `isolation.standardRoots` in the policy schema (`src/core/policy.schema.json`), typed as `IsolationPolicy` in `src/contract/validate.ts`; an unknown tier fails validation with `SCHEMA_INVALID`; a missing key resolves to `workspace` through `isolationPolicyOf` (`src/core/isolation.ts`).
- **FAB-02** — `isolationEgressOf` keeps public egress deny-all for `standard` (empty `egressAllow`) and exposes only the operator-configured loopback Substrate MCP bridge endpoint when the URL passes the v15 loopback rules; `realm status` carries `isolation: { tier, roots }` (`isolationStatusOf` in `src/daemon/daemon.ts`); `realm doctor` has the `isolation` item (`src/doctor/isolation-check.ts`) naming the tier in effect.
- **FAB-03** — `admitIsolationTier` refuses a widening request to `standard` when the policy does not set that tier with `POLICY_DENIED`; `isInsideAnyRoot` / `assertInsideAnyRoot` (`src/fs/root.ts`) refuse any canonical path outside the admitted roots with `PATH_ESCAPE`; `SessionExecution` refuses a standard-tier workspace outside the configured roots before any libpod/OpenShell/policy-file call and renders standard egress deny-all.

## What landed

- `src/core/isolation.ts` — `isolationPolicyOf`, `isolationRootsOf`, `admitIsolationTier`, `isolationEgressOf`, `isolationStatusOf`.
- `src/fs/root.ts` — `isInsideAnyRoot`, `assertInsideAnyRoot`.
- `src/runtime/session-execution.ts` — isolation options, tier root admission, standard egress application.
- `src/contract/session-record.schema.json`, `src/session/store.ts`, `src/lifecycle/controller.ts` — optional `isolationTier` on the session record.
- `src/doctor/isolation-check.ts`, `src/doctor/checks.ts` — `isolation` doctor item.
- `src/daemon/seams.ts`, `src/daemon/daemon.ts`, `src/realm/compose.ts` — status fragment and standard egress base wiring.
- Tests: `test/core/isolation.test.ts`, `test/doctor/isolation-check.test.ts`.

## Verification

- `node --test dist/test/core/isolation.test.js dist/test/doctor/isolation-check.test.js` — 69 tests across the new phase suites passed in the local batch run (see the phase PR CI for the full run).
- Schema fixture with `isolation.tier: standard` validates; unknown tier is `SCHEMA_INVALID`; missing key resolves to `workspace`.
- Containment tests cover standard admitting configured roots, `PATH_ESCAPE` outside them (including symlink escape), `POLICY_DENIED` widening refusal, and deny-all egress with only the loopback bridge.

## Known limits

- File tool handlers still canonicalize against the session's single bound workspace root; the multi-root admission helper is ready (`isInsideAnyRoot`) but `src/tools/workspace.ts` has not been switched to multi-root admission for standard-tier roots outside the bound workspace.
- The loopback Substrate bridge endpoint is carried in `IsolationEgress.bridge`; OpenShell network-policy rendering of the loopback door is not yet wired (standard renders public egress deny-all).
