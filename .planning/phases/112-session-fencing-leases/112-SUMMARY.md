# Phase 112: Session Fencing and Single-Driver Leases — Summary

## Status

Code merged to main in PR #425 (squash `86d17b6b`, 2026-12-19), together with Phases 113 to 115's E4, E10, E7, E11, E12, E14 and E18. All CI checks on the PR were reported green by the merging session (unverified from this repository: no check-run link is cited; see each PR on GitHub) (Verify Node 22.x and 24.x, build-smoke where triggered, Build docs site, Dependency audit, Breaking change marker). No Muse Code Review 5/5 was reached and none is claimed. The merging session reported an owner waiver of the review for the Realm 20 programme; no record of that waiver is in this repository, so the merge basis is unverified here and this summary does not rely on it. Not deployed and not live-proven (see Owed / boundaries). The whole-Realm review (Phase 116) judges E5 **partial**.

## Tracking

- Realm 20 Enhancements, E5 "Fencing + single-driver leases": SPE-51389.
- Programme: P-SPE-26. Phase 5 review parent: SPE-51386.

## Why

A sandbox could have two concurrent drivers, and a driver that wedged left its session held with no recovery path. E5 makes one live driver per sandbox an enforced property: a heartbeated lease with a strictly increasing fencing token, so a stale driver's write is rejected, and a wedged session is fenced and reaped.

## What landed

- `src/core/lease-contract.ts` — the published session lease and fencing contract, with the wedge reap receipt (canonical content digest, offline verifiable).
- `src/session/lease.ts` — the lease store under `<stateDir>/leases` (0700/0600): the fencing counter and lease persisted per session, so the token survives a daemon restart; a store that cannot be read is `LEASE_STORE_FAILED` (fail closed).
- `src/daemon/lease-service.ts` — the `lease` control method (status, acquire, renew, release), the fence on mutating tool frames (the frame's optional `fence` member) and on `rollback-execute` (`LEASE_HELD`, `LEASE_STALE_TOKEN`, `SESSION_FENCED`, each with one audit line and nothing written), and the wedge detector: a session whose heartbeat is overdue beyond `leases.wedgeAfterMs` and whose runner does not answer is fenced (the counter advances) and reaped through the controller's destroy; the reap receipt goes to the audit chain (`session.reap`) and to status (`lease.lastReap`). `src/daemon/rollback-methods.ts` carries the rollback methods split out of `daemon.ts`.
- `src/cli/lease.ts` — `realm lease status|acquire|renew|release` and the offline `realm lease verify <receipt file>`.
- Policy key `leases` (`mode` enforce by default, `ttlMs`, `heartbeatMs`, `wedgeAfterMs`; the loader requires `heartbeatMs < ttlMs <= wedgeAfterMs`), doctor item `session-leases` (`src/doctor/lease-check.ts`), `docs/leases.md`.
- Tests: `test/daemon/lease-daemon.test.ts`, `test/daemon/lease-service.test.ts` (a stale write is rejected hermetically), plus the lease store and contract suites.

## Verification (receipts)

- PR #425 CI green on the merged head (as reported by the merging session, unverified here; see Status). Local gates were scoped to the touched files; the host is seccomp-confined (the daemon refuses to serve under it, `DAEMON_CONFINED`), so the daemon-entry end-to-end suites ran only in CI.
- Phase 116 review (read-only, Deliverable B section 3, tree `86d17b6b`): E5 **partial**; hermetic stale-write rejection evidenced; no live wedge or reap proof exists in the repo.

## Owed / boundaries

- Live proofs (a wedge/reap on a live sandbox) are not done. Deploy of the resident daemon is an owner operation; the code reaches the serving daemon only at the next attributable restart.
- Fix-forward debt from the review (reported filed under SPE-51386; tracker state not verifiable from this repository): SPE-52467 (High, acquire over a fenced lease un-fences the session), SPE-52464 (High, the rollback fence cannot be presented by the CLI), and Medium findings on control methods left unfenced, no stock host acquiring a lease, wall-clock lease timing and missing lease audit lines.
