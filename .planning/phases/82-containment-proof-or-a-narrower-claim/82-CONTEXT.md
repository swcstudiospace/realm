# Phase 82 CONTEXT — Containment: proof or a narrower claim (R6) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 82 of 77-84).
Requirements source: uplift R6 spec (n2.6 decompose step SPE-43703
`Sequence R6 escape suite plus receipt publishing` + n6.5 risk
finding `Broad containment claim fails prove-it-works`)
+ ROADMAP Phase 82. Tracker: Linear SPE-43703; Notion graph-level
task 42cbc1a0c7ae8105951bd91d1b2dffdb.

## Ground truth on this host

- Podman 4.9.3 < 5.x: every Podman-gated suite skips
  (`PODMAN_UNSUPPORTED_VERSION`). The escape suite's live half
  cannot run here; it is scheduled and gated honestly.
- The README claim (line 15) says: hermetic proof; live
  exec-containment receipt pending. R6 replaces that paragraph
  with the suite's verdict, citing the suite and naming the gaps.

## Locked decisions

- **D82-1 suite = data + gate**: fixtures live in
  `test/integration/escape-vectors.ts` (pure data + validator);
  the test file is the suite. Vectors: filesystem escapes, network
  egress beyond policy, process/namespace escapes, resource
  exhaustion, desktop-channel escapes.
- **D82-2 two halves, labelled**: hermetic half = the escape SHAPE
  is refused at the policy/dispatcher edge (always runs);
  live half = the sandbox itself refuses (PODMAN-gated, skips
  with reason). Docs never claim hermetic proof is containment.
- **D82-3 claim narrows by name**: `docs/integration/containment.md`
  carries the threat-model rows; the README paragraph is replaced
  with the suite-cited narrowed claim.
- **D82-4 regression registry**: every escape that ever succeeded
  becomes a regression fixture. Today there are none on record;
  the registry starts with the known refusal classes and grows
  when a suite run finds one.
- **D82-5 scheduled lane**: `.github/workflows/containment.yml`
  runs the suite weekly + on demand in the live lane.

## Evidence pointers

- Existing Podman gate precedent: `test/integration/`
  `production-driver.test.ts` (prereq names: REALM_LIVE_PRODUCTION,
  REALM_LIVE_IMAGE, REALM_DRIVER_SOCKET...) and the skip reason
  `PODMAN_UNSUPPORTED_VERSION`.
- Dispatcher/policy refusal rows: `src/core/policy.ts`
  (`decideMutation`, `SHELL_NOT_ALLOWED`, credential paths),
  `src/tools/dispatch.ts`.
- Claim home: README.md line 15 + `docs/hosts/snippets/omp.md`
  line 257 ("that is a guard, not containment, until the live
  check passes").
