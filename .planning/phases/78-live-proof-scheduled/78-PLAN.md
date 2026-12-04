# Phase 78 Plan — Live proof, scheduled (R2, 2026-12-04)

Goal (ROADMAP): deferred live proofs have a register with
owner-visible totals; cold-attach latency is a measured SLO.
Closes ROADMAP SC 1-3 (hermetic halves; live halves register as debt).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (register generator)** `scripts/check/live-debt.mjs`,
  `scripts/check/live-debt.test.mjs`, `test/scripts/live-debt.test.mjs`
  — generator reads phase records (`.planning/v11.0-MILESTONE-AUDIT.md`
  + phase SUMMARIES for 71/72/73) and emits a machine-readable
  register (JSON + rendered markdown) listing each debt: proof,
  needs (window/hardware/operator), age days, lane (operator), and
  status. Input validation: malformed record set fails with a typed
  error, never a silent empty register. Test: fixture phase records
  → exact expected register entries; a phase record whose live half
  flips to proven drops its debt (and only its).
- **U2 (web)** `docs/verification-evidence/verification-export.md`
  (update), `docs/verification-evidence/live-debt.md` (new index
  page: current totals, per-phase table, "listed debt is legitimate
  carry" rule, update rule: register updates from receipts only)
  — docs only, links to the generator output; browser-visible
  totals table maintained from the generator (no hand-kept numbers
  without the generator run cited).
- **U3/web-split**: receipts generalization + window discipline per
  CONTEXT D78-3/D78-4/D78-6: attach-receipt envelope version bump
  where needed, desktop-attach matrix drill (cold/warm × with/
  without desktop, real image digest, explain-the-number), repeatable
  drill script under the recovery-drill pattern labelled
  operator-lane. Live runs queue for the shared live window and
  register as debt until a receipt lands.

Constraints: floors untouched; no new deps; evidence outside repo;
no macOS/Windows claims; fail-closed default.

Verification (orchestrator, after units land): typecheck, lint,
`npm test`, `npm run test:scripts`, `check:gates`, `check:docs`,
`test:coverage`. Acceptance mapping: SC1 register with 71/72/73
debts + needs + age; SC2 drill reports p50/p95 matrix with SLO
met-or-missed; SC3 receipt-shaped updates only. Live numbers depend
on the shared live window and are recorded as not-done with next
action if the window never opens.
