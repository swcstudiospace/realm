<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"2a9ef0eb3c0fd874eefa4063e763c2200a4977f560d3ebad92b66a64445fd763","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/tools/dispatch.ts","src/tools/git-remote.ts","src/tools/git.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase routes validated tool calls to file, sandbox, checkpoint, knowledge, rollback, heal, and git handlers while enforcing state, policy, and audit ordering.

## Interface

- `src/tools/dispatch.ts` exports `ToolDispatcher`, whose `call(raw, context?)` returns `ToolOutcome` (`done` with a per-tool value, or `refused` with `code`, `retryable`, and optional `causeCode`, `state`, `reason`); it also exports `TOOL_CALL_TIMEOUT_MS` (30,000), `parseRefusal`, `DispatcherController`, `CallLease`, `ToolDispatcherDeps`, `StatusValue`, `CheckpointToolValue`, `CheckpointListItem`, `CheckpointListValue`, and `RollbackToolValue`. `#run` dispatches on the single key of the validated `ToolCall` to `exec`, `run_code`, `read`, `write`, `edit`, `list`, `status`, `retry`, `checkpoint_create`, `checkpoint_restore`, `checkpoint_list`, `rollback`, `heal`, `skills_list`, `skills_read`, `lessons_search`, `lessons_read`, `kb_search`, and `git`; an unmatched value is refused `SCHEMA_INVALID` with `tool: null`. Rollback restores re-enter `call` via `dispatcherCall` in `#replayDeps`.
- `src/tools/workspace.ts` exports `writeWorkspaceFile`, `readWorkspaceFile`, `listWorkspaceDir`, `editWorkspaceFile`, `planEdit`, `currentSha256`, `WriteOutcome`, `WorkspaceDeps`, `AuditSink`, `PreWriteObservation`, and `PreWriteHook`, called by the dispatcher for `read`, `write`, `edit`, and `list`, and by `planEdit`/`#gatedWrite` internally.
- `src/tools/git.ts` exports `executeGitCall`, `gitClassOf` (`read`/`write`/`network`), `GitRunner`, `GitRunOutcome`, `GitValue`, `GitClass`, `GitController`, and `GitToolDeps`; the dispatcher calls `executeGitCall` for `git` and supplies the audit pair. `src/tools/git-remote.ts` exports `parseGitRemote`, `isAllowlistedRemote`, and `hasControlCharacter`, called by `executeGitCall`. `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, called by the dispatcher and `src/tools/git.ts`.

## Contracts

- In `src/tools/dispatch.ts`, `call` validates with `validate("tools", raw)` before reading the tool name; invalid `correlationId`, `upId`, `graphId`, `tenancy`, or `principal` context is refused `SCHEMA_INVALID` before dispatch. `RealmError`s become `refused` outcomes; non-`RealmError`s are rethrown. A `RealmError` raised before any audit line triggers `logger?.warn("tool.refused", ...)` when a logger is present and writes no audit line.
- `#audited` in `src/tools/dispatch.ts` and `audited` in `src/tools/workspace.ts` append an `admission` line before execution and a `result` line after; a `RealmError` from execution is recorded with its code and rethrown. File tools write their own pair through the injected `audit` sink; the dispatcher writes pairs for `exec`, `run_code`, `status`, `retry`, `edit`, checkpoint tools, `rollback`, `heal`, knowledge tools, and `git`.
- `exec`/`run_code` in `src/tools/dispatch.ts` run `checkExecPolicy` and `buildExecArgv` before admission, wait out `connecting` via `waitLeavingConnecting`, require state `active` (else `execRefusalCode`), recheck the lease, and wrap execution in `withTimeout(..., TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")`. `write` and `edit` wait out `connecting`; the mutation gate is enforced inside `src/tools/workspace.ts` and `#gatedWrite`. Knowledge tools are dispatched without a state check in the shown code. `retry` refuses `unbound` (`REALM_UNBOUND`) and `stopping` (`REALM_STOPPING`) before admission and re-reads state inside the admitted window. `rollback` requires exactly one of `seq` or `correlationId`, resolving the latter to `record.seq - 1` and refusing unknown ids `ROLLBACK_REFUSED` and `seq <​= 0` records `SCHEMA_INVALID`.
- In `src/tools/workspace.ts`, `writeWorkspaceFile` checks the mutation gate, `admitPath`, canonicalizes via `writeTargetOf` (refusing `PATH_ESCAPE` when a new file has more than one missing segment), probes the lock (`precheckLock`), applies `checkWrite`, invokes the contained `preWrite` hook, then calls `lockedWrite`. `planEdit` refuses absent targets and non-unique `find` with `SCHEMA_INVALID`, truncated reads with `POLICY_DENIED`, and `ifMatchSha256` mismatch with `LOCK_CONFLICT`, passing the read digest to the write.
- In `src/tools/git.ts`, `fieldsOf` refuses fields outside the per-op allowlist with `SCHEMA_INVALID`; non-read ops require the mutation gate and state `active`; absent `runGit` refuses `POLICY_DENIED`. Network ops require `policy.gitCredentials.enabled`, a non-detached validated branch, exactly one `origin` URL, and `isAllowlistedRemote(parseGitRemote(url))`. `src/tools/git-remote.ts` returns `undefined`/`false` for non-https/ssh schemes, non-public IPv4 ranges, loopback, link-local, unique-local, IPv4-mapped, and NAT64/compatible embeddings of non-public addresses, malformed hosts, ports, userinfo, and path segments decoding to separators or `.`/`..`. Non-zero git exits are `done` values, not refusals; raw runner errors are converted to `POLICY_DENIED` in `executeGitCall`. Output is capped at 65,536 chars with stderr summary capped at 2,048.

## Connections

- `src/tools/dispatch.ts` depends on `../contract/validate.js`, `../audit/log.js`, `../core/policy.js`, `../core/errors.js`, `../core/timeout.js`, `../runtime/openshell.js`, `../runtime/session-execution.js`, `src/tools/workspace.ts`, `src/tools/git.ts`, `src/tools/state-wait.ts`, `../knowledge/local.js`, `../knowledge/substrate.js`, `../rollback/replay.js`, `../rollback/store.js`, `../session/checkpoint-lineage.js`, `../doctor/heal.js`, and optionally injected `budgets`, `dataplane`, and `runtime` gates.
- `src/tools/workspace.ts` depends on `../fs/canonicalize.js`, `../fs/credentials.js`, `../fs/read.js`, `../fs/list.js`, `../fs/write.js`, `../fs/locks.js`, and `../rollback/store.js` constants. `src/tools/git.ts` depends on `src/tools/git-remote.ts`, `src/tools/state-wait.ts`, `../fs/credentials.js`, and `../core/errors.js`. `src/tools/state-wait.ts` depends only on `../core/events.js`, `../core/errors.js`, and `../core/states.js`.

## Review notes

- Check stage ordering when dispatch changes: schema and context validation before admission, state/mutation checks before audit lines where the code places them, and no execution after a failed admission append.
- Check that new tools are added to `ToolOutcome`, `#run`, and the audit-pair ownership split, and that `parseRefusal` still rejects unknown codes and non-boolean `retryable`.
- In `src/tools/git-remote.ts`, verify any host, IPv6, port, or decoding change against both `parseGitRemote` and `isAllowlistedRemote`, including trailing-dot, percent-encoded, and embedded-IPv4 spellings.
- In `src/tools/git.ts`, verify new ops in `fieldsOf`, `gitClassOf`, and `localArgv` together, and that `assertPath` normalization precedes credential and `admitPath` checks.
- In `src/tools/workspace.ts`, verify lock probing, `ifMatchSha256` propagation, and pre-image capture still run in that order, and that audit facts carry digests and byte counts rather than content.

<!-- openwiki:generated -->

## Files

- `src/tools/dispatch.ts`
- `src/tools/git-remote.ts`
- `src/tools/git.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
