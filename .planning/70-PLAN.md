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
