# Phase 115: Capacity, Health, Clean Rooms, Events and Crews — Summary

## Status

Code merged to main in three PRs: #425 (E7, E11, E12, E14, squash `86d17b6b`), #419 (E15 + E19, squash `82ca3c46`) and #428 (E13, squash `b12b7bb8`). All CI checks on the merged PRs were reported green by the merging session (unverified from this repository: no check-run link is cited; see each PR on GitHub) (Verify Node 22.x and 24.x, build-smoke where triggered, Build docs site, Dependency audit, Breaking change marker). No Muse Code Review 5/5 was reached and none is claimed. The merging session reported an owner waiver of the review for the Realm 20 programme and for #428; no record of that waiver is in this repository, so the merge basis is unverified here and this summary does not rely on it. Not deployed and not live-proven. The Phase 116 review judged E7, E11, E12, E14, E15 and E19 **partial** (E12's heal half effectively not landed) and E13 was not on the reviewed tree (merged afterwards in #428; not reviewed).

## Tracking

- Realm 20 Enhancements: E7 "Warm sandbox pools" SPE-51404; E11 "Env-parity drift sentinel" SPE-52110 (duplicate SPE-51406); E12 "Sandbox health SLOs with self-healing" SPE-52107 (duplicate SPE-51408); E13 "Multi-sandbox loop crews" SPE-52108 (duplicate SPE-51410); E14 "Clean-room verification sandboxes" SPE-51412; E15 "Per-sandbox resource budgets" SPE-51414; E19 "Realm events into the fabric" SPE-51416.
- Programme: P-SPE-26. Phase 5 review parent: SPE-51386.

## Why

The ten-sandbox cap, sandbox health, verification isolation and resource use were unmanaged: a start paid full cold cost, drift and sustained failure went unseen, a build could be verified only in the room that built it, a sandbox had no resource budget, and lifecycle events had no outward contract.

## What landed

- **E7** (#425): `src/session/warm-pool.ts` and `src/daemon/warm-pool-host.ts`, a pool of cap-counted readiness slots under `<stateDir>/warm/` with an atomic exactly-once claim, capacity eviction before a capacity refusal, bounded background replenishment and startup adoption; the slots are counted in the one `AdmissionLedger` through its `evictWarm` hook, so the cap is unchanged. Policy key `warmPool`, doctor item `warm-pool`, `docs/warm-pool.md`.
- **E11** (#425): `src/health/drift.ts`, `drift-observer.ts`, `drift-store.ts` — a read-only four-dimension parity report (image digest, toolchains, policy digest, hardening) written every five minutes per active session; `realm drift [--json]`, an additive `drift` member of `status`, `sessionDrift` in `realm metrics`, doctor item `env-drift` (warns, never fails), an audit line per dimension that starts or stops drifting. `docs/env-drift.md`.
- **E12** (#425): `src/health/slo.ts` (the pure rolling-window SLO evaluator: four indicators, burn rate, `healthy|degraded|burning`), `sli-recorder.ts`, `heal-governor.ts` (sustained burn, per-window cap, cooldown) and `monitor.ts` driving the existing bounded heal loop; optional policy key `health`. `docs/health-slos.md`.
- **E14** (#425): `src/session/clean-room.ts`, `clean-room-stage.ts`, `tar-extract.ts`, `checkpoint-export.ts` and `src/daemon/clean-room-host.ts`; `realm verify-clean --workspace (--checkpoint <id> | --ref <git ref>) -- <argv...>` stages a copy of a checkpoint or `git archive` output under `<workspace root>/.realm-clean-rooms/`, opens a one-shot sandbox under a narrowed policy (no egress, no `gitCredentials`, no host secrets), runs the argv, tears down on success, failure and timeout, and returns a self-verifying receipt (`src/core/clean-room-receipt.ts`) only with teardown proof; the room counts against the session cap. `docs/clean-room.md`.
- **E15** (#419): `src/core/budgets.ts` (the pure model of policy key `budgets`: a session can only tighten; soft and hard levels; `BudgetExceededError`), `src/runtime/budget-resources.ts` (cpu, memory and pids as container limits), `src/budgets/gate.ts` (write-rate window, exec wall clock, disk observation and checkpoint refusal) and `src/budgets/report.ts` (audit line, event, log line); a hard breach is `BUDGET_EXCEEDED`.
- **E19** (#419): `src/events/` — a versioned, typed, redacted envelope, an append-only JSONL spool under `<stateDir>/events` (0700/0600, size-capped, rotated, per-session `seq` under a directory lock), a never-throwing emitter and the production fabric; six event names (`realm.lifecycle.transition`, `realm.lifecycle.transition.rejected`, `realm.binding.receipt.issued`, `realm.budget.breach`, `realm.reap.completed`, `realm.reconcile.completed`); `realm events tail [--since] [--session] [--json]`; `docs/integration/events.md`. No network egress and nothing written into a Substrate path.
- **E13** — merged in #428 (squash `b12b7bb8`, `feat(session): multi-sandbox loop crews with fenced checkpoint handoff`). Contract `src/core/crew-contract.ts` (`realm-loop-crew` v1.0: crew record, self-verifying handoff receipt); service `src/session/crew.ts` over the record store `src/session/crew-store.ts` (`<state dir>/crews/`, 0700/0600, atomic); daemon wiring `src/daemon/crew-host.ts`; CLI `realm crew create|status|handoff|dissolve|verify` (`src/cli/crew.ts`); reference `docs/crews.md`. Each member has its own sandbox; no shared mounts; members count inside the one session cap; off unless policy `crews.enabled` and `leases` enforce. A handoff snapshots the holder's stopped workspace, copies the checkpoint into the next member's workspace, and only after verification acquires the next lease with a token above the crew fence and fences the previous holder, with an audit pair, events and a receipt; a failed step is undone in reverse (`CREW_HANDOFF_ROLLED_BACK`, `CREW_ROLLBACK_FAILED`). Limitation: no crash-recovery journal in v1. Not deployed, not live-proven, not reviewed in Phase 116.

## Verification (receipts)

- CI green on #419 and #425 (as reported by the merging session, unverified here; see Status). Local gates were scoped to the touched files; the host is seccomp-confined, so the daemon-entry end-to-end suites ran only in CI.
- Phase 116 review (Deliverable B section 3, tree `86d17b6b`): E7, E11, E12, E14, E15, E19 **partial**; E13 not on the reviewed tree (merged afterwards in #428; not reviewed).

## Owed / boundaries

- The warm pool pre-creates no container (a claim skips one probe); no cold-vs-warm timing exists. No live clean-room contamination catch, no live drift or health proof, no Substrate ledger visibility of events (the spool is local). Deploy is an owner operation. Core and Substrate consumption of events is not performed.
- The drift baseline is in-repo, not the external env-parity inventory.
- Disk budget (`diskMb`) bounds the checkpoint directory only. The monitor's heal seam wires no restart, so a sustained-burn heal cannot restart anything.
- Cap changes remain an owner operation.
- E13 (merged in #428) has no crash-recovery journal in v1; not deployed or live-proven.
- Fix-forward debt, High (reported filed under SPE-51386; tracker state not verifiable from this repository): SPE-52508 (clean room not hermetic under an overlay), SPE-52517 and SPE-52518 (disk budget scope and snapshot coverage), SPE-52521 (heal cannot restart), SPE-52526 (drift sentinel ignores warm-pool slots, no reprovision proposal).
