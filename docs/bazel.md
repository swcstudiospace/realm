# Bazel

This repository builds and tests with [Bazel](https://bazel.build) 9.4.0. Bazel is additive. The existing
tooling (npm, the repository's own test scripts, the legacy CI) keeps working unchanged.

## Layout

| Path | Purpose |
| --- | --- |
| `.bazelversion` | The Bazel version. Bazelisk reads it, and CI does too. |
| `MODULE.bazel` | Module and dependency declarations (bzlmod). Versions are exact. |
| `MODULE.bazel.lock` | The resolved dependency graph. It is committed and CI checks it. |
| `.bazelrc` | Shared flags, plus the `ci` config. |
| `.bazelignore` | Directories Bazel never loads (`node_modules`, `dist`, the `site/` package). |
| `BUILD.bazel` | All targets (this is a single-package repository). |
| `bazel/` | Shared test scaffolding (smoke tests, suite runners). |
| `pnpm-lock.yaml` | Generated lockfile that exists only for the rules_js translation (see below). |
| `tsconfig.bazel.json`, `tsconfig.eslint.bazel.json` | The Bazel-only tsconfigs (see below). |

## Run locally

Install Bazelisk (`brew install bazelisk`, or the `@bazel/bazelisk` npm package). It fetches the version in
`.bazelversion`, then:

```sh
bazelisk build //...
bazelisk test //... --config=ci
```

Personal flags, such as a remote cache, go in `user.bazelrc` at the repository root. It is read when present
and must not be committed: it is gitignored, and the Bazel CI job fails if the checkout contains one.

## How the build is shaped

- **One `ts_project` (`//:ts`)** compiles the whole TypeScript tree (`src/` + `test/`) with the
  repository's own model — compile with `tsc`, then run `node --test` over the output. The compiled output
  lands under `dist/`, exactly as the repository's build lays it out, and the per-area test targets run
  over it. Non-TypeScript files ride along as data: this suite is a whole-tree suite — the tests read the
  repository tree itself at runtime (sources, docs, kit, adapters, sandbox and release assets, the scripts
  tree, `.github/workflows`), so the target's data set is the tree. `.planning`, the largest part of it, is a
  separate `//:planning_records` filegroup that only the `docs`, `integration` and scripts targets take.
- **The native Landlock launcher** is compiled from its C source by a `cc_binary` with the same flags the
  repository's own build uses (`cc -O2 -Wall -Wextra`, per `scripts/build/build-launcher.mjs`) and placed
  at the exact path the compiled code resolves: `dist/src/host/confinement/landlock-launch`.
- **Node** is the hermetic rules_nodejs toolchain at 22.22.1 (the `package.json` engines floor is
  >=22.13.0; 22.x is the primary CI matrix version). **TypeScript** is 6.0.3, the version the lockfile
  pins.
- **`tsconfig.bazel.json`** mirrors `tsconfig.json`, adding only the flags `ts_project` requires
  (`composite`, `declaration`). `eslint.config.js` is type-checked by `//:eslint_config` with
  `tsconfig.eslint.bazel.json`, which does not emit. It does not `extends` the base file: the `ts_project` validator resolves
  `extends` relative to the output tree, where the base file is not staged. Keep it in step with
  `tsconfig.json`. `package.json` is among the `ts_project` sources so `tsc` can read `"type": "module"`
  from it inside the compile action.

## The pnpm lockfile

`package-lock.json` is this repository's real lockfile; nothing about that changes. rules_js's Bzlmod npm
extension, however, requires a **pnpm** lockfile, so `pnpm-lock.yaml` is generated from
`package-lock.json` with `pnpm import` and committed for that translation only. Regenerate it whenever
`package-lock.json` changes:

```sh
pnpm import   # writes pnpm-lock.yaml from package-lock.json
```

`scripts/check/lockfile-integrity.mjs` (part of `npm run check:gates`) fails when the two lockfiles differ in
their `name@version` set or integrity values, when a `pnpm-lock.yaml` entry resolves by anything but
integrity, or when its `importers` or `snapshots` link a version that `package-lock.json` does not. It reads
only the YAML subset `pnpm import` writes, so comments and other sections fail too.

`pnpm-workspace.yaml` carries the one lifecycle-script approval the translation verifies
(`allowBuilds: { protobufjs: true }` — protobufjs is the only lockfile package with an install script).

## The suite runners

`bazel/run_area_tests.mjs` (per-area targets) and `bazel/run_scripts_tests.mjs` (`//:test_scripts`) share
`bazel/runfiles_bridge.mjs`, which bridges three measured mismatches between a Bazel runfiles tree and the
real checkout this suite expects, without changing any test:

1. It re-execs under the real Node binary when `process.execPath` is the rules_js launcher shim, and
   prepends a `node` shim directory to `PATH` — subprocesses that resolve `node` through `PATH` with a
   scrubbed environment (the ci.yml release steps build exactly such an environment) otherwise run the
   shim and die on its unbound `JS_BINARY__*` variables.
2. It runs the suite from a dereferenced, writable copy of the runfiles tree under `TEST_TMPDIR`:
   runfiles entries are read-only symlinks, and this suite writes into its tree and refuses any host path
   that passes through a symlink. Each run copies into a new directory and fails if any part of the copy
   fails. The copy and the shim directory are removed when the runner exits. `node_modules` stays a symlink; it is only read through module resolution.
3. It pins umask 022: the confinement tests trip the broker privacy check when state directories are
   group-writable (measured: `test/cli` is 504 pass / 9 fail under umask 0002, 513 pass / 0 fail under
   umask 022).

## Targets

| Target | What it runs |
| --- | --- |
| `//:bazel_smoke`, `//:node_smoke` | Baseline smoke tests (shell; Node version floor). |
| `//:eslint_config` | Type-check of `eslint.config.js`; `//:eslint_config_typecheck_test` runs it under `bazel test`. |
| `//:ts` | The whole-tree `tsc` compile (library target; the test targets consume it). |
| `//:test_<area>` (40 targets) | One `node --test` target per `test/<area>` directory, over the compiled output. All green at introduction. |
| `//:test_scripts` | The `scripts/**/*.test.mjs` suite. Baseline 639 pass / 0 fail; green at introduction. |

## Declared manual at introduction

- `//:test_integration` — the repository's own `test:integration` suite: it drives the live
  sandbox/containment stack (images, daemon, Landlock worlds), so it is not hermetic. Its Texas baseline
  with the plain runner was 531 pass / 3 fail (the escape/d-spike, escape/matrix and quotas-live cases
  need the live stack). The legacy CI keeps covering it; drop the tag when the baseline is green in a
  hermetic sandbox.

Not targeted: `site/` (its own package, lockfile and CI job; excluded in `.bazelignore`) and
`adapters/prime-agent` (no test target; its files ride along as data where the suite reads them).

A note on parallelism: a full `bazelisk test //...` runs all 44 test targets concurrently; on a loaded host,
individual timing-sensitive tests can fail on contention alone (observed once at introduction: one test
each in daemon, host and support, all green on the immediate re-run). The introduction receipt is the
full-run exit code with that re-run recorded.

## Add a target

1. Add the target to `BUILD.bazel` and load rules from their own module, for example
   `load("@aspect_rules_js//js:defs.bzl", "js_test")`.
2. If the rules need a new module, add `bazel_dep(name = ..., version = ...)` with an exact version to
   `MODULE.bazel`.
3. Run `bazel mod deps --lockfile_mode=update` (the committed `.bazelrc` otherwise refuses to rewrite it) and commit `MODULE.bazel.lock` with the change.
4. Run `bazel test //...` before you push.

## Lockfile policy

`.bazelrc` sets `--lockfile_mode=error`, so a build never rewrites the lockfile. CI runs
`bazel mod deps --lockfile_mode=update` and fails if `MODULE.bazel.lock` changes, which means the committed
lockfile is stale.

## CI

`.github/workflows/bazel.yml` runs on pull requests from this repository and on pushes to `main`. It checks
out with `persist-credentials: false`, sets up Bazel with a pinned `bazel-contrib/setup-bazel`, checks the
lockfile, then runs `bazel build //... --config=ci` and `bazel test //... --config=ci`, with actions pinned
to full commit SHAs. The existing `ci.yml` is unchanged.

## Status

Introduced in one change: the whole-tree compile, the native launcher, 40 per-area test targets, the
scripts suite target, the two smoke targets and the `eslint.config.js` type-check — 44 test targets in
`//...`, with `//:test_integration` the single declared-manual exclusion above.
