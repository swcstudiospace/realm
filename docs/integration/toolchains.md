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
