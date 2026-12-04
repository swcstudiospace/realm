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

## Gate progress (2026-12-01, autonomous)

G1 WIRED: create-path guard (`compute-driver-create.ts`, `REALM_NOT_ACTIVE` via `refuseAttach`), verifyInspect `image-digest` refusal, doctor `desktop` CheckId (fail/pass/warn, never admit). Scoped tests `test/runtime/desktop-refusal-g1.test.js` 7/7 green; order-pinned suites updated for trailing `desktop` (checks 27, control-channel 16, capability-checks 17, daemon e2e 8 — all green). `src/runtime/desktop-attach.ts` untouched (frozen pure-values).

G2 CLOSED (rule): identity = digest tuple; tags human-only — recorded in `docs/architecture/contracts/api-desktop-attach.yaml` + build-script help text. G4 WRITTEN: `docs/architecture/desktop-detection-contract.md` (minimum-viable WS3 spec). G3 FILED: AC-121 5-file set + anchor + byte-compare procedure in `70-PLAN.md`.

WS2 proof tests: `test/support/desktop-image.test.mjs` 14/14 green after 4 test-bug fixes (ENOENT setup ×2, fixture texture for the 20 KiB gate, volume read from raw JSON) + 1 wrong assertion fixed (Dockerfile consumes `${APT_SNAPSHOT}`; date pinned in digests + build args). No product changes.

REMAINING: G5 live-host plan (Podman 5.x host, builder, receipt landing) + Unit 4 live receipt + real build/rebuild comparison + tampered-digest refusal + one live Xvfb receipt — all need the shared live window, none run here. Phase 70 not complete.

## Live image run 2026-12-01 (Run70image; realmlive login shells, live tree 7517be6, feat-branch scripts read-only)

- BUILD BLOCKED (deterministic, both attempts EXIT 2, same STEP): snapshot-install RUN fails with `E: Packages were downgraded and -y was used without --allow-downgrades` — bootstrap archive installs `ca-certificates 20261130ubuntu0.24.04.1`, snapshot pin is `20260816ubuntu0.24.04.2`, Dockerfile has no `--allow-downgrades`. No image produced (`image not known`); bit-compare N/A; verify-desktop-digests EXIT 2 as expected. Candidates (NOT applied — needs human-merged WS2 decision + repin): (a) add `--allow-downgrades` to the snapshot install line; (b) roll the snapshot/pin forward past the bootstrap version. Either changes the proof image identity and re-opens the digest record.
- SCREENSHOT PASS (Xvfb present, no skip): Xvfb :98 1280x1024x24 + xwd root capture → desktop-screenshot EXIT 0, verdict pass (1280x1024 ≥1024x768; PNG 3437019B >20KiB). Receipts outside repo: `~realmlive/realm-evidence/phase70-20261201/desktop-receipt-2026-12-01.png` (sha256 `563db288…0bf8a517f`), `.json` sidecar (geometry, verdict pass, date 2026-12-01, imageDigest null), `frame-20261201.xwd`, `xvfb-98.log`. Temp Xvfb reaped; pre-existing :99 untouched.
- NON-ADMISSION intact throughout (Dockerfile :25 binding block, :277 EXPOSE-admits-nothing, label `io.realm.desktop.admission="refused-until-phase-71"`); no transport/input/admission run.

## Phase 70 COMPLETE (2026-12-01, repin lane Exec70repin)

- Fix (owner-authorized allow-downgrades): 2-line Dockerfile change, both install invocations in the snapshot RUN. No other repo file changed (expected-digests-desktop.json untouched — built-image identity lives in receipts, manifest bef56b20 unchanged).
- Reproducibility: two builds byte-identical (Id 6562f6819274…, digest sha256:ad627b49…7b42fa). Image now EXISTS (was unbuilt proof-of-concept).
- Re-proof: verify-desktop-digests exit 0; desktop-image.test.mjs 14/14 (my tree, final); headless screenshot verdict pass with dated -repin receipt + sidecar (imageDigest ad627b49…); tampered-manifest refusal exit 1 naming the entry.
- NON-ADMISSION intact throughout. All n2 success criteria TRUE: reproducibly builds from pinned digests (verified by rebuild); headless screenshot receipt dated with image digest; volume layout declared, orphan cleanup + quota approach stated, enforced in Phase 75.
