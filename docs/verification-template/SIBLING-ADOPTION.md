# Sibling adoption

Status: **OPEN — reviewer TBD.** No reviewer has been approached, no adoption
reviewed, no sign-off claimed. This page records what counts as an adoption,
the negative baseline, and the fix-back rule.

## What counts as an adoption

One record per sibling program that applies this template to a real gate:

- `sibling`: program/repo the gate landed in.
- `gate`: which template page was applied (`coverage-floors.md`,
  `breaking-change-guard.md`, `mutation.md`, `rollback.md`).
- `ref`: commit, PR, or workflow run proving the gate ran (not a plan to run it).
- `date`: when the gate ran.
- `deltas demanded`: template fixes the sibling review required, with links to
  the commits that merged them here.

A plan, an open question, or an unrelated hit is not an adoption.

## Negative baseline (#279, 2026-11-29)

An adoption search found no sibling program that had applied this template to
a real gate as of 2026-11-29:

- Agent-substrate references the "Realm template method" only as an open
  planning question (N5-AMBIGUITIES.md A9), not an applied gate; its planned
  `docs/coverage-floors.md` does not exist.
- Claude-ultrathink hits are unrelated.
- No Phase 7 adoption notes for this template exist.

Per the honesty rule this is recorded as BLOCKED, not claimed: Phase 65 SC-1
stays open until a real adoption lands.

## Fix-back rule

Any template fix a sibling review demands lands in this directory before the
adoption counts: fix the gate page first, record the delta in the adoption
record above, and keep the worked failure examples truthful to the scripts and
workflows they document.
