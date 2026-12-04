# Phase 79 Plan — Tenants in the records (R3, 2026-12-04)

Goal (ROADMAP): sessions record WHO they serve and WHAT WORK;
structured refusals; per-tenancy quotas. Closes ROADMAP SC 1-3
(hermetic halves; real lane/GSD sessions = live-window halves).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (tenancy record)** schema+validate+store + controller opts +
  attach validation — kind + work identity per Phase 77's pattern
  (optional tenancy on up; SAFE_ID-kind allowlist; work-identity
  shape validated; refused if malformed; audit start/stop lines).
  Fixture: each kind round-trips attach → audit → record.
- **U2 (structured refusals)** errors.ts shape + dispatcher/daemon
  emit + fixture: REALM_NOT_ACTIVE + siblings carry
  `{state, reason, retryable}` beside the message; parse fixture
  proves typed mapping.
- **U3 (tenancy quotas)** quotas/inventory/snapshot-gate scoping +
  fixture: runaway tenant capped, sibling unaffected.
- **U4 (web/read surface if needed)** status fields mirroring tenancy
  (record answers "what ran here").

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`.
Acceptance mapping per CONTEXT. Real lane/GSD sessions require
host attach paths (or labelled host fixtures where host phases
haven't landed).
