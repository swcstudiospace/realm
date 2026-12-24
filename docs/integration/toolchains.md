# Polyglot toolchains and `run_code`

Realm's sandbox image carries six language toolchains, and the `run_code` tool runs a program in any of them through the same exec path as `exec`. Milestone v19.0, requirements V19-LANG and V19-RUNCODE. Owner decisions (HITL 2026-12-16): pinned modern versions, Rust compile-check only, one image.

## Versions

Every toolchain is pinned. Rust, .NET and TypeScript are fetched in builder stages and checked against a pinned checksum before they enter the image; Python, PHP and Elixir come from the pinned bookworm archive at exact package versions. `sandbox/expected-digests.json` records the artifact checksums and the launcher digest, and the image label `io.realm.toolchains` lists the versions. `npm run check:image-digests` compares a built image with both.

| Language | Image | Source | Machine used as the reference when the pins were chosen |
| --- | --- | --- | --- |
| TypeScript | `typescript` 5.9.3 (`tsc`), run with Node 24 type stripping | npm tarball, sha512 verified | `tsc` 5.9.3, Node 24.18 |
| Python | 3.11.2 | bookworm archive | 3.12.3 |
| Rust | 1.98.1 (`rustc`, `cargo`, `rust-std`) | static.rust-lang.org, sha256 verified | 1.98.1 |
| Elixir | 1.14.0 on Erlang/OTP 25.2 | bookworm archive | 1.14.0 on OTP 25 |
| PHP | 8.2.36 | bookworm archive | 8.4.23 |
| C# | .NET SDK 10.0.405 | Microsoft tarball, sha512 verified | 10.0.402 |

The image is Debian 12, so Python, PHP and Elixir follow bookworm rather than the newer reference machine; Rust, TypeScript, Elixir and the .NET major line match it. Bumping a pin is a change to the Dockerfile arguments and `expected-digests.json` together.

## Bun (baked dev tool, not a `run_code` language)

Bun 1.4.0 is baked into the image under `/opt/bun/bin/bun`, with `/usr/local/bin/bun` a symlink to it so a sandbox `exec` finds `bun` on PATH with no install step. It is pinned to the host's bun (1.4.0) and fetched as the official `@oven/bun-linux-x64` npm tarball, verified against the registry's `dist.integrity` recorded in `expected-digests.json` (`toolchains.bun`), in the same pattern as TypeScript; the `io.realm.toolchains` label names it as `bun=1.4.0`, and the runtime stage fails the build unless the binary reports that version. Bun is in the image because bound projects declare it as their runtime — claude-ultrathink declares `engines bun >=1.2` with a `bun.lock`, and agent-substrate pins `packageManager bun@1.4.0` — not because `run_code` runs it: the launcher's language set is unchanged.

## Where things live

Toolchains sit under `/usr` and `/opt` (`/opt/rust`, `/opt/dotnet`, `/opt/typescript`), root-owned and read-only. The Landlock policy grants execute only on `/usr`, `/bin`, `/lib`, `/lib64`, `/etc` and `/opt`, and the workload environment is an allowlist that does not carry the image's `ENV`, so the launcher sets `PATH` and every toolchain variable itself.

## The launcher

`/usr/local/lib/realm/run-code <language> (--code <text> | --file <path>) [-- <arg>...]`

- `language` is one of `typescript`, `python`, `rust`, `elixir`, `php`, `csharp`.
- `--file` is relative to `/workspace`. An absolute path or a `..` segment exits 64; a missing or unreadable file exits 66.
- The source is written to a private temporary directory that an exit trap removes. The exit code is the program's, or the compiler's.
- Nothing is fetched at run time. A C# program that references a NuGet package, or any program that needs a package index, fails offline unless the policy's `egressAllow` opens the registry.

## Rust is compile-checked, not run

Every writable mount (`/workspace`, `/scratch`, `/tmp`, `/run`) is `noexec`, and the Landlock policy grants execute nowhere writable, so a binary that `rustc` writes cannot run. `run_code` with `language: "rust"` compiles the program with `rustc --emit=metadata`, prints the diagnostics, exits with the compiler's status, and on success prints `rust: compiled OK; execution is unavailable in the noexec sandbox`. Running the output would need an exec-capable mount and a Landlock grant, which relaxes the containment invariant for every workload; that is a separate decision (not taken).

C# does run: `dotnet run` maps its assemblies without needing an executable mount. It was verified under a read-only root, noexec writable mounts, no network and no capabilities.

## The `run_code` tool

Parameters: `language` (the six above), exactly one of `code` (1 to 65536 characters) or `path` (workspace-relative, at most 4096), and optional `args` (at most 32 strings of at most 4096 characters). The dispatcher builds the launcher argv and runs it through the same policy check, state gating, audit pair, watchdog and timeout as `exec`. The result is the same outcome as `exec`.

- Capability: `exec.argv` (a token that grants `exec` argv grants `run_code`; a read-only profile holds neither).
- Audit: the line records the language and, for `code`, its byte length and sha256; for `path`, the path. The code text and the program arguments are never recorded.
- Surfaces: the dispatcher, the Omp plugin tool set and the MCP server list it with the same annotations as `exec` (destructive, open world).

Skills, lessons and the knowledge reader (`skills_list`, `skills_read`, `lessons_search`, `lessons_read`, `kb_search`, Phase 96) are separate, read-only, and unchanged.

## Deterministic builds

Realm 20 E17 makes the sandbox image build reproducible by construction and its determinism machine-checkable. The first half is checked in CI-style hermetic scripts; the second half (two real builds that produce equal layers) needs Podman and has not been proven.

### What is pinned

| Input | How it is pinned |
| --- | --- |
| Base images (`NODE_BASE`, `RUST_BASE`) | `@sha256` manifest digest in the Dockerfile `ARG` defaults |
| OpenShell source | one commit id (`OPENSHELL_REVISION`), checked against `HEAD`; `Cargo.lock` sha256 and the crates.io-only source gate |
| AgentOS runner and probe, `run-code`, the runtime binary | sha256 in `sandbox/expected-digests.json`, verified by the Dockerfile gates |
| Rust, .NET SDK, TypeScript, Bun | version plus sha256, sha512 or npm integrity in `expected-digests.json`, verified before use |
| npm dependencies | `package-lock.json` (`npm ci`; the lockfile integrity gate) |
| apt packages named in the Dockerfile | exact `name=version`, resolved from Debian snapshot archives: every `apt-get update` first replaces the apt sources with the `bookworm` and `bookworm-security` suites of `snapshot.debian.org` at `DEBIAN_SNAPSHOT`, so a pin stays resolvable after Debian rotates the package out of the live archive and the packages' own dependencies resolve as of that date |
| Debian snapshot date | `DEBIAN_SNAPSHOT`, pinned as `determinism.debianSnapshot` in `expected-digests.json` (20261216T000000Z) and as the Dockerfile `ARG` default; `build:image` passes it as a build argument, and the manifest digest changes with it |
| Build files (`COPY` sources from the build context) | their sha256 is recorded in the manifest |
| Build time | `SOURCE_DATE_EPOCH`, pinned as `determinism.sourceDateEpoch` in `expected-digests.json` (1797638400, 2026-12-19T00:00:00Z) and as the Dockerfile `ARG` default |

No input is accepted unpinned today (`determinism.acceptedUnpinned` is empty; the checker fails if an acceptance goes stale). The pnpm tarball that `corepack prepare` fetches is pinned by hash: the Dockerfile spec is `pnpm@${PNPM_VERSION}+sha512.${PNPM_SHA512}`, with the digest taken from the registry's published `dist.integrity` of that exact version; bump both arguments together. That the pinned spec installs under corepack in a real build has not been run (no build was made for this change). The apt dependencies are no longer an acceptance either: the checker judges every RUN that refreshes the apt lists (`apt-get update`, `apt update`) on its own, and fails (`unpinned apt-update:<stage>#<n>`) for any such RUN that does not point apt at a `snapshot.debian.org` archive in that same RUN, so a new stage with a live-archive update cannot hide behind the snapshot RUNs elsewhere. It also fails (`debian-snapshot DEBIAN_SNAPSHOT`) when the Dockerfile default and `determinism.debianSnapshot` disagree.

### Build normalisation

`npm run build:image` passes, from `scripts/image/build-plan.mjs`: `--timestamp <epoch>` (created time of the image), `--omit-history` (no build commands or times in the image history), `--identity-label=false` (no `io.buildah.version` label), `--no-cache` (every step runs, so a comparison is between builds and not one cached build with itself), `--format oci`, and `--build-arg SOURCE_DATE_EPOCH=<epoch>` and `--build-arg DEBIAN_SNAPSHOT=<id>`. The runtime stage's apt steps also remove the apt and dpkg logs and the ldconfig cache, which record the build time. The image labels carry no build host information. Podman 5.4 has no `--source-date-epoch` or `--rewrite-timestamp`; whether `--timestamp` also fixes the modification times inside layers is exactly what a two-build comparison shows, and it has not been run.

### Commands

Hermetic (no Podman, runs anywhere):

```sh
npm run check:image-determinism                     # audit the inputs; exit 1 names each unpinned input
node scripts/image/determinism-manifest.mjs --builder-version <podman version> --out build-a.manifest.json
node scripts/image/verify-determinism.mjs build-a.manifest.json build-b.manifest.json
```

The manifest (`determinism-manifest.mjs`) is canonical JSON: sorted keys, the Dockerfile digest, base images, build-file digests, artifact and toolchain pins, apt pins, build arguments, normalisation flags and builder version, and a `manifestDigest` over all of it. It is stable across runs and key order and changes when any input changes. `verify-determinism.mjs` recomputes each manifest's digest, compares the two, and names every changed field by path.

Real two-build comparison (needs rootless Podman 5.x and the network; not run in CI):

```sh
npm run build:image -- --tag localhost/realm-agentos:det-a
npm run build:image -- --tag localhost/realm-agentos:det-b
podman image inspect localhost/realm-agentos:det-a > det-a.inspect.json
podman image inspect localhost/realm-agentos:det-b > det-b.inspect.json
node scripts/image/verify-determinism.mjs det-a.inspect.json det-b.inspect.json
```

Exit 0 means identical layer digests and image configuration; exit 1 names each differing layer by index (and by build step when the image kept its history), and each differing configuration field.

### What is proven and what is not

Proven by the unit tests and `check:image-determinism`: the manifest is stable and input-sensitive; an unpinned base image, apt package, corepack spec or remote `ADD`, a missing build file, a Dockerfile epoch or Debian snapshot id that disagrees with the digests file, apt sources that are not a snapshot archive and a stale acceptance are each reported as a named finding; the comparison names the differing layer or field for unequal fixtures.

Not proven: that two real builds yield equal layer digests. The apt inputs are pinned by snapshot date, which fixes what apt can resolve, but whether two real builds install byte-equal layers still needs the two-build comparison with Podman, which has not been run. Equal manifests show two builds were given the same inputs, not that the builder produced the same bytes. The image is also not verified against `expected-digests.json` when a session binds: the configured `@sha256` image pin and the drift sentinel's image dimension are the only checks, so the claim that a named digest re-pulls to the same environment rests on registry content addressing alone; `npm run check:image-digests -- --image` is manual. Likely sources of residual differences until a real comparison is run are file modification times inside layers, and any step that embeds a time or a random id. No live reproducible build is claimed. Image builds, and any change to the live sandbox, are owner-only.

