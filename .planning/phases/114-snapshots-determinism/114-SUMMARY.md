# Phase 114: Snapshots, Lineage, Determinism and Reset — Summary

## Status

Code merged to main in three PRs: #416 (E17, squash `27acac6d`), #417 (E2 + E8, squash `5114b1d5`) and #425 (E18, squash `86d17b6b`). All CI checks on each PR were reported green by the merging session (unverified from this repository: no check-run link is cited; see each PR on GitHub) (Verify Node 22.x and 24.x, build-smoke where triggered, Build docs site, Dependency audit, Breaking change marker). No Muse Code Review 5/5 was reached and none is claimed. The merging session reported an owner waiver of the review for the Realm 20 programme; no record of that waiver is in this repository, so the merge basis is unverified here and this summary does not rely on it. Not deployed and not live-proven. The Phase 116 review judged E2, E8, E17 and E18 **partial**.

## Tracking

- Realm 20 Enhancements: E2 "Phase-boundary snapshots" SPE-51398; E8 "Checkpoint lineage graph" SPE-51399; E17 "Deterministic sandbox images" SPE-51400; E18 "Great-Reset automation" SPE-51402.
- Programme: P-SPE-26. Phase 5 review parent: SPE-51386.

## Why

A rewind point existed only as an ad-hoc checkpoint, with no record of how snapshots relate, the sandbox image was not audited for reproducibility, and a sandbox reset was a manual operation with no preservation check.

## What landed

- **E8** (#417): `src/session/lineage.ts`, an append-only, hash-chained DAG of a session's snapshots (ancestors, descendants, path, verify); `src/session/checkpoint-lineage.ts` pairs it with the checkpoint library so `create` and `restore` record lineage nodes; `realm checkpoint lineage` and `realm checkpoint verify [--head <hash>]` (`src/cli/checkpoint-lineage.ts`).
- **E2** (#417): `takeBoundarySnapshot`, one snapshot per (session, phase, label), a repeat returns the same snapshot with `reused: true`, the binding receipt's digest recorded as provenance; the daemon's `snapshot-boundary` control method (`src/daemon/boundary.ts`) and `realm checkpoint boundary`, which takes the snapshot in-process only when no daemon is there. A running sandbox is refused `LOCK_CONFLICT`. `docs/checkpoint.md`.
- **E17** (#416): `scripts/image/determinism-manifest.mjs` (an input audit and canonical manifest: base images by digest, apt packages at exact versions on a pinned snapshot archive, hashed corepack specs, no remote ADD; unpinned inputs fail unless recorded under `determinism.acceptedUnpinned` with a reason), `scripts/image/verify-determinism.mjs` (offline two-build comparator), `scripts/image/build-plan.mjs` (normalisation flags shared with `build-image.mjs`), `npm run check:image-determinism`, and `docs/integration/toolchains.md` ("Deterministic builds").
- **E18** (#425): `src/session/reset.ts` (a journaled single-session reset state machine: stop, snapshot, recreate, restore, verify, commit; resumable, rolled back to the pre-reset boundary snapshot on failure), `src/session/reset-inventory.ts` (the read-only preservation inventory), `src/session/reset-journal.ts`, `src/core/reset-contract.ts` (the reset receipt), `realm reset plan|run|rollback|status` (`src/cli/reset.ts`). `run` refuses a `--confirm` that is not the inventory digest it recomputes, and a list, wildcard or repeated `--session` is unrepresentable. `docs/reset.md`.

## Verification (receipts)

- CI green on #416, #417 and #425 (as reported by the merging session, unverified here; see Status). The determinism gate and its comparator are hermetic (no Podman); #416 also fixed the build-smoke pin of apt to the snapshot archive. The reset proof is hermetic with a fake driver (`test/support/reset-fixture.ts`, `docs/reset.md`). The host is seccomp-confined, so the daemon-entry end-to-end suites ran only in CI.
- Phase 116 review (Deliverable B section 3, tree `86d17b6b`): E2, E8, E17, E18 **partial**.

## Owed / boundaries

- No live reset has been run, no live mid-loop rewind, and no real two-build image comparison (`docs/integration/toolchains.md` states reproducibility is audited, not measured). Deploy is an owner operation.
- A full-estate Great Reset stays an owner operation by design (one session per run).
- Fix-forward debt, High (reported filed under SPE-51386; tracker state not verifiable from this repository): SPE-52494 (reset rollback wedges when no snapshot was taken), SPE-52493 (boundary snapshot needs a stop-free path and restore-by-phase), SPE-52497 (retention can silently delete boundary snapshots), SPE-52502 (escaping symlinks and special files in a snapshot block snapshot/reset).
