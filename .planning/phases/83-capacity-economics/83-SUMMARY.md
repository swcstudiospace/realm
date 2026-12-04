# Phase 83 Summary — Capacity economics for the desktop era (R7) (2026-12-04)

Tracker: Linear SPE-43706 (n2.7 step); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Done (hermetic)

- **U1 Capacity record** `src/quotas/capacity.ts` (new): versioned
  `CapacityRecord` — per-machine cost with provenance
  (`checkpoint-committed` hermetic vs `image-measured` live),
  headrooms per resource (statfs for disk, OS RAM, idle cores), the
  sustainable count = min over bounded resources, binding resource
  named. Checked-in record `docs/integration/capacity.json`: the
  drill measured this host (8 CPUs all idle, 33.65 GB RAM with
  20.76 GB free, 9.10 GB disk headroom) → binding CPU, 8 machines.
  Disk per machine is 0 bytes (no committed checkpoints measured —
  stated, not faked).
- **U2 Orphan reaping** `src/quotas/reaping.ts` (new): `reapOrphans`
  with a grace window; young orphans survive, old ones reap, every
  decision audit-recorded; session-alive orphans protected.
- **U3 Admission** `checkAdmission`: pure function of the record;
  exhaustion refuses with the structured refusal (POLICY_DENIED +
  capacity payload naming the sustainable count and binding
  resource); planner reading documented in
  `docs/integration/capacity.md`.
- **U4 Tests**: drill → binding = min headroom; young/old orphan
  grace + audit; exhaustion payload. (3/3)

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6477 tests / 6353 pass / **0 fail** / 124 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0 (export-usage
  0 failing / 1 stale removed); `npm run check:docs` 0;
  `npm run test:coverage` ok; `npm run check:pack` 0;
  `npm run check:mcp` 0.

## Not done (next action)

- Image-measured per-machine steady-state cost (disk, memory,
  volume growth per day under the real desktop image) needs a
  Podman 5.x host with the image; the record's provenance field
  will say `image-measured` when that drill runs. Disk growth is
  null (unmeasured) rather than guessed.
