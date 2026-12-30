# Contributing to Realm

This guide covers local setup, the gates a change must pass, and the branch and pull request flow.

## Prerequisites

- Node.js 22.13.0 or later, as set in the `engines` field of `package.json`.
- npm.

## Setup

```sh
npm ci
```

## Gates

A change must pass every gate below before it is reviewed.

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | TypeScript types, which also writes `dist/` because some scripts import it, then the no-emit `checkJs` project over `scripts/` (`tsconfig.scripts.json`) |
| `npm run lint` | ESLint over the repository |
| `npm test` | Unit tests (`node:test`) |
| `npm run test:integration` | Integration tests; Podman-gated tests skip with a stated reason when the host lacks Podman 5.x |
| `npm run test:coverage` | Per-directory coverage (`src/fs`, `src/core`, `src/tools`) against the enforced floors in `scripts/check/coverage-floors.json` (floor(measured) minus 1, from CI runs of the gate leg): below a floor, or with a source no test loads, it exits 1; the table is printed even if the suite fails in that run. CI runs it on the Node 22.x leg only, where a failure fails the job and blocks the release |
| `npm run test:scripts` | Tests for the scripts under `scripts/` |
| `npm run check:docs` | Documentation checks |
| `npm run build` | Compile to `dist/` |
| `npm run check:gates` | Gate closure (TOOL-02): the exec gate modules' import closure reaches no forbidden module and no `child_process` (`scripts/check/gate-closure.mjs`); module-size ratchet: a src file over 1000 lines fails unless its entry in `scripts/check/module-size-allowlist.json` sets a ceiling at or above its line count (`scripts/check/module-size.mjs`), and CI refuses a raised ceiling without a dated waiver in `module-size-waivers.json`; export-usage gate: fails on a src export that only its own file or only test files use, unless `scripts/check/export-usage-allowlist.json` names it (`scripts/check/export-usage-gate.mjs`) |
| `npm run check:breaking` | Breaking-change marker guard (`scripts/check/breaking-change-guard.mjs`): reads the commits of `origin/main` to `HEAD` and the pull request fields given as flags or JSON, and reports a breaking change whose commit subjects or squash title lack the `!` marker; it reports and exits 0 by default and fails only with `--enforce`; the `Breaking change guard` workflow runs it with `--enforce` on every pull request, and it is not part of `check:gates` |
| `npm run check:pack` | Pack smoke test: packs the package, installs the tarball into a throwaway consumer and loads the schemas and adapter manifests; run `npm run build` first |
| `npm audit --omit=dev --audit-level=high` | Dependency audit of production dependencies; CI runs it as the `audit` job and release waits for it. Needs the npm registry |
| `npm run check:mcp` | MCP smoke test: spawns the built `realm mcp` over stdio, drives one session in both protocol eras and checks the result shapes, the status call and each tool's `title` and annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) against a pinned table in both eras; run `npm run build` first |

## Property tests

Property tests use `fast-check` and live next to the example tests as `*.property.test.ts` (`test/fs/canonicalize.property.test.ts`, `test/core/policy.property.test.ts`); they run in `npm test` with everything else. They share `test/support/property.ts`, which runs each property for 200 inputs from one fixed seed, so a run is deterministic. A failure prints the seed, the shrunk counterexample and the replay path. To reproduce it, set `REALM_PROPERTY_SEED` to the printed seed and run the same file, for example `REALM_PROPERTY_SEED=123 node --test dist/test/fs/canonicalize.property.test.js` after `npm run build`. Set `REALM_PROPERTY_SEED=random` to explore with a fresh seed; the failure message names it. When a property finds a bug, fix it and keep the minimal counterexample as an ordinary example test.

## Mutation

A weekly scheduled mutation run (`node scripts/mutation/run.mjs`, `.github/workflows/mutation.yml`) is non-blocking and covers `src/fs`, `src/core/policy.ts` and `src/audit/redact.ts`; Stryker was not installed because research recorded a 188-package tree and an unproven fit with `node:test` on compiled output.

## Branches and pull requests

1. Create a feature branch from `main`.
2. Open a pull request into `main` and complete the pull request template.
3. CI must be green, including the `Breaking change guard` check. Editing the pull request title or ticking the Breaking change line re-runs only that check.
4. The Greptile review must reach 5/5 with no open comments. This is a process rule that the ship flow enforces; `main` has no branch protection.
5. A maintainer merges the change through the ship flow. A pull request whose commits are individually meaningful Conventional Commits lands with a merge commit, so the release notes list each commit. A single-commit or throwaway-commit pull request may be squash-merged with a Conventional Commit title, which becomes its one entry. A pull request with a breaking commit lands as a merge commit, or is squash-merged with a title that carries the `!` marker.

## Commit messages

Start each commit subject with a Conventional Commit type: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, or `security`. An optional scope in parentheses may follow the type. The changelog groups entries by these types. It leaves out commits scoped `planning`, which record GSD workflow artefacts, unless the subject carries `!`. Write a squash-merged pull request's title in the same form: it becomes the changelog entry. The marker for a breaking change is `!` after the type and scope (`feat(config)!: ...`) in the subject of each commit that makes the change and in the pull request title; tick the Breaking change line of the pull request template when the change is breaking.

## Planning directory

The `.planning/` directory is managed by the GSD workflow. Change it only through GSD commands, not by hand.

## Dependencies

Do not add an npm dependency without all three of the following in the pull request:

- a recorded justification for the dependency;
- a licence check;
- a maintenance check.

## Licence

Contributions are licensed under AGPL-3.0-only, the licence in [LICENSE](LICENSE).
