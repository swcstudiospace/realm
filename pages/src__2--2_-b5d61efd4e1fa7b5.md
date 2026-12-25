<!-- openwiki:v1 {"module":"src (2/2)","sourcesHash":"03429ad5326101257f3718fdddf70a836b67c698941c5f805be23c539f2ed5bf","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/knowledge/local.ts","src/knowledge/substrate.ts","src/machine/bounds.ts","src/machine/lifecycle.ts","src/machine/states.ts","src/realm/compose.ts","src/realm/heal-seams.ts","src/rollback/replay.ts","src/rollback/store.ts","src/status/machine-status.ts","src/status/types.ts","src/validate/machine-input.ts","src/validate/redact.ts","src/viewer/viewer.ts"]} -->
# src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements daemon-side knowledge lookup, machine and viewer state, rollback replay, input validation, and the composition root that wires a session handle.

## Interface

- `src/knowledge/local.ts` exports `resolveSkillDirs`, `listSkills`, `readSkill`, `searchLessons`, `readLesson`, `searchKb`, and the `SkillListItem`, `SkillsListValue`, `KnowledgeReadValue`, `KnowledgeSearchHit`, and `KnowledgeSearchValue` types.
- `src/knowledge/substrate.ts` exports `resolveSubstrateConfig` and `searchSubstrateLessons`, and the `SubstrateConfig` type.
- `src/machine/states.ts` exports `MACHINE_STATES`, `MACHINE_TRANSITIONS`, `isTransitionAllowed`, `isOrphanSource`, and `MachineState`; `src/machine/lifecycle.ts` exports `MachineLifecycle`, `MachineLifecycleOptions`, `MachineSnapshot`, and `ReapCallback`, and re-exports the state helpers; `src/machine/bounds.ts` re-exports `TEARDOWN_TIMEOUT_MS` and the teardown-stage constants from their owners.
- `src/status/types.ts` exports `DualHostStatus` and `StatusMachineState`; `src/status/machine-status.ts` exports `dualHostStatus`.
- `src/validate/machine-input.ts` exports `validateMachineInput` and `MachineInput`; `src/validate/redact.ts` exports `redactForLog`.
- `src/rollback/store.ts` exports `capturePreImage`, `readPreImage`, `readPreImageBytes`, `ROLLBACK_FILE_MAX_BYTES`, and `PreImageRecord`; `src/rollback/replay.ts` exports `planRollback`, `executeRollback`, `assertRollbackAuditVerified`, `ROLLBACK_EXECUTE_MAX_STEPS`, and the plan, step, receipt, and deps types.
- `src/viewer/viewer.ts` exports `createViewerSession`, `openSession`, `lockSession`, `unlockSession`, `status`, `ViewerSession`, and `ScreenshotState`.
- `src/realm/heal-seams.ts` exports `sessionHealSeams`; `src/realm/compose.ts` exports `createRealmHandle`, `RealmHandle`, and `CreateRealmHandleOptions`. Within the given sources, `createRealmHandle` constructs the `LifecycleController`, `CheckpointLedger`, and `ToolDispatcher`, passes `skillDirs` and `substrate` into the dispatcher, wires `sessionHealSeams` into its `heal` callback, and returns a handle whose `close()` stops the relay, cancels resolvers, detaches events, stops the ledger, and calls `controller.stop()`.

## Contracts

- `src/knowledge/local.ts`: names must match `SAFE_NAME`, otherwise `SCHEMA_INVALID` is thrown before a path is built; empty search queries also throw `SCHEMA_INVALID`. Named reads return `{status:"absent"}` for `ENOENT`/`ENOTDIR`, and throw `PATH_ESCAPE` for a symlink target, a non-regular file, or another open failure. Scans use lenient variants that skip entries that cannot be pinned. Caps are constants: 50 list entries, 64 KiB reads, 20 hits, 200-character excerpts, 4 KiB skill-head reads, 500-character descriptions, and 2,000 files per `kb_search` walk; the walk skips symlinks, dot directories, `.git`, and `node_modules`. `resolveSkillDirs` returns deduplicated absolute entries from `REALM_SKILL_DIRS` when that key is present, otherwise the three `HOME`-based defaults, otherwise `[]`.
- `src/knowledge/substrate.ts`: `resolveSubstrateConfig` returns `undefined` unless the URL parses, is `http:`/`https:`, has a loopback hostname, has no userinfo, a non-empty token is present, and `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER` is exactly `"1"`. `searchSubstrateLessons` throws `POLICY_DENIED` when unconfigured and `SCHEMA_INVALID` for a blank query; the exchange is two POSTs (`initialize`, then `tools/call` for `memory_search`) bounded by `withTimeout` and an `AbortController` at 5,000 ms by default, each response body capped at 256 KiB, hits capped at 20, names at 256 characters, and excerpts at 200 characters. HTTP 401/403 map to `REALM_NOT_ACTIVE` with cause `POLICY_DENIED`; timeouts map to cause `TOOL_TIMEOUT`; other unusable replies map to cause `MCP_INPUT_FAILED`.
- `src/machine/lifecycle.ts`: the constructor throws `SCHEMA_INVALID` for an empty machine id, a non-function `reap`, a non-positive-integer `startWindowMs`, or a non-function `now`. Every transition goes through the private `commit`, which throws `POLICY_DENIED` and changes nothing for an edge absent from `MACHINE_TRANSITIONS`. `markReady` and `assertReady` first move an expired `starting` instance to `failed-to-start` and record `REALM_NOT_ACTIVE`; `assertReady` throws `REALM_NOT_ACTIVE` in every non-`ready` state. `markStopped` throws `REALM_STOPPING` when elapsed stopping time exceeds `TEARDOWN_TIMEOUT_MS`, and runs the reap callback while still in `stopping`, committing `stopped` only afterwards; a throwing callback leaves the state in `stopping`. `reap()` throws `POLICY_DENIED` unless `isOrphanSource` accepts the current state. `src/machine/states.ts` defines exactly 10 edges, no self-transitions, and no outgoing edge from `stopped` or `orphaned-reaped`.
- `src/status/machine-status.ts`: `dualHostStatus` returns `machineState:"not-applicable"` when `realmActive` is false or `hostId` is `""` or `"unlabelled"`; otherwise it returns the snapshot state, or `"disabled"` for a null/undefined snapshot.
- `src/validate/machine-input.ts`: `validateMachineInput` never throws; any violation returns `{ok:false, code:"SCHEMA_INVALID"}`. It requires exactly the keys `image`, `workspace`, `stateDir`, `cpu`, `mem`; an image matching the digest pattern and not containing `desktop`; canonical absolute, non-credential `workspace` and `stateDir`; positive-integer `cpu` and `mem`; and optional caller-supplied ceilings. Success returns a frozen object.
- `src/validate/redact.ts`: `redactForLog` first passes the input through `redactValue`, then breadth-first collects only `host`, `kid`, `sessionId`, `tool`, and `refusalClass` (via alias lists), skipping subtrees under credential- or payload-named keys, flattening line breaks, substituting `unknown` for absent or non-scalar values, and always returning the single-line `host=… kid=… sessionId=… tool=… refusalClass=…` string.
- `src/rollback/store.ts`: session and correlation ids must match the safe patterns, otherwise `SCHEMA_INVALID`; a symlinked bytes file throws `ROLLBACK_STORE_FAILED`. A pre-image over 8 MiB is recorded `tooLarge`; stored bytes are evicted oldest-first past a 64 MiB per-session quota, keeping metadata with status `evicted`; a second capture for the same correlation id returns the first record.
- `src/rollback/replay.ts`: `planRollback` throws `SCHEMA_INVALID` for a non-integer or negative `toSeq`, and `ROLLBACK_REFUSED` for a broken chain, `toSeq >= headSeq`, an empty restorable range, or more than 100 steps; the first unrestorable record becomes `blockedAt` and later records become `pending`. `executeRollback` re-derives the plan and throws `ROLLBACK_REFUSED` on digest mismatch, then calls `assertRollbackAuditVerified`, which throws `SCHEMA_INVALID` on a broken audit chain or a covering anchor mismatch before any file is touched. Each step re-checks the file digest against the audited write; a mismatch, unreadable pre-image, or step failure stops execution and returns a receipt with `done`, `blockedAt`, and `pending` rather than throwing. Each restore step is bounded by a 60,000 ms timeout via `withTimeout`.
- `src/viewer/viewer.ts`: `createViewerSession` throws `SCHEMA_INVALID` unless the credential name is a non-empty member of `allowedNames`, any supplied session id is non-empty, and `lockTimeoutMs` is a positive integer (default 30,000). Sessions are frozen, start `Locked`, and transitions return new frozen sessions. `openSession` returns an `Unlocked` session unchanged, opens an untimed `Locked` session at once, and opens a timed `Locked` session only when the injected clock shows `lockTimeoutMs` elapsed since the recorded lock instant. `lockSession` on a `Locked` session is a no-op returning the same session; `unlockSession` throws `SCHEMA_INVALID` unless the session is `Locked`. `status` returns a frozen `{status, credentialName}`; `screenshot` returns an `unavailable` `REALM_NOT_ACTIVE` result when no closure was injected, and throws `SCHEMA_INVALID` for a malformed closure result.

## Connections

- `src/knowledge/local.ts` depends on `node:fs`, `node:path`, `makeRealmError` from `src/core/errors.ts`, and `errnoOf`/`PROC_FD_DIR` from `src/fs/canonicalize.ts`; directory traversal proceeds through `/proc/self/fd/<​fd>` paths built from pinned descriptors.
- `src/knowledge/substrate.ts` depends on `makeRealmError`/`RealmError`, `packageVersion`, `withTimeout`, the global `fetch`, and the hit types from `src/knowledge/local.ts`.
- `src/machine/lifecycle.ts` depends on `makeRealmError`, `TEARDOWN_TIMEOUT_MS` from `src/machine/bounds.ts`, and the state table; `src/machine/bounds.ts` re-exports from `src/lifecycle/bounds.ts` and `src/runtime/teardown-stages.ts`.
- `src/rollback/replay.ts` depends on the checkpoint chain, anchor verification, audit chain checking, canonicalization, credential checks, file digests, the lock table, and the pre-image store; `src/rollback/store.ts` depends only on `node:fs`, `node:crypto`, `node:path`, and `makeRealmError`.
- `src/realm/compose.ts` is the wiring point: it depends on the policy loader, workspace binding, session store, lifecycle controller, checkpoint ledger, budget gate and reporter, broker registry and relay, lease store, heal runner, and tool dispatcher.
- `src/status/machine-status.ts` and `src/viewer/viewer.ts` import `src/machine/lifecycle.ts` (and, for the viewer, `src/status/machine-status.ts` and `src/desktop/tools.ts`) as types only; the viewer's screenshot is supplied by a caller-injected closure.

## Review notes

- In `src/knowledge/local.ts`, check every new read or walk still opens through a pinned descriptor, pre-checks symlinks with `lstatSync` before the `O_NOFOLLOW` open, closes every descriptor on all paths, and routes named reads through the strict variant and scans through the lenient one; verify any new name or query input is validated before path construction.
- In `src/knowledge/substrate.ts`, check the token is placed only in the `authorization` header, that error construction never interpolates the URL, token, query, or response body, that the body cap is enforced while streaming (not after buffering), and that SSE and plain-JSON replies both reach `hitsOf` with `isError` and missing entries refused.
- In `src/machine/lifecycle.ts` and `src/machine/states.ts`, check any new state or edge is added to both the frozen table and the lifecycle methods together, that `commit` remains the only state mutation, that the reap callback still runs before the `stopped`/`orphaned-reaped` commit, and that timestamp fields are set only on the transitions that read them.
- In `src/rollback/replay.ts` and `src/rollback/store.ts`, check the digest is recomputed over the same canonical JSON shape, that `assertRollbackAuditVerified` still runs before the first mutation, that the per-step digest re-check and `ifMatchSha256` write remain paired, and that eviction keeps metadata while dropping bytes; check any new pre-image status is handled in both the planner's classification and `readPreImageBytes`.
- In `src/validate/redact.ts`, check new aliases do not shadow the canonical spelling's priority, that any new credential- or payload-named key is added to the skipped-subtree set (matched case-insensitively), and that output remains a single line containing only the five fields.
- In `src/viewer/viewer.ts`, check lock timestamps and the screenshot closure stay in the identity-keyed `WeakMap` rather than on the frozen session, that no clock source other than the injected argument is read, and that `status` and `screenshot` results still carry only the credential name and the image descriptor fields.
- In `src/realm/compose.ts`, check the controller and dispatcher still receive the same `LockTable` instance, that `close()` still runs its teardown steps in the shown order, and that optional handle fields (`budgets`, `broker`, `egress`) remain absent unless their enabling condition holds.

<!-- openwiki:generated -->

## Files

- `src/knowledge/local.ts`
- `src/knowledge/substrate.ts`
- `src/machine/bounds.ts`
- `src/machine/lifecycle.ts`
- `src/machine/states.ts`
- `src/realm/compose.ts`
- `src/realm/heal-seams.ts`
- `src/rollback/replay.ts`
- `src/rollback/store.ts`
- `src/status/machine-status.ts`
- `src/status/types.ts`
- `src/validate/machine-input.ts`
- `src/validate/redact.ts`
- `src/viewer/viewer.ts`
