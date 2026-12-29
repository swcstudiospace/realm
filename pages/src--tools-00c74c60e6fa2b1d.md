<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"ff47a3b99eb06864d32f7c9f8062aad884f36b67ce7888851d64fcbe4fc8a045","sourceSha":"59b9bd6d8ff248c81b5011e28e43e12ddb18480b","sources":["src/tools/dispatch.ts","src/tools/git-remote.ts","src/tools/git.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module dispatches validated tool calls to file, execution, checkpoint, knowledge, rollback, healing, and git handlers for a bound session.

## Interface

- `src/tools/dispatch.ts` exports `ToolDispatcher` with `call(raw, context?)`, `TOOL_CALL_TIMEOUT_MS`, `ToolDispatcherDeps`, `DispatcherController`, `CallLease`, `ToolOutcome`, `RefusalEnvelope`, `parseRefusal`, and result types including `StatusValue`, `CheckpointToolValue`, `CheckpointListValue`, and `RollbackToolValue`. `ToolDispatcher.call` branches in `#run` to every `ToolCall` variant; unmatched values return `SCHEMA_INVALID`.
- `src/tools/workspace.ts` exports `writeWorkspaceFile`, `readWorkspaceFile`, `listWorkspaceDir`, `editWorkspaceFile`, `planEdit`, `currentSha256`, `WorkspaceDeps`, and `WriteOutcome`. `src/tools/dispatch.ts` calls these for `read`, `write`, `edit`, and `list`, and also calls `planEdit` and `currentSha256` directly.
- `src/tools/git.ts` exports `executeGitCall`, `gitClassOf`, `GitRunner`, `GitRunOutcome`, `GitValue`, and `GitToolDeps`. `src/tools/dispatch.ts` calls `executeGitCall` for `git` and supplies its audit-pair callback.
- `src/tools/git-remote.ts` exports `parseGitRemote`, `isAllowlistedRemote`, and `hasControlCharacter`. `src/tools/git.ts` calls the first two to judge network-operation remotes.
- `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, called by both `src/tools/dispatch.ts` and `src/tools/git.ts`.

## Contracts

- `ToolDispatcher.call` runs `validate("tools", raw)` first. Schema failure returns a `refused` `ToolOutcome` with `tool: null`; context values for correlation ID, `upId`, graph ID, tenancy, and principal are each shape-checked and invalid values return `SCHEMA_INVALID` for the identified tool.
- `RealmError` failures inside `call` are converted to `refused` outcomes; non-`RealmError` exceptions are rethrown. A pre-admission `RealmError` writes no dispatcher audit line and instead calls the optional logger; failures after admission are recorded by a result audit line where the relevant handler writes one.
- Dispatcher-audited tools use `#audited`: admission is appended before execution, result after success or after a `RealmError`. If the admission append throws, execution does not run in that helper. `read`, `write`, and `list` are audited inside `src/tools/workspace.ts` instead.
- `exec` and `run_code` run `checkExecPolicy`, build/validate argv, wait out `connecting` up to `policy.toolQueueMs`, refuse non-`active` states via `execRefusalCode`, recheck the optional lease, then run under `withTimeout(..., TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")`. `retry` refuses `unbound` and `stopping` before admission and re-reads state inside its audited callback. Knowledge tools in `src/tools/dispatch.ts` do not check controller state.
- In `src/tools/workspace.ts`, writes check the mutation gate and `admitPath` before canonicalization, credential access, lock probe, budget check, pre-write capture, and `lockedWrite`. Edit planning requires a present, non-truncated, UTF-8 target containing `find` exactly once, and converts digest mismatch to `LOCK_CONFLICT`.
- In `src/tools/git.ts`, each op accepts only its listed fields. Non-read ops consult the mutation gate; network ops require an enabled `gitCredentials` policy, a non-detached current branch, exactly one origin URL, and `parseGitRemote` plus `isAllowlistedRemote` acceptance. A non-zero git exit is a `done` `GitValue`, not a refusal.
- `src/tools/git-remote.ts` returns `undefined` for non-HTTPS/SSH-shaped remotes and refuses loopback, private, link-local, documentation, multicast/reserved, and other enumerated non-public IPv4/IPv6 forms. `isAllowlistedRemote` treats host and repo allowlists as independent sets and requires both to be non-empty.

## Connections

- `src/tools/dispatch.ts` depends on `../contract/validate.js`, `../audit/log.js`, `../core/errors.js`, `../core/policy.js`, `../runtime/openshell.js`, `../runtime/session-execution.js`, `../rollback/*`, `../session/*`, `../knowledge/*`, `../budgets/gate.js`, and `../observe/*`.
- `src/tools/workspace.ts` depends on `../fs/canonicalize.js`, `../fs/credentials.js`, `../fs/read.js`, `../fs/list.js`, `../fs/write.js`, `../fs/locks.js`, and `../rollback/store.js` constants.
- `src/tools/git.ts` depends on `../contract/validate.js`, `../core/errors.js`, `../fs/credentials.js`, `../fs/root.js`, and the knowledge dataplane types. `src/tools/state-wait.ts` depends only on core event, error, and state types.

## Review notes

- Check that refusal ordering stays intact: schema before context checks and admission, exec-policy and argv construction before state admission, and mutation-gate or credential refusals before any audit line that would imply admission.
- Check that every new `ToolCall` variant gets a `#run` branch, a `ToolOutcome` variant, and an audit path, either through `#audited` or through `src/tools/workspace.ts`.
- Check changes to `src/tools/git-remote.ts` against both call sides: remote parsing and allowlist matching share host-length caps, IPv6 folding, percent-decoding rules, and non-public-range refusals.
- Check changes to timeout, lease, budget, dataplane, or runtime paths so `exec` still rechecks state and lease after any `connecting` wait and still caps output and audit summaries as the existing code does.

<!-- openwiki:generated -->

## Files

- `src/tools/dispatch.ts`
- `src/tools/git-remote.ts`
- `src/tools/git.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
