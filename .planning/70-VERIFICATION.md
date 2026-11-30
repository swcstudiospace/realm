# Phase 70 verification (2026-11-30, branch feat/stage-70-desktop-image)

Scope: hermetic proof only. No build, gate, formatter or test runner was
executed in this phase per assignment; the commands below are the
orchestrator's verification union. All hermetic assertions live in
test/support/desktop-image.test.mjs.

## What must be TRUE (from ROADMAP Phase 70)

1. The image builds reproducibly from pinned digests (no floating tags),
   verified by rebuild.
2. A headless screenshot receipt shows the desktop rendered; the receipt is
   dated with image digest.
3. Persistent volume layout is declared (orphan cleanup + quota approach
   stated, enforced in Phase 75).

## Evidence map

- Criterion 1: `sandbox/expected-digests-desktop.json` pins the Ubuntu
  24.04 index digest (resolved 2026-11-30 via the Docker Hub registry API),
  the amd64 child digest, snapshot `20261129T000000Z` (InRelease verified
  reachable), and six exact `pkg=version` pins with `.deb` sha256 taken from
  the snapshot noble `main`/`universe` Packages files. `Dockerfile.desktop`
  gates (timestamp shape, per-`.deb` sha256, installed-version equality,
  manifest sha) fail closed. `desktopBuildArgs` is deterministic and carries
  every recorded digest; the recorded manifest equals the canonical manifest
  of the recorded packages (rebuild anchor). Orchestrator runs:
  `node scripts/image/build-desktop-image.mjs --tag <ref>` twice and
  compares image digests.
- Criterion 2: `scripts/check/desktop-screenshot.mjs` enforces geometry
  >=1024x768, >=1% non-dominant pixels, PNG >20KiB, >=16 distinct RGB;
  writes the receipt plus a `{imageDigest, pngSha256, geometry, verdict,
  date}` sidecar outside the repo only. Hermetic render pattern passes
  (including a PNG encode/decode round-trip); solid-color, 99.5%-dominant
  and 800x600 fixtures are refused. Orchestrator live path: Xvfb +
  `xwd -root` capture converted by the same script.
- Criterion 3: the VOLUME DECLARATION block in `sandbox/Dockerfile.desktop`
  and the `volume` object in the digests file agree exactly:
  `realm-desktop-<id>`, labels `io.realm.managed` + `io.realm.session`,
  destination the desktop user's home directory (`$HOME/desktop` inside the container),
  orphan cleanup `reconcile + delete-on-destroy + startup reap of unreferenced realm-desktop-*`,
  quota `du-based 5GiB default cap` marked `enforcedIn: phase-75`
  (`NOT enforced here` in the Dockerfile). No VOLUME instruction, no daemon
  wiring, no create/verifyInspect/doctor change in this phase.

## Non-admission (binding)

The desktop image is refused by the sandbox create path, the session
verifyInspect hardening check, and `realm doctor` until Phase 71 admits it.
Stated in `sandbox/Dockerfile.desktop` (NON-ADMISSION) and the docs
append; enforced nowhere yet, by design.

## Untouched (verified by diff)

`sandbox/expected-digests.json`, `scripts/check/verify-image-digests.mjs`,
`scripts/image/build-image.mjs`, `.planning/STATE.md`,
`.planning/ROADMAP.md`, `release/**`, `.github/**`, `LICENSE`, `NOTICE`,
version fields, `CHANGELOG`. Runtime image layers unchanged (the
`.dockerignore` re-admit only widens the desktop `-f` context).

## Open items for the orchestrator

- Run the hermetic tests, the real `podman build` + rebuild comparison, a
  tampered-digest refusal, and one live Xvfb receipt on the shared window.
- No Greptile review (authorized skip), squash-merge PR opened by the
  orchestrator (no PR from this phase).
