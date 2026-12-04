# Phase 78 Summary — Live proof, scheduled (R2) (2026-12-04)

Tracker: Linear SPE-43737 (graph n7.5); Notion `[v12 Phase 78]
Live proof, scheduled (R2)` (42cbc1a0-c7ae-81d3-adfb-e83166ca7703).

## Done (hermetic)

- **U1 Register generator** `scripts/check/live-debt.mjs` (Node
  built-ins only): reads the v11 audit + phase SUMMARIES 71/72/73,
  emits the versioned JSON register to stdout (never hand-keep).
  Entries carry phase/item/proof/needs/ageDays/lane(operator)/
  status; a proven receipt flips an entry to `closed-by-receipt`
  (entry stays listed); unlisted debt blocks audit-close by
  construction (missing record set exits 2 named).
- **U2 Web/docs**: `docs/verification-evidence/live-debt.md` (totals
  sourced from the generator run; update rule = receipts only;
  audit-close rule; lane pointer) + Live debt section in
  verification-export.md (append-only).
- **U3 Drill runner** `scripts/check/attach-matrix.mjs`: consumes
  the LatencyBaseline shape (mirrors `src/doctor/latency-slo-check.ts`)
  + a with-desktop baseline, builds the 2×2 cold/warm × desktop
  matrix emitting one versioned receipt JSON (stdout-only,
  outside-repo discipline); missing cells are NOT_MEASURED (never
  zeroes); exit 2 names missing inputs. Live runs (operator lane,
  real image digest, explain-the-number) documented with the
  operator next action in live-debt.md.

## Verification evidence (command, exit, 2026-12-04)

- `node --test scripts/check/live-debt.test.mjs` 6 pass;
  `node --test scripts/check/attach-matrix.test.mjs` 9 pass;
  `node scripts/check/live-debt.mjs --now 2026-12-04` lists
  71/72/73 with needs; `node scripts/check/attach-matrix.mjs`
  real-tree → NOT_MEASURED cells + exit 2 named.
- Full gates rerun before merge (orchestrator).

## Not done (next action)

- **Live matrix numbers** (ROADMAP SC2) need the shared live
  window + a measured with-desktop baseline + Podman 5.7.1 realmlive
  stack; then the SLO freeze under D78-4 (measure-then-freeze).
  Both are register debt until a receipt lands. The R2 live-debt
  total (3 open / 0 closed at first generation) is reported as
  measured from the generator.
