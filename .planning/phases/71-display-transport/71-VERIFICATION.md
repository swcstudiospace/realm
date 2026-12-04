# Phase 71 Verification (hermetic slice, 2026-12-01, autonomous)

## Checks run (scoped only; no live, no full suite)

- `node --test dist/test/daemon/channel.test.js` — 35 pass (incl. updated RT-06 method pin with desktop-attach).
- `node --test dist/test/daemon/daemon.test.js` — 112 pass. `client.test.js` — 38 pass.
- `node --test dist/test/runtime/desktop-attach.test.js` — 10 pass (AC-117/119/120 refusal + receipt-join).
- `node --test dist/test/omp/t310c-surfaces.test.js` — 10 pass (attach/state rows).
- `node --test dist/test/quality/realm-perf.test.js` — 13 pass, 1 skipped (live tail).
- `node --test dist/test/tools/dispatch-refusal-log.test.js` — 8 pass.
- `npm run lint`, `npm run check:docs`, `npm run check:gates` — clean (orchestrator final runs).

## Standing

U1 contract + A10 co-sign recorded (threat-model X15-O2 row + section header). U2 allow path + U3 refusal pins implemented and hermetic-green (one dropped brace in U2 fixed at verify time; RT-06 pin extended for the new route). Remaining: U4 admission gate, U5 single live attach with versioned receipt. Prior verdict: none (new phase).

## U4 admission gate (2026-12-01, Exec71gate)

Matrix audited with file:line evidence, no behavior deviation — no src edits: proof-image digest admitted on /desktop/attach only (only the U2 daemon route passes admitted:true; gate refuses without attach-capability token); tampered manifest/label fails closed naming the entry at all three sites (create REALM_NOT_ACTIVE, verifyInspect image-digest → OPENSHELL_START_FAILED, doctor names code+admission+label); create/verifyInspect/doctor agree on every desktop variant (identical isDesktopImageRef markers, refusal before any fallback, no admit-on-unknown); doctor never reports active for refused (fail/warn only); input/viewer still 409. Dockerfile NON-ADMISSION comment block amended (admission scope, no digest/label/ARG/layer change). Scoped suites for orchestrator rerun: refusal-g1, desktop-attach, desktop-image, doctor checks.

## U5 live attach: DEFERRED behind merge+deploy (not runnable on the current live line)

The shared live stack runs the Nov-27 live tree, which predates the U2 allow path — no /desktop/attach route exists there to exercise. Probing it would test old code, not the phase-71 route. U5 executes after the feat branch merges and the live line carries the merged daemon + route: single versioned attach under flock with dated versioned receipt (policy decision + token hash + timeout + correlationId), denied-attach probe with catalogue code + audit line, NON-ADMISSION-lift scoping proof, 0 input bytes. Phase 71 stays open until then.
