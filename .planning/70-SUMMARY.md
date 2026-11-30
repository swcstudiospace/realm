# Phase 70 summary: RDP desktop image proof (2026-11-30)

Branch: `feat/stage-70-desktop-image` (from `origin/main`), pushed, no PR.

## What landed

- `sandbox/expected-digests-desktop.json` (new, schema 1): Ubuntu 24.04
  index/amd64 digests, snapshot `20261129T000000Z`, six pinned xrdp/Xorg
  `.debs` with version/size/sha256 from the snapshot Packages files,
  packages manifest sha, desktop user/port, volume declaration object.
- `sandbox/Dockerfile.desktop` (new): frozen-snapshot build with
  fail-closed gates mirroring the runtime Dockerfile; NON-ADMISSION and
  VOLUME DECLARATION blocks; only the six named `.debs` downloaded.
- `scripts/image/build-desktop-image.mjs` (new): recorded digests as build
  args, post-build verify, exit 0/1/2 contract.
- `scripts/check/verify-desktop-digests.mjs` (new): schema-1 parse,
  canonical manifest, manifest + label comparison, podman extract; never
  reads the runtime digests file or scripts.
- `scripts/check/desktop-screenshot.mjs` (new): pure-Node PNG codec, XWD
  input, triple non-blank gate, outside-repo receipts with dated sidecars,
  solid-fixture negative control.
- `test/support/desktop-image.mjs` + `.test.mjs` (new): hermetic
  tamper/rebuild/gate/volume tests, no X/container/network.
- `docs/integration/openshell.md` (append only): image/preflight section
  with digests, pins, preflight commands, gate, volume declaration.
- `.dockerignore` (one line): re-admit `sandbox/Dockerfile.desktop`.
- `.planning/70-PLAN.md`, `70-VERIFICATION.md`, `70-SUMMARY.md` (this file).

## Commits (atomic, per plan)

1. `feat(stage-70): pin Ubuntu 24.04 desktop base and xrdp+Xorg snapshot digests`
2. `feat(stage-70): desktop image build, digest verify and screenshot receipt scripts`
3. `feat(stage-70): hermetic desktop-image tamper/rebuild/gate tests`
4. `feat(stage-70): desktop image docs, context admit and phase records`

## Handoff to Phase 71

Preflight is documented in the openshell.md Phase 70 section. Phase 71
needs the live window for: real build + rebuild bit-compare, tampered
digest refusal, one Xvfb receipt on rendered pixels, and the RDP transport
admission that lifts NON-ADMISSION. Threat-model rows, redaction, viewer
and volume enforcement stay in Phases 74/75.
