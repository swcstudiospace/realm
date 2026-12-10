# Phase 90 Plan — Capacity 8 sandboxes

**Requirements:** V14-CAP
**Wave:** single lane.

## Tasks

1. `src/daemon/admission.ts`: refusal reason names counts, e.g. reuse catalogue reason + appended ` (N of M sandboxes active)`? — check `makeRealmError` reason override pattern in codebase first; keep code `POLICY_DENIED`, retryable false. Tests: `test/daemon/admission.test.ts` refusal text/counts.
2. Wire nothing from `quotas/capacity.ts` into admission (dead-code trap documented in CONTEXT).
3. Orchestrator live proof script (throwaway, deleted after): 8 workspaces under /tmp, up×8, status×8 active, exec `true`×8 via MCP-less CLI? (CLI has no exec verb — proof via `realm mcp`? Use daemon control via CLI `up`/`status` + sandbox exec through MCP stdio probe script using node from dist MCP client? Simplest honest proof: up×8 active + containers count via podman ps label realm = 8, then down×8 = 0. Exec-in-sandbox proof already covered by live suite patterns; count proof is this phase's claim.)
4. SUMMARY with counts/timings; PR with review 5/5 + green CI.

## Acceptance

- 8 concurrent active sandboxes observed live; 9th up refused with counts in reason; all torn down, 0 orphan containers.
- Unit tests green; no cap value change (10 stands), no evidence-digest churn.
