<!-- openwiki:v1 {"module":"scripts/image","sourcesHash":"c9073d420ae60d9cce7c98161c9e9020306b11e4e81e3ccb5c897bc05845c10f","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["scripts/image/build-desktop-image.mjs","scripts/image/build-image.mjs","scripts/image/build-plan.mjs","scripts/image/determinism-manifest.mjs","scripts/image/dockerfile-inputs.mjs","scripts/image/smoke-toolchains.mjs","scripts/image/verify-determinism.mjs"]} -->
# scripts/image

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module builds and checks the sandbox runtime and desktop proof images against committed digest files, and audits whether two builds were given and produced the same inputs.

## Interface

- `scripts/image/build-image.mjs` exports `parseArgs`, `buildArgs`, `DEFAULT_IO`, and `main(argv, io)`; its CLI entry runs `main(process.argv.slice(2))`. The same pattern in `scripts/image/build-desktop-image.mjs` exports `parseDesktopBuildArgs`, `desktopBuildArgs`, `DEFAULT_DESKTOP_IO`, and `main`.
- `scripts/image/build-plan.mjs` exports `DOCKERFILE`, `MINIMUM_PODMAN_MAJOR`, `parseDeterminism`, `normalisationFlags`, and `buildArgPairs`, shared by `scripts/image/build-image.mjs` and `scripts/image/determinism-manifest.mjs`.
- `scripts/image/dockerfile-inputs.mjs` exports `logicalLines`, `substitute`, and `parseDockerfile`, used only by `determinism-manifest.mjs` in the shown sources.
- `scripts/image/determinism-manifest.mjs` exports `MANIFEST_KIND`, `canonicalize`, `canonicalJson`, `digestOf`, `manifestDigestOf`, `formatFinding`, `analyse`, `parseArgs`, `DEFAULT_IO`, and `main`. `scripts/image/verify-determinism.mjs` imports `MANIFEST_KIND` and `manifestDigestOf` from it and exports `diffPaths`, `classify`, `compareManifests`, `compareInspects`, `formatFinding`, `DEFAULT_IO`, and `main`.
- `scripts/image/smoke-toolchains.mjs` exports nothing; its interface is the CLI `--tag <​ref> [--podman <​cmd>]` plus `--help`.

## Contracts

- Both image builders parse and validate the expected-digests file before checking that the resolved context is an existing directory (`statSync` failures count as missing), then invoke `io.build(podman, args, context)` with an argument array via `execFileSync`, then `io.verify`. Argument, read, parse, context, or build failures return `2`; verification findings return `1` after printing each formatted finding; empty findings print `ok` and return `0`. Verification throwables typed `*ImageNotFoundError`/`*ImageReadError` print their message and return `2`; others print a generic read failure and return `2`.
- `desktopBuildArgs` requires packages named `xrdp`, `xorgxrdp`, `xorg`, `xserver-xorg-core`, `x11-xserver-utils`, and `dbus-x11` in `expected.packages` and throws for any missing one. `build-plan.mjs:parseDeterminism` rejects non-JSON, a non-positive or unsafe `sourceDateEpoch`, a `debianSnapshot` not matching `^\d{8}T\d{6}Z$`, and `acceptedUnpinned` entries with empty `input`, blank `reason`, or duplicate `input`; the returned list is sorted by `input`.
- `determinism-manifest.mjs:analyse` emits findings for unpinned base images, apt installs without `=version`, corepack specs without a `+sha256.`/`+sha512.` hash, every remote `ADD`, and each `apt-get update` RUN lacking a `snapshot.debian.org/archive/` source in that same RUN. Dockerfile `SOURCE_DATE_EPOCH`/`DEBIAN_SNAPSHOT` defaults that differ from the digests file are findings, as are context files outside the context or absent, unpinned inputs not in `acceptedUnpinned`, and accepted inputs that match no raised unpinned input. `canonicalize` throws `TypeError` on `undefined`, functions, non-finite numbers, and other non-JSON types; `manifestDigestOf` excludes the `manifestDigest` field itself.
- `verify-determinism.mjs` requires exactly two positional arguments, rejects mixed kinds, and rejects a manifest whose stored digest does not recompute. Manifest comparison reports digest then per-path field diffs; inspect comparison reports layer-count, per-index layer, `Created`/`Architecture`/`Os`/`Config`/`History` field diffs, and only then an `image-id` diff if nothing else differed. Digests in its messages are shortened to 12 hex characters.
- `smoke-toolchains.mjs` requires `--tag` unless `--help`, rejects values starting with `-`, reads the `io.realm.toolchains` label, and fails per language on a malformed or missing label, a missing language entry, a container-reported version unequal to the label, or a missing `REALM_SMOKE_OK <​lang>` line.

## Connections

- Node built-ins only for effects: `node:child_process`, `node:fs`, `node:path`, `node:url`, `node:crypto`. Cross-module imports come from `scripts/check/verify-image-digests.mjs` and `scripts/check/verify-desktop-digests.mjs`, whose contents are not shown here.
- Defaults point at `sandbox/expected-digests.json`, `sandbox/Dockerfile`, `sandbox/expected-digests-desktop.json`, and `sandbox/Dockerfile.desktop` under the repository root derived from each script's own path. `smoke-toolchains.mjs` drives `podman image inspect` and `podman run --rm --network none` with 60s and 300s timeouts.

## Review notes

- Check that any new pinned input is added in both `buildArgPairs`/`desktopBuildArgs` and the corresponding verify path in the `scripts/check/` modules, or the build and post-build verification will disagree silently. Keep `build-plan.mjs` as the single source for flags and build args, since `determinism-manifest.mjs` records the same values.
- Preserve the `0`/`1`/`2` split: findings are `1`, all setup and execution failures are `2`. When changing argument parsers, note they differ — `build-image.mjs` steps by twos and rejects unknown flags by name, `build-desktop-image.mjs` and `determinism-manifest.mjs` advance one token at a time, and `determinism-manifest.mjs` forbids `--check` with `--out`.
- In `dockerfile-inputs.mjs`, review changes against the narrow grammar the code implements: `FROM`, `ARG`, `RUN`, `COPY`, and `ADD` after comment stripping and backslash joining, with glob sources and `--from` copies excluded from context files. New Dockerfile constructs outside that grammar will be silently unrecorded by `analyse`.
- For `smoke-toolchains.mjs`, keep the version line prefix `realm-version `, the marker strings, and the label format in sync; `checkLanguage` compares exact strings, and Rust intentionally checks `--emit=metadata` output rather than executing a binary.

<!-- openwiki:generated -->

## Files

- `scripts/image/build-desktop-image.mjs`
- `scripts/image/build-image.mjs`
- `scripts/image/build-plan.mjs`
- `scripts/image/determinism-manifest.mjs`
- `scripts/image/dockerfile-inputs.mjs`
- `scripts/image/smoke-toolchains.mjs`
- `scripts/image/verify-determinism.mjs`
