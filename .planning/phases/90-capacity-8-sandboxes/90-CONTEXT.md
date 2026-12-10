# Phase 90 Context — Capacity: 8 concurrent sandboxes

**Goal:** 8 different projects' sandboxes run at once, proven live; admission refusal tells the operator the counts.

## Evidence (2026-12-10 discovery)

- Cap is already **10**, derived: `maxConcurrentSessions(HARDENING_PROFILE)` = min(aggregateMemory 10 GiB / 1 GiB, aggregateCpu 20 / 2) at `src/runtime/hardening.ts:131-152`; per-sandbox 1 GiB + 2 CPU + 512 pids. No policy/config/env key (schema closed); programmatic `StartDaemonOptions.maxSessions` seam exists (`src/daemon/daemon.ts:161,275`).
- Admission: `AdmissionLedger.reserve` (`src/daemon/admission.ts:32-40`) throws bare `POLICY_DENIED` (retryable:false, generic reason) with **no counts**. Structured shape exists unused in `src/quotas/capacity.ts:119-141` (`checkAdmission`, zero production callers) — do NOT wire its host-measured sustainable count as the binder (could bind <8 on a loaded host); cap stays ledger-derived.
- Stress at 8: quota walks are per-session-keyed single-flight (`seams.ts:140-188`) — 8 projects = up to 8 concurrent walks, each bounded 5s for the reply; oversubscription is by design (cgroup caps throttle in-sandbox, host survives).

## HITL (2026-12-10)

- Keep cap 10; prove 8 live. No aggregate raise (evidence digest would churn).

## Scope

1. Structured refusal: enrich admission refusal reason with started/max counts (existing `RealmError` reason string; no schema/catalogue change) + test.
2. Live proof (orchestrator, real artifact): 8 temp project workspaces → `realm up` each → all `active` → exec probe each → `realm down` each; record timings/counts in SUMMARY. Daemon env: `REALM_ALLOW_ROOTFUL_PODMAN=1` + driver socket vars (same as running daemon).
3. Doctor capacity surfacing (non-binding, counts-only): measured sustainable vs derived cap as warn-only info — optional if lane judges it noise; admission stays the only binder.
