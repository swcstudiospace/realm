# Phase 79 Summary — Tenants in the records (R3) (2026-12-04)

Tracker: Linear SPE-43704 (graph n3.1); Notion `[v12 Phase 79]
Tenants in the records (R3)` (42cbc1a0-c7ae-81ab-b0b5-faf35ba243d9).

## Done (hermetic)

- **U1 Tenancy record**: `up` accepts optional `tenancy`
  `{kind, work}` (kinds: swarm-lane|gsd-phase|
  autonogrammer-machine|human|other; work: claim/correlation |
  planPhase/planStep | machineId; all ids SAFE_ID), validated at
  `parseControlSelection` (`SCHEMA_INVALID` before any write).
  Session record gains the optional field (byte-identical when
  absent, preserved across hydrate/start); audit lines stamp it
  on admission+result via CallScope (unbound gains no key);
  daemon `tenancies` map mirrors `graphIds`.
- **U2 Structured refusals**: dispatch + boot-driver refused
  outcomes carry `{state: "refused", code, reason, retryable,
  causeCode?}` (additive, optional fields on the refused variant;
  v1 shapes still parse). `parseRefusal` validates without reading
  the human message; fixture proves REALM_NOT_ACTIVE +
  SHELL_NOT_ALLOWED siblings parse. Semantics unchanged.
- **U3 Per-tenancy quotas**: `QuotaFitInput` tenancy dimension;
  `groupInventoryByTenant` committed-only grouping;
  `SnapshotQuotaSeams.tenantOf`/`listTenantSessions`; runaway
  tenant capped via oldest eviction, sibling with headroom
  unaffected; exhaustion throws `QuotaRefusalError` (code unchanged
  POLICY_DENIED) carrying the envelope with scope/limit/used/
  advice. Unscoped callers byte-identical.

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6462 tests / 6341 pass / **0 fail** / 121 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0 (export-usage
  0 failing); `npm run check:docs` 0; `npm run test:coverage` ok
  (src/tools lines 97.31 vs floor 96 after the new validator tests);
  `npm run check:pack` 0; `npm run check:mcp` 0.


## Fixes found mid-flight (root causes)

- U1 dropped `priorContainerId` in `createHeld` and U3 used a
  `ReadonlyMap.set` — repaired (type fix unit).
- Stamped-log lines spread a non-scalar `tenancy` object into
  `LogFields` (scalars only) — converted to `tenancyKind` strings
  on logger lines; audit lines keep the object.
- A daemon destroy lost its `onAuditHead` call in relay (test
  caught it; restored).
- Tests pinning the old refusal literal updated once the envelope
  landed (boot-driver, surfaces equivalence, omp HARN-02).

## Not done (next action)

- Real lane-shaped + GSD-shaped sessions through the HOST attach
  paths require Swarm W3 / GSD to land (consumer phases elsewhere);
  the fixtures prove the same seams and are labelled fixtures.
  Roadmap SC1's live half is carried.
