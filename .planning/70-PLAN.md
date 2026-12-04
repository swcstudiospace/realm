---
phase: 70-desktop-image-proof
plan: 70
type: execute
wave: 1
depends_on: []
files_modified:
  - sandbox/Dockerfile.desktop
  - sandbox/expected-digests-desktop.json
  - scripts/image/build-desktop-image.mjs
  - scripts/check/verify-desktop-digests.mjs
  - scripts/check/desktop-screenshot.mjs
  - test/support/desktop-image.mjs
  - test/support/desktop-image.test.mjs
  - docs/integration/openshell.md
  - .dockerignore
autonomous: true
gap_closure: false
requirements: []
user_setup: []
estimate:
  tokens: 30000
  raw_tokens: 30000
  tasks: 4
  confidence: medium
must_haves:
  truths:
    - "The desktop image builds reproducibly from pinned digests: Ubuntu 24.04 LTS by index digest, one snapshot.ubuntu.com timestamp, six exact pkg=version pins with recorded .deb sha256."
    - "A rebuild at the same pins is bit-comparable: same snapshot and pins regenerate the same packages manifest, and tampering any recorded digest fails closed naming the entry."
    - "A headless screenshot receipt proves rendered pixels: PNG >=1024x768 passing the triple non-blank gate (>=1% non-dominant AND >20KiB AND >=16 distinct RGB), with a dated sidecar; a solid-color fixture fails the gate."
    - "The persistent volume layout is declared exactly (name, label keys, destination, orphan cleanup, Phase-75-enforces quota marker) and enforced nowhere in this phase."
  artifacts:
    - path: "sandbox/Dockerfile.desktop"
      provides: "frozen-snapshot Ubuntu 24.04 + xrdp/Xorg build with fail-closed .deb, version and manifest gates"
      contains: "NON-ADMISSION"
    - path: "sandbox/expected-digests-desktop.json"
      provides: "schema-1 desktop digests: base digests, snapshot, six package pins, manifest sha, volume declaration"
      contains: "packagesManifest"
    - path: "scripts/check/desktop-screenshot.mjs"
      provides: "PNG/XWD receipt writer with triple non-blank gate and outside-repo enforcement"
      contains: "MAX_DOMINANT_FRACTION"
  key_links:
    - from: "desktopBuildArgs (scripts/image/build-desktop-image.mjs)"
      to: "sandbox/expected-digests-desktop.json"
      via: "recorded digests passed as build arguments, verified post-build"
    - from: "Dockerfile.desktop manifest gate"
      to: "packagesManifest.sha256 in sandbox/expected-digests-desktop.json"
      via: "LC_ALL=C sorted sha256sum of the six verified .debs"
    - from: "test/support/desktop-image.test.mjs"
      to: "triple non-blank gate in scripts/check/desktop-screenshot.mjs"
      via: "render passes, solid/near-solid/small fixtures refused"
---

<objective>
Phase 70: build the RDP desktop image proof. A reproducible Ubuntu LTS +
xrdp + Xorg image from a digest-pinned workflow, a headless screenshot
receipt proving pixels, and a declared (not enforced) persistent volume
layout. No product claims beyond the proof.
</objective>

Decisions (fixed, not relitigated): Ubuntu 24.04 LTS digest base;
snapshot.ubuntu.com timestamped noble apt source with exact pkg=version
pins for xrdp + Xorg and a recorded .deb version + sha256 list; a separate
Dockerfile.desktop and a second digests file (schema 1, runtime file and
scripts untouched); digest/label gates mirroring sandbox/Dockerfile
conventions, fail-closed; explicit NON-ADMISSION (desktop image refused by
create, verifyInspect and doctor until later phases); PNG receipt
>=1024x768 with the triple non-blank gate to an outside-repo path with a
sidecar; persistent volume declaration block as specified, quota as a
Phase 75 approach; Xvfb framebuffer capture with no RDP client and no host
socket; a solid-color fixture that must fail the gate.

Out of scope: Phase 71 transport, Phase 72 input, admission changes to
create/verifyInspect/doctor, Phase 75 enforcement, any runtime image change.

## Wave 1: image proof (this plan)

1. `sandbox/expected-digests-desktop.json` — schema 1: ubuntuBase index +
   amd64 digests (tag 24.04, resolved 2026-11-30), aptSnapshot
   20261129T000000Z, six packages with version/filename/size/sha256 from the
   snapshot noble Packages files, packagesManifest sha of the canonical
   sorted manifest, desktop user/port, volume declaration object.
2. `sandbox/Dockerfile.desktop` — FROM the pinned index digest; snapshot
   gate; `apt-get download` of exactly the six pinned .debs; fail-closed
   sha256, version-equality and manifest gates; labels repeating verified
   values only; desktop user uid 1100; EXPOSE 3389 (port only, no
   admission); NON-ADMISSION and VOLUME DECLARATION comment blocks.
3. `scripts/image/build-desktop-image.mjs` — parse/validate the desktop
   digests file, pass every digest as a build arg, verify post-build.
4. `scripts/check/verify-desktop-digests.mjs` — schema-1 parse, canonical
   manifest, manifest + label comparison, podman extract mirroring the
   runtime verifier, exit 0/1/2 contract. Never reads the runtime file.
5. `scripts/check/desktop-screenshot.mjs` — pure-Node PNG codec, XWD
   (ZPixmap 24/32-bit) input, triple non-blank gate, receipt + sidecar
   outside the repo only, solid-fixture generator as negative control.
6. `test/support/desktop-image.mjs` + `.test.mjs` — hermetic: parse + six
   pins, rebuild anchor (recorded manifest == canonical manifest), build-args
   determinism, tamper names the entry (manifest + label), render passes
   (with PNG round-trip), solid/99.5%-dominant/800x600 refused, volume block
   exact, NON-ADMISSION present, malformed inputs rejected.
7. Docs + `.dockerignore` — append the image/preflight section to
   `docs/integration/openshell.md` only; one re-admit line for the new
   Dockerfile (runtime layers unchanged).

## G3 / AC-121 Teba9 5-file preservation record (filed 2026-12-01, autonomous)

Canonical 5-file set: (1) `sandbox/Dockerfile.desktop`, (2) `sandbox/expected-digests-desktop.json`, (3) `scripts/image/build-desktop-image.mjs`, (4) `scripts/check/verify-desktop-digests.mjs`, (5) `scripts/check/desktop-screenshot.mjs`.

Rebuild anchor (values recorded in-file, no new measurement): `packagesManifest.sha256 = bef56b20a0cd87d7b1abb1cf1620a7d9dc81ca531034d4afe4adc3b0e0cc448f`; `ubuntuBase.indexDigest = 562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b` (tag `24.04`, resolved 2026-11-30), amd64 child `9a04f13b3f80ef056361e30868593b1cfd2279fe19e4081cb93a90bf56819d6a`.

Byte-compare procedure: (1) `git diff --stat/-- <5 files>` shows 0 hunks except authorized follow-ups (this slice: help-text tag sentence in file 3; tag-rule comment in `api-desktop-attach.yaml`; new spec `docs/architecture/desktop-detection-contract.md` — all outside the 5-file set except the file-3 help text). (2) `node --test test/support/desktop-image.test.mjs` passes incl. rebuild-anchor and tamper-names-entry. (3) Prior A09/A10 PASS verdicts stand; no QF-001/QF-002 relitigation.

## G5 live-host plan (CLOSED as plan 2026-12-01; execution dispatched)

- Host: this machine (owner-approved "live host it is"); live account `realmlive` (uid 5002, lingering); operator shell is root — ALL live execution via `su - realmlive` login shells (never plain `su`; inherited XDG/HOME point at uid 5003 and break rootless podman).
- Podman: 5.7.1 rootless under realmlive (socket /run/user/5002/podman/podman.sock; system podman is rootful and NOT used — Realm constraint).
- Provisioned stack (verified up before dispatch): openshell-gateway `--name realm-live` (since Nov27, `--config ~realmlive/.local/state/realm/gateway/gateway.toml`); compute driver `node ~realmlive/realm-live/tree/dist/src/runtime/driver/main.js`; driver socket `~realmlive/.local/state/realm/gateway/driver.sock`.
- Image: `localhost/realm-agentos:build` digest `sha256:6272a3ac4a84a49b52bd716309212d44786874f48c7551407a6c280baa362b5b` present; desktop-proof `localhost/realm-desktop-proof:phase70` present (built ~13h ago).
- Builder: live runners rebuild in the live tree only (`~realmlive/realm-live/tree`); the feat/stage-70-desktop-image worktree (repo checkout, HEAD fd173ef + uncommitted hermetic work) is NEVER written by live runs.
- Receipt landing: `~realmlive/realm-evidence/<window>/` (dated; outside every repo); live lock `~realmlive/realm-evidence/live.lock` via flock for all shared-stack windows (56/57/61-legs/63/quota); no lock for image-build/reconcile-stress (no shared state; recorded per window).
- Trust recording: snapshot/apt/Xvfb trust recorded per-window in its receipt (Run70image covers snapshot+manifest+Xvfb); Podman/appliance facts recorded by each window.
- Foreign sessions (realmdev active sandbox, realm root stack) are on different stacks — never disturbed; windows target realmlive's realm-live stack only.
