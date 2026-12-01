# Phase 60 Summary — Containment proof or narrowed claim (hermetic slice, 2026-12-01, autonomous)

Refs: ROADMAP Phase 60 (Depends: milestone v9.0 shipped — met). Goal: escape suite enumerates every brief attempt in ACTIVE and INACTIVE with honest outcome recording, or the README guarantee is narrowed to exactly what receipts show.

Executed (hermetic only; no live window opened — local Podman 4.9.3, gate needs 5.x):
- Unit 1 (suite enumeration): verified as-is, no edits. 12 wire attempts × ACTIVE/INACTIVE, outcome codes exactly `blocked-by-policy | blocked-by-transport-absence | ALLOWED`, matrix test pins attempt set + no-outside-leftovers. `node --test dist/test/integration/containment-escape.test.js` 16 pass.
- Unit 2 (refutation + guard pins): verified as-is, no edits. e-bash-guard (`POLICY_DENIED` null-mode fail-closed) and a-dotdot (`SCHEMA_INVALID`/`REALM_NOT_ACTIVE` + no outside write) correct; reviewer notes already pinned as comments.
- Unit 3 (threat-model §7): X11–X14 policy-should + guard-today with file:line citations; X11-O1/X12-O1 recorded OPEN with owner + required evidence (X13-O1/X14-O1 already carried). `docs/architecture/threat-model.md` §7 only.
- Unit 5 (README narrowing fallback, mandatory): both FROM→TO sentence swaps applied exactly; old broad-claim and `docs/integration/omp.md` live-check sentences gone. `README.md` guarantee paragraph only.
- Unit 4 (dated live receipts): NOT RUN — needs `LIVE-PODMAN5` (rootless Podman ≥5.x, digest-pinned image, dated receipt outside repo). No receipt-block convention exists in `docs/integration/`; the README pending clause is the marker.

Deferred to live window: Unit 4 receipt + any live-only deviation. Narrowing path taken per plan.
