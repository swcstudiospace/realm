---
title: "Verification kit — adopt this playbook"
---

# Verification kit — adopt this playbook

`KIT_VERSION: 1.0.0`

Adopting session: copy this whole directory into your repo (never
deep-link), then execute the numbered steps in order. The steps are
commands, not advice. When every step passes, run the check at the
end and record the adoption (Step 6). A claim in a README is not
adoption; `conformance.mjs` is.

## What this kit is

- Coverage floors as a checked schema (`floors.schema.json`) plus a
  floors file (`floors.json`) the floors checker enforces. The
  discipline: floors are floor(measured) minus a tolerance of 1, and
  the check fails the job below a floor. Lowering a floor is a hand
  edit with a reason in the pull request.
- A mutation lane (`mutation.yml`): weekly, non-blocking, survivors
  reported, never a failure. Copy it into `.github/workflows/` and
  point its command at your suite.
- A receipt pattern (`receipts.schema.json`): every proof (hermetic
  suite or live drill) records a versioned receipt naming
  environment, image digest (when live), timings, verdict and
  provenance. The drill harness that produces them is described in
  `drills.md`.
- The conformance check (`conformance.mjs`): proves the three
  properties above are real in an adopting repo.

## Steps

1. **Floors.** Copy `floors.schema.json` as your floors schema and
   write your `floors.json` against it. The schema requires
   `reportOnly: false` and every floors dir lists line/branch/
   function percentages as numbers.
   Verify: `node kit/verification/conformance.mjs --self` passes.
2. **Checker.** Wire your coverage gate to fail the job when a floor
   is missed (this repo's gate: `npm run test:coverage` exits 1
   below a floor). A floors file with `reportOnly: true` fails your
   own conformance check; it exists to prove you run it.
3. **Mutation lane.** Add `mutation.yml` to `.github/workflows/`,
   pointing at your suite command.
4. **Receipts.** Add a receipts directory (this repo:
   `docs/verification-evidence/`). Every proof writes one receipt
   matching `receipts.schema.json` (kind `hermetic` or `live`).
5. **Self-check.** Run `node kit/verification/conformance.mjs`.
   It must exit 0. If any check fails, the adoption is paper, not
   real — fix and re-run.
6. **Record.** Write `<adoption-record>.json` containing
   `kitVersion` equal to this kit's `KIT_VERSION` plus the commit
   hash. Where you keep the record is your choice; the conformance
   check needs its path (`--record <path>`) or the default
   `kit-adoption.json` at the repo root.

## Notes

- **Consumable by copy or submodule.** The kit never imports your
  code and you never import the kit's. Copying is the supported
  path; the version pin is the record in Step 6.
- **Dogfood rule (Realm).** The originating repo runs the kit
  against itself: its floors copy must equal its live floors file.
  The check enforces this, so the kit cannot rot behind its origin.
- **Bumping.** Raise `KIT_VERSION` in this README and re-copy. An
  adopting repo whose record version is lower fails conformance
  until it re-adopts (re-copies + re-records). That failure is the
  procedure: never hand-wave a version mismatch.
