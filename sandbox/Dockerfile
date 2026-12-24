# sandbox/Dockerfile: builds the OpenShell sandbox runtime that the driver starts
# (phase 9.5).
#
# Build context: the repository root. All bases are pinned by digest and were
# verified on the build host. The runtime is built from the upstream OpenShell source
# at the commit named by OPENSHELL_REVISION.
# The runtime image carries only glibc, Node, the runtime binary, the
# AgentOS runner and probe, and the baked dev tools, and it has no network at run time.
# The runner and probe are
# compiled from source by the agentos-builder stage, and the resolver file is copied from
# sandbox/resolv.conf. No host build step is needed first.
#
# Build-time network use: the runtime-builder stage installs cmake from the Debian
# bookworm archive with apt, fetches the OpenShell source from
# https://github.com/NVIDIA/OpenShell at one commit, and downloads the crates named by
# that source's Cargo.lock from crates.io. The agentos-builder and runtime stages' npm ci
# download npm packages. The runtime stage also installs its pinned dev tools from the
# same bookworm archive with apt and fetches pnpm at PNPM_VERSION (checked against PNPM_SHA512) with corepack prepare,
# so both work offline at run time. The toolchain stages download the rust archive from
# static.rust-lang.org, the .NET SDK from builds.dotnet.microsoft.com, typescript from
# the npm registry and the bun binary from the npm registry (@oven/bun-linux-x64), each
# checked against a pinned checksum, and the runtime stage installs
# python3, php8.2-cli and elixir with apt. No stage copies compiled output, secrets or other
# host files: .dockerignore admits only the manifests, tsconfig files, the two AgentOS
# source files and sandbox/resolv.conf.
#
# Stages:
#   runtime-builder   Rust 1.95.0 on bookworm. Fetches OpenShell at OPENSHELL_REVISION and
#                     fails unless HEAD is that commit. Fails unless every Cargo.lock source
#                     is the crates.io registry. Builds openshell-sandbox with
#                     --locked --release. Fails unless its glibc needs are at most
#                     GLIBC_2.36 and its shared libraries are the glibc set, libgcc_s.so.1,
#                     and ld-linux-x86-64.so.2.
#   agentos-builder   Node on bookworm slim. Installs the locked dependencies with
#                     npm ci --ignore-scripts and compiles the AgentOS runner and probe
#                     with tsconfig.agentos.json. Prints the sha256 of both outputs.
#   runtime           Node on bookworm slim, with the runtime at
#                     /usr/local/lib/realm/openshell-sandbox, and the AgentOS
#                     runner and probe with the library under /usr/local/lib/realm.
#                     Also carries the baked dev tools (git, curl, jq, ripgrep,
#                     the ssh client and pnpm via corepack) and the /sandbox
#                     symlink to the baked home on the scratch volume. Runs as the unprivileged
#                     sandbox user (uid and gid 1001). Fails unless the four
#                     digest build arguments below match its contents. Also carries the
#                     polyglot toolchains of the run_code tool (typescript, python, rust,
#                     elixir, php, csharp) and its launcher /usr/local/lib/realm/run-code,
#                     plus the bun binary under /opt/bun (a baked dev tool, not a
#                     run_code language).
#   toolchain-fetch   Node on bookworm slim with curl and xz-utils: the download base of
#   rust-toolchain    the next two stages. They fetch rust and the .NET SDK, verify the
#   dotnet-toolchain  sha256 and sha512 build arguments and unpack to /opt/rust and
#                     /opt/dotnet.
#   typescript-toolchain
#                     npm pack of typescript, verified against TYPESCRIPT_INTEGRITY, then
#                     installed to /opt/typescript.
#   bun-toolchain     npm pack of @oven/bun-linux-x64, verified against BUN_INTEGRITY,
#                     then the bun binary installed to /opt/bun/bin/bun. Bun is a baked
#                     dev tool, not a run_code language: bound projects declare it as
#                     their runtime (engines / packageManager), so a sandbox exec finds
#                     it on PATH through the /usr/local/bin/bun symlink in the runtime
#                     stage.
#
# Build arguments:
#   RUNTIME_SHA256                 required. sha256 of the openshell-sandbox binary. The
#                                  runtime-builder stage prints it in the build log. Build
#                                  that stage once with --target runtime-builder to read it,
#                                  then pass it.
#   CARGO_LOCK_SHA256              required. sha256 of the upstream Cargo.lock, printed by
#                                  the runtime-builder lockfile gate.
#   AGENTOS_RUNNER_SHA256          required. sha256 of the compiled agentos-runner.js,
#   AGENTOS_PROBE_SHA256           required. and of agentos-probe.js, printed by the
#                                  agentos-builder stage (--target agentos-builder).
#   RUN_CODE_SHA256                required. sha256 of sandbox/run-code.
#   RUST_SHA256                    required. sha256 of the rust standalone installer
#                                  archive of RUST_VERSION.
#   DOTNET_SDK_SHA512              required. sha512 of the .NET SDK tarball of
#                                  DOTNET_SDK_VERSION.
#   TYPESCRIPT_INTEGRITY           required. npm dist.integrity of TYPESCRIPT_VERSION.
#   BUN_INTEGRITY                  required. npm dist.integrity of the
#                                  @oven/bun-linux-x64 tarball of BUN_VERSION.
#   RUST_VERSION, DOTNET_SDK_VERSION, TYPESCRIPT_VERSION, PYTHON_VERSION, PHP_VERSION,
#   ELIXIR_VERSION, BUN_VERSION    optional. Default to the pinned versions; they form
#                                  the io.realm.toolchains label, and the runtime stage
#                                  fails unless each toolchain reports its version.
#   OPENSHELL_REVISION             optional. Defaults to the pinned commit. It must be a full
#                                  40-character commit id; every stage takes the same value.
#   SOURCE_DATE_EPOCH              optional. Defaults to the pinned build time, the value of
#                                  determinism.sourceDateEpoch in the digests file. It labels
#                                  the image (io.realm.source-date-epoch).
#   DEBIAN_SNAPSHOT                optional. Defaults to the pinned snapshot.debian.org date, the value of
#                                  determinism.debianSnapshot in the digests file. Every apt-get
#                                  update reads that snapshot of bookworm and bookworm-security.
#   OPENSHELL_TAG                  optional. Only labels the image (io.realm.openshell.tag).
#                                  Defaults to the tag of the pinned commit.
#
# sandbox/expected-digests.json records the digests of the last verified build, and
# npm run check:image-digests compares a built image or directory with it.

ARG RUST_BASE=docker.io/library/rust@sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1
# Node v24.22.1 on Debian 12 (bookworm slim), linux/amd64 single-platform manifest digest,
# pinned 2026-10-25 (commit 497b63f). The index digest was not recorded.
ARG NODE_BASE=docker.io/library/node@sha256:2dd9a4f758e173b65fee15388f7706af6fb01ef50cf7a2c0538711d67a6981ae
# Pinned upstream commit: tag v0.1.5 (bdb956f2cd65a635f1294fccf1d138d263bf650f). The commit
# id was verified against the tag object with `git ls-remote https://github.com/NVIDIA/OpenShell`
# (the peeled refs/tags/v0.1.5^{} entry).
ARG OPENSHELL_REVISION=bdb956f2cd65a635f1294fccf1d138d263bf650f
# The release tag of that commit; it is only the io.realm.openshell.tag label.
ARG OPENSHELL_TAG=v0.1.5
# pnpm version baked into the runtime stage with corepack prepare. Pinned to
# the host pnpm (`pnpm --version` on the build host, 2026-12-14: 11.8.0) so
# a lockfile written inside the realm and one on the host agree.
ARG PNPM_VERSION=11.8.0
# The sha512 of that exact pnpm tarball as the npm registry publishes it (`npm view pnpm@11.8.0 dist.integrity`, base64
# decoded to hex, 2026-12-19). corepack prepare checks the downloaded tarball against it, so the pnpm a build installs is
# content-addressed, not just version-pinned. Bump it together with PNPM_VERSION.
ARG PNPM_SHA512=c1f5e7c4cb241c8f174b743851d82f42b802324afc8b0f116b96adb15aa06664948dde36960a3ba1079ba5b4b29dd0140135b94b5b5f5263592249d68e555f26
# The pinned build time, in epoch seconds (2026-12-19T00:00:00Z). scripts/image/build-image.mjs
# passes it to podman as --timestamp and as this build argument, from the determinism section
# of sandbox/expected-digests.json; npm run check:image-determinism fails when the two differ.
# No step reads the clock for anything that reaches the image.
ARG SOURCE_DATE_EPOCH=1797638400
# The Debian snapshot archive date every apt-get update reads (suites bookworm and
# bookworm-security). apt sources are replaced by the two snapshot.debian.org lines in each RUN that
# updates, so every exact apt version pin below stays resolvable and the packages' own
# dependencies resolve as of that date. scripts/image/build-image.mjs passes it from
# determinism.debianSnapshot in sandbox/expected-digests.json; npm run check:image-determinism
# fails when the two differ.
ARG DEBIAN_SNAPSHOT=20261216T000000Z
# Polyglot toolchains for the run_code tool (query-verified 2026-12-16). Versions have
# defaults; the checksum arguments below have none and are required (they come from
# sandbox/expected-digests.json through scripts/image/build-image.mjs).
# RUST_VERSION is the user-facing rustc (compile-check only), not the RUST_BASE image
# that builds the OpenShell runtime above. PYTHON_VERSION, PHP_VERSION and
# ELIXIR_VERSION name the upstream version of the pinned bookworm apt packages in the
# runtime stage; the runtime stage fails unless the installed program reports it.
ARG RUST_VERSION=1.98.1
ARG DOTNET_SDK_VERSION=10.0.405
ARG TYPESCRIPT_VERSION=5.9.3
ARG PYTHON_VERSION=3.11.2
ARG PHP_VERSION=8.2.36
ARG ELIXIR_VERSION=1.14.0
# Bun, baked as a dev tool (not a run_code language). Pinned to the host bun
# (`bun --version` on the build host, 2026-12-17: 1.4.0) so a lockfile written
# inside the realm and one on the host agree; claude-ultrathink declares
# engines bun >=1.2 and agent-substrate pins packageManager bun@1.4.0.
ARG BUN_VERSION=1.4.0

# runtime-builder: the OpenShell sandbox runtime (package openshell-sandbox, from
# workspace crate crates/openshell-sandbox).
#
# Base digest: docker.io/library/rust:1.95.0-bookworm. Resolved on 2026-10-26 with
# `docker buildx imagetools inspect docker.io/library/rust:1.95.0-bookworm`, which
# reports the OCI image index sha256:6258907abe69656e41cd992e0b705cdcfabcbbe3db374f92ed2d47121282d4a1.
# The 1.95-bookworm tag reports the same index digest. Its linux/amd64 child is
# sha256:4c2fd73ef19c5ef9d54bee03b06b2839a392604fbfcd578ed948b71b37c1d7fb. The toolchain
# is 1.95.0, the channel named by the upstream rust-toolchain.toml at the pinned commit.
# The base is bookworm, glibc 2.36, so a binary that needs a newer glibc cannot link here.
FROM ${RUST_BASE} AS runtime-builder
ARG OPENSHELL_REVISION
ARG DEBIAN_SNAPSHOT
# Select the installed 1.95.0 toolchain by name. rustup then ignores the upstream
# rust-toolchain.toml, so it does not download the components that file lists
# (rustfmt, rust-src, rust-analyzer). The build needs only rustc, cargo and std.
ENV RUSTUP_TOOLCHAIN=1.95.0
# git and ca-certificates come from the pinned base image (git 1:2.39.5-0+deb12u3,
# ca-certificates 20230311+deb12u1), so only cmake is installed. cmake is pinned to the
# version the DEBIAN_SNAPSHOT archive offers; its dependencies resolve from that same snapshot.
RUN set -eu; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
        > /etc/apt/sources.list; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends cmake=3.25.1-1; \
    rm -rf /var/lib/apt/lists/*
# Revision gate: fetch exactly one commit at depth 1, check it out detached, and fail
# unless HEAD equals OPENSHELL_REVISION. The upstream rust-toolchain.toml channel must
# match the toolchain in this image. The .git directory is removed afterwards, so the
# build sees the same tree that a Docker build of the upstream repository sees.
RUN set -eu; \
    if ! printf '%s' "${OPENSHELL_REVISION}" | grep -Eq '^[0-9a-f]{40}$'; then \
        echo "openshell-sandbox: OPENSHELL_REVISION must be a full 40-character commit id" >&2; \
        exit 1; \
    fi; \
    git init -q /src/openshell; \
    cd /src/openshell; \
    git remote add origin https://github.com/NVIDIA/OpenShell; \
    git fetch -q --depth 1 origin "${OPENSHELL_REVISION}"; \
    git checkout -q --detach FETCH_HEAD; \
    actual="$(git rev-parse HEAD)"; \
    if [ "$actual" != "${OPENSHELL_REVISION}" ]; then \
        echo "openshell-sandbox: HEAD $actual does not match OPENSHELL_REVISION" >&2; \
        exit 1; \
    fi; \
    channel="$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)"; \
    if [ "$channel" != "1.95.0" ]; then \
        echo "openshell-sandbox: upstream toolchain is $channel, the image has 1.95.0" >&2; \
        exit 1; \
    fi; \
    rustc --version | grep -q '^rustc 1\.95\.0 '; \
    rm -rf .git
# Lockfile gate. The build must resolve every crate from the crates.io registry. A
# `source = "git+` entry in Cargo.lock would fetch a crate from an unpinned git remote,
# so the build fails if one exists. The sha256 of Cargo.lock is printed for
# CARGO_LOCK_SHA256.
RUN set -eu; \
    lock=/src/openshell/Cargo.lock; \
    if [ ! -f "$lock" ]; then \
        echo "openshell-sandbox: Cargo.lock is missing from the fetched source" >&2; \
        exit 1; \
    fi; \
    if grep -q '^source = "git+' "$lock"; then \
        echo "openshell-sandbox: Cargo.lock names a git source, which this build does not allow:" >&2; \
        grep '^source = "git+' "$lock" | sort -u >&2; \
        exit 1; \
    fi; \
    sha256sum "$lock"
# Build. The source's own Cargo.lock is used, and --locked makes cargo fail if it
# would change. The sha256 of the binary is printed for RUNTIME_SHA256.
RUN set -eu; \
    cd /src/openshell; \
    cargo build --locked --release -p openshell-sandbox; \
    sha256sum target/release/openshell-sandbox
# Registry-only gate. The lockfile gate above rejects git sources only. After the build, this
# step fails unless every `source =` line of Cargo.lock is exactly the crates.io registry
# source, so a path, sparse, alternate-registry or other source cannot pass. It is a
# separate step after the build so that the cached compile layer stays valid. The
# distinct offending values are printed.
RUN set -eu; \
    lock=/src/openshell/Cargo.lock; \
    allowed='source = "registry+https://github.com/rust-lang/crates.io-index"'; \
    offending="$(grep '^source = ' "$lock" | grep -vxF "$allowed" | sort -u || true)"; \
    if [ -n "$offending" ]; then \
        echo "openshell-sandbox: Cargo.lock names a source other than the crates.io registry:" >&2; \
        printf '%s\n' "$offending" >&2; \
        exit 1; \
    fi
# glibc gate. The binary must not need any GLIBC version newer than GLIBC_2.36, the
# glibc in this bookworm base. The highest version found is printed.
RUN set -eu; \
    bin=/src/openshell/target/release/openshell-sandbox; \
    readelf -W --version-info "$bin" > /tmp/runtime-versions.txt; \
    max="$(grep -o 'GLIBC_[0-9][0-9.]*' /tmp/runtime-versions.txt | sed 's/^GLIBC_//' | sort -uV | tail -n 1)"; \
    if [ -z "$max" ]; then \
        echo "openshell-sandbox: no GLIBC version needs found, the glibc gate cannot run" >&2; \
        exit 1; \
    fi; \
    echo "openshell-sandbox: highest GLIBC version needed: $max"; \
    if [ "$(printf '%s\n' "$max" 2.36 | sort -V | tail -n 1)" != "2.36" ]; then \
        echo "openshell-sandbox: needs GLIBC_$max, newer than GLIBC_2.36" >&2; \
        exit 1; \
    fi; \
    rm -f /tmp/runtime-versions.txt
# Dependency gate. The binary may need only the glibc set, libgcc_s.so.1, and the dynamic
# loader's own soname ld-linux-x86-64.so.2, and its program interpreter must be the x86-64
# glibc loader. The needed libraries are printed.
RUN set -eu; \
    bin=/src/openshell/target/release/openshell-sandbox; \
    interp="$(readelf -W -l "$bin" | sed -n 's/.*Requesting program interpreter: \(.*\)]/\1/p')"; \
    if [ "$interp" != "/lib64/ld-linux-x86-64.so.2" ]; then \
        echo "openshell-sandbox: unexpected program interpreter: $interp" >&2; \
        exit 1; \
    fi; \
    readelf -W -d "$bin" | sed -n 's/.*Shared library: \[\(.*\)\]$/\1/p' | sort -u > /tmp/runtime-needed.txt; \
    echo "openshell-sandbox: shared libraries needed: $(tr '\n' ' ' < /tmp/runtime-needed.txt)"; \
    unexpected=""; \
    while IFS= read -r lib; do \
        case "$lib" in \
            libc.so.6|libm.so.6|libdl.so.2|libpthread.so.0|librt.so.1|libresolv.so.2|libutil.so.1|libgcc_s.so.1|ld-linux-x86-64.so.2) ;; \
            *) unexpected="$unexpected $lib" ;; \
        esac; \
    done < /tmp/runtime-needed.txt; \
    if [ -n "$unexpected" ]; then \
        echo "openshell-sandbox: shared libraries outside the allowed set:$unexpected" >&2; \
        exit 1; \
    fi; \
    rm -f /tmp/runtime-needed.txt

# agentos-builder: compiles the AgentOS runner and probe from the repository's own source
# inside the build, so the image never takes compiled output from the host's dist
# directory. Only the manifests, tsconfig files and the two source files enter this stage
# (see .dockerignore). npm ci installs from package-lock.json, so the library types come
# from the locked version, and --ignore-scripts runs no package script. The sha256 of
# each output is printed for AGENTOS_RUNNER_SHA256 and AGENTOS_PROBE_SHA256.
FROM ${NODE_BASE} AS agentos-builder
WORKDIR /build
COPY package.json package-lock.json tsconfig.json tsconfig.agentos.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/runtime/agentos-runner.ts src/runtime/agentos-probe.ts src/runtime/
RUN set -eu; \
    ./node_modules/.bin/tsc -p tsconfig.agentos.json; \
    sha256sum dist/src/runtime/agentos-runner.js dist/src/runtime/agentos-probe.js

# toolchain-fetch: the download tools of the three toolchain builder stages. Only the
# finished toolchain directories are copied into the runtime stage, so none of these
# packages, archives or caches reaches the image. Versions are the bookworm candidates
# the pinned base's archive offered on 2026-12-16.
FROM ${NODE_BASE} AS toolchain-fetch
ARG DEBIAN_SNAPSHOT
RUN set -eu; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
        > /etc/apt/sources.list; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends \
        curl=7.88.1-10+deb12u15 \
        ca-certificates=20250419~deb12u2 \
        xz-utils=5.4.1-1+deb12u2; \
    rm -rf /var/lib/apt/lists/*

# rust-toolchain: rustc, the x86_64 standard library and cargo from the standalone
# installer, under /opt/rust (Landlock grants execute under /opt only). The archive is
# verified against RUST_SHA256 before it is unpacked; a mismatch or a missing checksum
# fails the build. The sandbox runs rustc as a compile check only: it cannot execute a
# binary built in a writable mount, and no linker is installed.
FROM toolchain-fetch AS rust-toolchain
ARG RUST_VERSION
ARG RUST_SHA256
RUN set -eu; \
    if ! printf '%s' "${RUST_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then \
        echo "rust-toolchain: RUST_VERSION must be a release version such as 1.98.1" >&2; \
        exit 1; \
    fi; \
    if ! printf '%s' "${RUST_SHA256}" | grep -Eq '^[0-9a-f]{64}$'; then \
        echo "rust-toolchain: RUST_SHA256 build arg is required and must be a sha256 hex digest" >&2; \
        exit 1; \
    fi; \
    archive="rust-${RUST_VERSION}-x86_64-unknown-linux-gnu"; \
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "/tmp/${archive}.tar.xz" \
        "https://static.rust-lang.org/dist/${archive}.tar.xz"; \
    printf '%s  %s\n' "${RUST_SHA256}" "/tmp/${archive}.tar.xz" | sha256sum -c -; \
    tar -xJf "/tmp/${archive}.tar.xz" -C /tmp --no-same-owner; \
    "/tmp/${archive}/install.sh" --prefix=/opt/rust \
        --components=rustc,rust-std-x86_64-unknown-linux-gnu,cargo --disable-ldconfig; \
    chown -R 0:0 /opt/rust; \
    chmod -R go-w /opt/rust; \
    rm -rf "/tmp/${archive}" "/tmp/${archive}.tar.xz"

# dotnet-toolchain: the .NET SDK under /opt/dotnet, verified against DOTNET_SDK_SHA512
# before it is unpacked.
FROM toolchain-fetch AS dotnet-toolchain
ARG DOTNET_SDK_VERSION
ARG DOTNET_SDK_SHA512
RUN set -eu; \
    if ! printf '%s' "${DOTNET_SDK_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then \
        echo "dotnet-toolchain: DOTNET_SDK_VERSION must be a release version such as 10.0.405" >&2; \
        exit 1; \
    fi; \
    if ! printf '%s' "${DOTNET_SDK_SHA512}" | grep -Eq '^[0-9a-f]{128}$'; then \
        echo "dotnet-toolchain: DOTNET_SDK_SHA512 build arg is required and must be a sha512 hex digest" >&2; \
        exit 1; \
    fi; \
    archive="dotnet-sdk-${DOTNET_SDK_VERSION}-linux-x64.tar.gz"; \
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "/tmp/${archive}" \
        "https://builds.dotnet.microsoft.com/dotnet/Sdk/${DOTNET_SDK_VERSION}/${archive}"; \
    printf '%s  %s\n' "${DOTNET_SDK_SHA512}" "/tmp/${archive}" | sha512sum -c -; \
    mkdir -p /opt/dotnet; \
    tar -xzf "/tmp/${archive}" -C /opt/dotnet --no-same-owner; \
    chown -R 0:0 /opt/dotnet; \
    chmod -R go-w /opt/dotnet; \
    rm -f "/tmp/${archive}"

# typescript-toolchain: the tsc compiler under /opt/typescript. The tarball is fetched
# with npm pack, its sha512 is checked against TYPESCRIPT_INTEGRITY (the registry's
# dist.integrity of that version), and only then installed from the local file with no
# lifecycle script. run_code runs .ts files with node's own type stripping, so tsc is
# there for the user, not for the launcher.
FROM ${NODE_BASE} AS typescript-toolchain
ARG TYPESCRIPT_VERSION
ARG TYPESCRIPT_INTEGRITY
RUN set -eu; \
    if ! printf '%s' "${TYPESCRIPT_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then \
        echo "typescript-toolchain: TYPESCRIPT_VERSION must be a release version such as 5.9.3" >&2; \
        exit 1; \
    fi; \
    if ! printf '%s' "${TYPESCRIPT_INTEGRITY}" | grep -Eq '^sha512-[A-Za-z0-9+/]{86}==$'; then \
        echo "typescript-toolchain: TYPESCRIPT_INTEGRITY build arg is required and must be an npm sha512 integrity" >&2; \
        exit 1; \
    fi; \
    cd /tmp; \
    npm pack "typescript@${TYPESCRIPT_VERSION}" --silent --no-audit --no-fund; \
    node -e 'const c=require("node:crypto"),fs=require("node:fs");const got="sha512-"+c.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");if(got!==process.argv[2]){console.error("typescript-toolchain: tarball integrity mismatch");process.exit(1)}' \
        "/tmp/typescript-${TYPESCRIPT_VERSION}.tgz" "${TYPESCRIPT_INTEGRITY}"; \
    npm install -g --prefix /opt/typescript --ignore-scripts --no-audit --no-fund \
        "/tmp/typescript-${TYPESCRIPT_VERSION}.tgz"; \
    npm cache clean --force; \
    chown -R 0:0 /opt/typescript; \
    chmod -R go-w /opt/typescript; \
    rm -f "/tmp/typescript-${TYPESCRIPT_VERSION}.tgz"

# bun-toolchain: the bun binary under /opt/bun/bin. The tarball is the official
# @oven/bun-linux-x64 npm package of BUN_VERSION (the glibc linux/x64 build), fetched
# with npm pack and checked against BUN_INTEGRITY (the registry's dist.integrity of
# that version) before anything is unpacked, in the typescript-toolchain pattern.
# The package holds exactly one payload file, bin/bun; only it is installed, root-owned
# and not writable by others, and no lifecycle script runs.
FROM ${NODE_BASE} AS bun-toolchain
ARG BUN_VERSION
ARG BUN_INTEGRITY
RUN set -eu; \
    if ! printf '%s' "${BUN_VERSION}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then \
        echo "bun-toolchain: BUN_VERSION must be a release version such as 1.4.0" >&2; \
        exit 1; \
    fi; \
    if ! printf '%s' "${BUN_INTEGRITY}" | grep -Eq '^sha512-[A-Za-z0-9+/]{86}==$'; then \
        echo "bun-toolchain: BUN_INTEGRITY build arg is required and must be an npm sha512 integrity" >&2; \
        exit 1; \
    fi; \
    cd /tmp; \
    npm pack "@oven/bun-linux-x64@${BUN_VERSION}" --silent --no-audit --no-fund; \
    node -e 'const c=require("node:crypto"),fs=require("node:fs");const got="sha512-"+c.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");if(got!==process.argv[2]){console.error("bun-toolchain: tarball integrity mismatch");process.exit(1)}' \
        "/tmp/oven-bun-linux-x64-${BUN_VERSION}.tgz" "${BUN_INTEGRITY}"; \
    mkdir -p /opt/bun/bin; \
    tar -xzf "/tmp/oven-bun-linux-x64-${BUN_VERSION}.tgz" -C /tmp "package/bin/bun"; \
    install -m 0555 -o 0 -g 0 "/tmp/package/bin/bun" /opt/bun/bin/bun; \
    if [ "$(/opt/bun/bin/bun --version)" != "${BUN_VERSION}" ]; then \
        echo "bun-toolchain: bun reports a version other than ${BUN_VERSION}" >&2; \
        exit 1; \
    fi; \
    rm -rf "/tmp/package" "/tmp/oven-bun-linux-x64-${BUN_VERSION}.tgz"

FROM ${NODE_BASE} AS runtime
ARG DEBIAN_SNAPSHOT
ARG RUNTIME_SHA256
ARG CARGO_LOCK_SHA256
ARG AGENTOS_RUNNER_SHA256
ARG AGENTOS_PROBE_SHA256
ARG OPENSHELL_REVISION
ARG OPENSHELL_TAG
ARG PNPM_VERSION
ARG PNPM_SHA512
ARG RUN_CODE_SHA256
ARG RUST_VERSION
ARG DOTNET_SDK_VERSION
ARG TYPESCRIPT_VERSION
ARG PYTHON_VERSION
ARG PHP_VERSION
ARG ELIXIR_VERSION
ARG BUN_VERSION
ARG SOURCE_DATE_EPOCH
# Provenance labels. The image is built by this repository from the upstream OpenShell
# source, so the org.opencontainers.image labels describe the realm repository only
# (title and source). The upstream commit and tag are the io.realm.openshell labels,
# because naming them in image.revision or image.version would make a provenance tool
# attribute the realm repository to the upstream commit. image.licenses is not set: the
# image holds the AGPL realm code and the upstream OpenShell runtime, which have different
# licenses. The three io.realm digests are build arguments that the gates below
# verify against the real files, so a label never names a digest the image does not hold.
# sandbox/expected-digests.json records the same values for npm run check:image-digests.
LABEL org.opencontainers.image.title="realm-sandbox-runtime" \
      org.opencontainers.image.source="https://github.com/swcstudiospace/realm" \
      io.realm.openshell.revision="${OPENSHELL_REVISION}" \
      io.realm.openshell.tag="${OPENSHELL_TAG}" \
      io.realm.runtime.sha256="${RUNTIME_SHA256}" \
      io.realm.runtime.revision="${OPENSHELL_REVISION}" \
      io.realm.cargo-lock.sha256="${CARGO_LOCK_SHA256}" \
      io.realm.agentos.runner.sha256="${AGENTOS_RUNNER_SHA256}" \
      io.realm.agentos.probe.sha256="${AGENTOS_PROBE_SHA256}" \
      io.realm.run-code.sha256="${RUN_CODE_SHA256}" \
      io.realm.source-date-epoch="${SOURCE_DATE_EPOCH}" \
      io.realm.toolchains="typescript=${TYPESCRIPT_VERSION},python=${PYTHON_VERSION},rust=${RUST_VERSION},elixir=${ELIXIR_VERSION},php=${PHP_VERSION},csharp=${DOTNET_SDK_VERSION},bun=${BUN_VERSION}"
# The two apt RUNs of this stage also remove the apt and dpkg logs and the ldconfig cache: they
# record the build time and are not needed at run time, so two builds do not differ by them.
# Dev tools baked in (Phase 99) so a realm exec finds them with no install
# step at run time. Each version is the bookworm candidate the pinned base's
# archive offered when queried on 2026-12-14, in the runtime-builder style.
RUN set -eu; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
        > /etc/apt/sources.list; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends \
        git=1:2.39.5-0+deb12u3 \
        curl=7.88.1-10+deb12u15 \
        jq=1.6-2.1+deb12u3 \
        ripgrep=13.0.0-4+b2 \
        openssh-client=1:9.2p1-2+deb12u10 \
        ca-certificates=20250419~deb12u2; \
    rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/log/alternatives.log \
        /var/cache/ldconfig/aux-cache
# Unprivileged user for the workload. Its working root is /workspace, the
# writable bound root. The runtime forces HOME=/sandbox (boundary exec env
# is cleared to an allowlist; image ENV does not reach workloads), and the
# rootfs is read-only, so /sandbox is a symlink to /scratch/home on the
# writable scratch volume. Baked home state there (gitconfig, corepack
# cache) reaches the volume by podman volume copy-up on first mount
# (verified 2026-12-15). It has no login shell.
RUN set -eu; \
    groupadd --gid 1001 sandbox; \
    useradd --uid 1001 --gid 1001 --home-dir /workspace --no-create-home \
            --shell /usr/sbin/nologin sandbox; \
    install -d -o 1001 -g 1001 -m 0755 /workspace; \
    install -d -o 1001 -g 1001 -m 0755 /scratch/home; \
    ln -s /scratch/home /sandbox; \
    install -d -o root -g root -m 0755 /usr/local/lib/realm
# pnpm is prepared as the sandbox user, not as root, so its corepack cache
# lands in the baked home owned by uid 1001 and pnpm resolves offline at
# run time; preparing as root would cache it under /root, which a sandbox
# workload never reads. `corepack enable` (as root) puts the
# pnpm shim on PATH. git --global here writes the baked .gitconfig so the
# bound /workspace is trusted despite its different owner: the exact entry
# covers a repository at the bind root, and '*' covers repositories nested
# under it (git 2.39 matches no glob pattern for nested paths in
# safe.directory; verified against this image's git). The only
# foreign-owned tree reachable in the container is that bind.
RUN corepack enable
USER sandbox
RUN set -eu; \
    export HOME=/scratch/home; \
    corepack prepare "pnpm@${PNPM_VERSION}+sha512.${PNPM_SHA512}" --activate; \
    git config --global --add safe.directory /workspace; \
    git config --global --add safe.directory '*'; \
    pnpm --version >/dev/null; \
    corepack pnpm --version >/dev/null
USER root
# Polyglot toolchains for the run_code tool. Every writable mount of the sandbox is
# noexec and Landlock grants execute only under /usr, /bin, /lib, /lib64, /etc and /opt,
# so the interpreters come from apt (under /usr) and the Rust, .NET and TypeScript
# toolchains sit under /opt, root-owned and not writable by others. The boundary exec
# environment is an allowlist, so image ENV does not reach workloads: the launcher
# /usr/local/lib/realm/run-code sets PATH and the toolchain variables itself. One layer
# with the apt lists removed. Versions are the bookworm candidates of the pinned base's
# archive on 2026-12-16. No compiler or linker is installed: rust is compile-checked
# only (rustc --emit=metadata). elixir pulls the erlang runtime it needs through its own
# dependencies, and the explicit erlang pins keep that runtime at one version. libicu72,
# libssl3, zlib1g and libstdc++6 are the shared libraries .NET and rustc load.
RUN set -eu; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; \
    printf '%s\n' \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
        "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
        > /etc/apt/sources.list; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends \
        python3=3.11.2-1+b1 \
        php8.2-cli=8.2.36-1~deb12u1 \
        elixir=1.14.0.dfsg-2 \
        erlang-base=1:25.2.3+dfsg-1+deb12u4 \
        erlang-crypto=1:25.2.3+dfsg-1+deb12u4 \
        libicu72=72.1-3+deb12u1 \
        libssl3=3.0.22-1~deb12u2 \
        zlib1g=1:1.2.13.dfsg-1+deb12u1 \
        libstdc++6=12.2.0-14+deb12u1; \
    rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/log/alternatives.log \
        /var/cache/ldconfig/aux-cache
COPY --from=rust-toolchain /opt/rust /opt/rust
COPY --from=dotnet-toolchain /opt/dotnet /opt/dotnet
COPY --from=typescript-toolchain /opt/typescript /opt/typescript
COPY --from=bun-toolchain /opt/bun /opt/bun
# Bun on the default PATH: /opt is Landlock-executable but not on the PATH a workload
# starts with, so the symlink in /usr/local/bin (where node and npm live) is how a
# sandbox exec finds `bun` with no install step.
RUN ln -s /opt/bun/bin/bun /usr/local/bin/bun
# The launcher is root-owned and read-only, so the image digest covers it.
COPY --chown=0:0 --chmod=0555 sandbox/run-code /usr/local/lib/realm/run-code
# Fail closed: RUN_CODE_SHA256 must be supplied and must match the launcher, and every
# toolchain must report the version that the io.realm.toolchains label names. rustc
# compiles one file to metadata, which proves it runs with no linker. HOME and the .NET
# state stay under one scratch directory that is removed again.
RUN set -eu; \
    if ! printf '%s' "${RUN_CODE_SHA256}" | grep -Eq '^[0-9a-f]{64}$'; then \
        echo "run-code: RUN_CODE_SHA256 build arg is required and must be a sha256 hex digest" >&2; \
        exit 1; \
    fi; \
    printf '%s  %s\n' "${RUN_CODE_SHA256}" /usr/local/lib/realm/run-code | sha256sum -c -; \
    gate="$(mktemp -d)"; \
    export HOME="$gate" DOTNET_CLI_HOME="$gate/dotnet" DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1 \
        DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 DOTNET_GENERATE_ASPNET_CERTIFICATE=false; \
    check() { \
        if [ "$2" != "$3" ]; then \
            echo "toolchains: $1 reports '$3', expected '$2'" >&2; \
            exit 1; \
        fi; \
    }; \
    check python "Python ${PYTHON_VERSION}" "$(/usr/bin/python3 --version)"; \
    check php "${PHP_VERSION}" "$(/usr/bin/php -r 'echo PHP_VERSION;')"; \
    check elixir "${ELIXIR_VERSION}" "$(/usr/bin/elixir -e 'IO.write(System.version())')"; \
    check rust "rustc ${RUST_VERSION}" "$(/opt/rust/bin/rustc --version | cut -d' ' -f1,2)"; \
    check csharp "${DOTNET_SDK_VERSION}" "$(/opt/dotnet/dotnet --version)"; \
    check typescript "Version ${TYPESCRIPT_VERSION}" "$(/opt/typescript/bin/tsc --version)"; \
    check bun "${BUN_VERSION}" "$(/opt/bun/bin/bun --version)"; \
    check bun-path "${BUN_VERSION}" "$(/usr/local/bin/bun --version)"; \
    printf 'fn main() { let x: u32 = 1; println!("{x}"); }\n' > "$gate/main.rs"; \
    /opt/rust/bin/rustc --edition 2021 --crate-type bin --emit=metadata --out-dir "$gate" "$gate/main.rs"; \
    rm -rf "$gate"
# The baked home under /scratch/home reaches the session's scratch volume
# by podman volume copy-up on first mount (verified 2026-12-15); the
# /sandbox symlink (above) makes the runtime-forced HOME land there.
# The runtime is root-owned and executable by the sandbox user. The label
# io.realm.runtime.sha256 names the digest the runtime-builder stage printed.
COPY --from=runtime-builder --chown=0:0 --chmod=0555 \
     /src/openshell/target/release/openshell-sandbox /usr/local/lib/realm/openshell-sandbox
# Fail closed: RUNTIME_SHA256 must be supplied as a sha256 hex digest and must match the
# copied binary. Then
# ldd must resolve every shared library in this image. ldd only traces the loader on
# the binary built above, so it does not run the program. A GLIBC version that this
# image's glibc lacks is also reported as a "not found" line, so the check covers the
# runtime's glibc as well as its libraries.
RUN set -eu; \
    for name in RUNTIME_SHA256; do \
        eval "value=\${$name}"; \
        if ! printf '%s' "$value" | grep -Eq '^[0-9a-f]{64}$'; then \
            echo "openshell-sandbox: $name build arg is required and must be a sha256 hex digest" >&2; \
            exit 1; \
        fi; \
    done; \
    printf '%s  %s\n' "${RUNTIME_SHA256}" /usr/local/lib/realm/openshell-sandbox | sha256sum -c -; \
    ldd /usr/local/lib/realm/openshell-sandbox > /tmp/runtime-ldd.txt 2>&1 \
        || { cat /tmp/runtime-ldd.txt >&2; exit 1; }; \
    if grep -q 'not found' /tmp/runtime-ldd.txt; then \
        cat /tmp/runtime-ldd.txt >&2; \
        echo "openshell-sandbox: a shared library or GLIBC version is missing from the runtime image" >&2; \
        exit 1; \
    fi; \
    rm -f /tmp/runtime-ldd.txt
# AgentOS workload. The runner and probe sit under /usr because Landlock denies
# execution elsewhere, and the library sits beside them so Node resolves it from the
# file's own directory. The base is glibc: the library's sidecar ships only glibc
# builds, so an Alpine (musl) base cannot load it. The library tree is installed from
# the repository-root package.json and package-lock.json with npm ci, so the build
# context must be the repository root and must contain both manifests and
# sandbox/resolv.conf. The runner and probe are compiled by the agentos-builder stage,
# not taken from the host, so the host's dist directory never reaches the image.
WORKDIR /usr/local/lib/realm
COPY package.json package-lock.json /usr/local/lib/realm/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force
COPY --from=agentos-builder /build/dist/src/runtime/agentos-runner.js /build/dist/src/runtime/agentos-probe.js /usr/local/lib/realm/
# Fail closed: each supplied digest must be set and must match the file or lock that the
# image was built from. The Cargo.lock is read from the runtime-builder stage through a
# bind mount, so it is not stored in any layer of this image.
RUN --mount=type=bind,from=runtime-builder,source=/src/openshell/Cargo.lock,target=/tmp/Cargo.lock \
    set -eu; \
    for name in CARGO_LOCK_SHA256 AGENTOS_RUNNER_SHA256 AGENTOS_PROBE_SHA256; do \
        eval "value=\${$name}"; \
        if ! printf '%s' "$value" | grep -Eq '^[0-9a-f]{64}$'; then \
            echo "openshell-sandbox: $name build arg is required and must be a sha256 hex digest" >&2; \
            exit 1; \
        fi; \
    done; \
    printf '%s  %s\n' "${CARGO_LOCK_SHA256}" /tmp/Cargo.lock | sha256sum -c -; \
    printf '%s  %s\n' "${AGENTOS_RUNNER_SHA256}" /usr/local/lib/realm/agentos-runner.js | sha256sum -c -; \
    printf '%s  %s\n' "${AGENTOS_PROBE_SHA256}" /usr/local/lib/realm/agentos-probe.js | sha256sum -c -
# Sandbox resolver. The workload has no network, and the runtime's DNS relay at
# 127.0.0.53:53 mediates every name lookup, so the resolver file names only that relay.
# The image's own file named public resolvers, which names never resolved through. The
# file is copied after the last RUN because a build RUN step has its own resolv.conf,
# and it is root-owned and read-only, so the image digest covers it. The libpod create
# request sets use_image_resolve_conf so the container uses this file in every network mode.
COPY --chown=0:0 --chmod=0444 sandbox/resolv.conf /etc/resolv.conf
# Host-side git credential broker, the in-sandbox end (policy key gitCredentials, off by default). The helper is a
# dependency-free node script: `git-credential-realm get` asks the relay the daemon starts for a credential for one
# allowlisted host and repository, `store` and `erase` do nothing, and nothing is written to disk. The system gitconfig
# names it as the credential helper. Both files are root-owned and read-only, so the image digest covers them.
COPY --chown=0:0 --chmod=0555 sandbox/git-credential-realm.cjs /usr/local/bin/git-credential-realm
COPY --chown=0:0 --chmod=0444 sandbox/gitconfig /etc/gitconfig
# No HOME/GIT_CONFIG_GLOBAL/COREPACK_HOME env: the sandbox runtime clears
# the workload environment to an allowlist and forces HOME=/sandbox,
# which symlinks to /scratch/home (above) — git and corepack find their
# baked state through it, and writable state lands on the volume.
USER sandbox
WORKDIR /workspace
