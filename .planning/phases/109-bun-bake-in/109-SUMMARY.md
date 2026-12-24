# Phase 109 — Bun baked into the sandbox image (summary)

**Status:** Code complete and merged; image deploy (load to both storages, pin update, proof up) is the sequenced next step, run once the estate is calm after the 2026-12-17 broker restart.
**Tracking:** Linear SPE-48101 (P-SPE-26, env-parity programme gap G2); PR #407; merge 41c86aa8 (2026-12-17T09:06:00Z, Muse Code Review 5/5 round 1, 0 findings, all CI green).

## Why

The Wave 1 estate-environment parity audit (2026-12-17) found the sandbox image is a hand-maintained partial replica of the host environment, and its gap G2 was a live bite: the host runs bun 1.4.0, bound projects declare bun as their runtime — claude-ultrathink declares `engines bun >=1.2` with a `bun.lock`, agent-substrate pins `packageManager bun@1.4.0` — and the image carried no bun at all, so in-sandbox work in those projects could not run its own toolchain. The owner sequenced the bun bake-in first (2026-12-17 19:14 AEDT), ahead of the full Realm Baseline Sync definition (Wave 2); this phase is that programme's first delivered increment.

## What landed

- A `bun-toolchain` stage in the `typescript-toolchain` pattern: `npm pack @oven/bun-linux-x64@1.4.0` (the official glibc linux/x64 build), the tarball checked against the registry `dist.integrity` before anything is unpacked, and the single payload `bin/bun` installed root-owned, mode 0555, at `/opt/bun/bin/bun`. No lifecycle scripts run. The stage also fails unless the installed binary reports the pinned version.
- The pin follows the existing bookkeeping exactly: `sandbox/expected-digests.json` gains `toolchains.bun {version: 1.4.0, integrity}`; `scripts/image/build-image.mjs` passes `BUN_VERSION`/`BUN_INTEGRITY`; `TOOLCHAINS` in `scripts/check/verify-image-digests.mjs` gains `["bun", "integrity"]`, so the derived `io.realm.toolchains` label gains `bun=1.4.0` and `check:image-digests` covers it.
- Runtime stage: `COPY --from=bun-toolchain /opt/bun`, a `/usr/local/bin/bun` symlink (where node and npm live) so a sandbox exec finds `bun` on its starting PATH with no install step, and the fail-closed toolchain gate now checks bun reports the pinned version at both the `/opt` path and the symlink.
- Pinned to the host's bun (1.4.0) so lockfiles written inside the realm and on the host agree — the same reasoning as the pnpm pin.
- Bun is a baked dev tool, not a `run_code` language: the launcher and its language set are unchanged. `docs/integration/toolchains.md` records the distinction.

## Verification (receipts)

- Image built by the repo's own path: `build:image: ok (localhost/realm-agentos:bun-test)` — the post-build `check:image-digests` verification inside that run passes. Image digest `sha256:6ae23ea92a34e2d9c8bcc285f351982bddbf7fd99b2c8b4237c708b01c109f5c`; label `typescript=5.9.3,python=3.11.2,rust=1.98.1,elixir=1.14.0,php=8.2.36,csharp=10.0.405,bun=1.4.0`.
- Throwaway container on the built image (outside the estate sandboxes): `/usr/local/bin/bun --version` → `1.4.0`; `/opt/bun/bin/bun --version` → `1.4.0`.
- `smoke-toolchains` against the new image: 6/6 PASS (the six run_code toolchains unchanged).
- Targeted script tests 37/37 (verify-image-digests, build-image, smoke-toolchains), including new negative cases: a bun entry with a malformed or missing integrity pin is rejected by `parseExpected`.
- Full host suite on the branch: 7,258 tests, 7,152 passing. The 5 failures are the pre-existing environment set: CLI-03, escape/d-spike, escape/matrix and quotas-live reproduce identically on a pristine origin/main worktree under the same conditions, and E9 (enforce-default) failed only in the full-suite run under host load and passes standalone on this branch (11/11). `test:scripts` fail 0; typecheck, lint, check:docs, check:gates (export-usage 0 failing, live-evidence 0 failing) and check:breaking all exit 0.
- CI on PR #407: Verify (Node 22.x), Verify (Node 24.x), build-smoke, dependency audit, breaking-change marker and docs all green; Muse Code Review verdict 5/5 round 1 with 0 findings (driver score 5/5).

## Owed

1. Deploy: load the built image onto both podman storages (root default + the realm-podman serving storage — the 2026-12-17 version census found the then-current image missing from the serving storage once already), single-source the image pin at the new digest in the driver unit and the realm config, then prove: one low-stakes sandbox re-upped on the new image runs `bun --version` = 1.4.0 in-sandbox and files a fresh binding PASS. Existing sandboxes keep the image they were created from until their own re-up/refresh; nothing is force-cycled.
2. The remaining parity gaps (G1 broker allowlist derivation, G3–G12) belong to the Realm Baseline Sync programme (Waves 2–4), not this phase.

## Deploy outcome (2026-12-17, combined deploy run) - REVERTED

The prepared switch was taken with the SPE-51270 deploy: both pins (driver unit + realm config.json) set to the bun image digest sha256:6ae23ea9..., daemon + driver restarted together. RESULT: every sandbox create on the bun image failed OPENSHELL_START_FAILED in the OpenShell start phase - gateway-side healthy (CreateSandbox succeeded, supervisor connected, policy loaded), and the containers died seconds after start, repeatedly, across sessions. Bun itself is proven healthy unconfined (plain container: bun --version 1.4.0 at both paths, script executes). A stale Dec-5 compute-driver process found during diagnosis was killed; the failures persisted unchanged after its death (recorded correction: it was not the cause).

A/B verdict: pins rolled back to the previous image (sha256:c5030105...) on IDENTICAL daemon/driver code (eba62cae) - creates immediately succeeded and stayed active; estate restored 10/10. The bun image therefore cannot boot through the current OpenShell start path. The in-sandbox mechanism is UNDETERMINED from outside evidence (the sandbox's own logs die with it); leading hypothesis: the in-sandbox runner's toolchain probe invokes bun under the sandbox Landlock/seccomp profile, where bun's startup syscalls are not granted. G2 is closed in code + image and OPEN in deployment: bun remains absent in-sandbox until the start-path failure is diagnosed inside the confinement profile and fixed (Realm code/profile change, then re-pin). Full record: ~/workspace/programmes/realm-combined-deploy-2026-12-17.md.
