<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"aaadaf04048a7fa01604559a1c77d4e2e70899757185cf0e5a91961b7005bd6e","sourceSha":"5310ee6a7f0d5f165ba218a1ba00a077369042c7","sources":["src/tools/dispatch.ts","src/tools/git-remote.ts","src/tools/git.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part routes validated tool calls to file, execution, checkpoint, rollback, healing, knowledge, and git handlers, returning structured done or refused outcomes.

## Interface

- `src/tools/dispatch.ts` exports `ToolDispatcher`, `ToolDispatcherDeps`, `DispatcherController`, `ToolOutcome`, `CallLease`, `TOOL_CALL_TIMEOUT_MS`, `StatusValue`, `CheckpointToolValue`, `CheckpointListItem`, `CheckpointListValue`, `RollbackToolValue`, `RefusalEnvelope`, and `parseRefusal`. `ToolDispatcher.call(raw, context)` validates context, then `#run` branches on the single key of the validated `ToolCall` to private handlers.
- `src/tools/workspace.ts` exports `writeWorkspaceFile`, `readWorkspaceFile`, `listWorkspaceDir`, `editWorkspaceFile`, `planEdit`, `currentSha256`, `WorkspaceDeps`, `WriteOutcome`, `AuditSink`, `PreWriteObservation`, and `PreWriteHook`. The dispatcher calls these for `read`, `write`, `edit`, and `list`; `planEdit` also feeds the dataplane-gated write path.
- `src/tools/git.ts` exports `executeGitCall`, `gitClassOf`, `GitToolDeps`, `GitController`, `GitRunner`, `GitRunOutcome`, `GitValue`, and `GitClass`. The dispatcher calls `executeGitCall` with an `audited` callback that supplies its audit pair.
- `src/tools/git-remote.ts` exports `parseGitRemote`, `isAllowlistedRemote`, and `hasControlCharacter`; `src/tools/git.ts` calls the first two for network operations.
- `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, called by both `src/tools/dispatch.ts` and `src/tools/git.ts`. Rollback replay in `src/tools/dispatch.ts` calls `this.call` recursively for restore writes.

## Contracts

- `call` first runs `validate("tools", raw)`; failure returns `refused` with `tool: null`. Invalid `correlationId`, `upId`, `graphId`, `tenancy`, or `principal` shapes return `SCHEMA_INVALID` before dispatch. `RealmError`s become refused outcomes with catalogue `code`, `retryable`, `reason`, `state: "refused"`, and optional `causeCode`; non-`RealmError`s are rethrown.
- For `exec`/`run_code`, `checkExecPolicy` and `buildExecArgv` run before admission, `connecting` waits up to `policy.toolQueueMs`, non-`active` throws `execRefusalCode(state)`, the lease is rechecked, and execution is wrapped in `withTimeout(..., TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")`.
- Dispatcher-audited tools append an `admission` line before execution and a `result` line after; a `RealmError` from execution appends a result line carrying its code and is rethrown. Pre-admission refusals write no audit line and instead go to the optional `logger.warn("tool.refused", ...)`.
- In `src/tools/workspace.ts`, writes ask `mutationGate` before any audit line, then run `admitPath`, canonicalization, credential check, lock probe, byte-budget check, and the pre-write hook (whose throws are swallowed). `planEdit` requires an existing, non-truncated, valid-UTF-8 target containing `find` exactly once, else `SCHEMA_INVALID`/`POLICY_DENIED`; a mismatched `ifMatchSha256` is `LOCK_CONFLICT`.
- In `src/tools/git.ts`, `fieldsOf` rejects fields belonging to other ops, refs must match `REF_PATTERN`, paths are POSIX-normalized before credential and `admitPath` checks, and non-read ops require the mutation gate while all ops require state `active`. Network ops require `policy.gitCredentials.enabled`, a non-detached branch, exactly one origin URL, and `parseGitRemote` plus `isAllowlistedRemote` to pass, else `POLICY_DENIED`; a non-zero git exit is a `done` outcome, not a refusal.
- `src/tools/git-remote.ts` admits only `https`, `ssh`, `git+ssh`, `ssh+git`, and scp-like forms, requires the scheme-default port, and refuses control characters, password or malformed userinfo, non-canonical or non-public IPv4/IPv6 hosts, and repos not matching `owner/name`.

## Connections

- `src/tools/dispatch.ts` depends on `src/contract/validate.ts`, `src/audit/log.ts`, `src/core/errors.ts`, `src/core/policy.ts`, `src/runtime/openshell.ts`, `src/runtime/session-execution.ts`, `src/session/checkpoint-lineage.ts`, `src/rollback/replay.ts`, `src/doctor/heal.ts`, `src/knowledge/local.ts`, `src/knowledge/substrate.ts`, and optionally `BudgetGate`, `DataplaneGate`, and `DataplaneRuntime`.
- `src/tools/workspace.ts` depends on `src/fs/canonicalize.ts`, `src/fs/credentials.ts`, `src/fs/read.ts`, `src/fs/list.ts`, `src/fs/write.ts`, `src/fs/locks.ts`, and `src/rollback/store.ts` limits.
- `src/tools/git.ts` depends on `src/fs/credentials.ts`, `src/fs/root.ts`, `src/core/errors.ts`, and the injected host-side `GitRunner`; it constructs argv arrays only, with no shell form.

## Review notes

- Check any new tool adds a `ToolOutcome` variant, a `#run` branch, the correct state/mutation gating, and exactly one audit pair (or delegates it to `src/tools/workspace.ts`).
- Check refusal ordering: schema and policy checks before admission lines, with pre-admission refusals reaching only the logger.
- Check context validators (`isPrincipal`, `isTenancy`, `SAFE_GRAPH_ID`) stay exact-key and shape-strict, and that audit entries never receive parameter content beyond summaries, digests, paths, and byte counts.
- Check git changes keep argv construction centralized, keep remote-side and allowlist-side host parsing in agreement in `src/tools/git-remote.ts`, and keep every recorded path passing `assertPath` before diff, add, or commit runs.

<!-- openwiki:generated -->

## Files

- `src/tools/dispatch.ts`
- `src/tools/git-remote.ts`
- `src/tools/git.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
