<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"f427e04bee43bab32a143ad72a90920d7d8a82a742fceb5407fcae0d58b153ab","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/tools/dispatch.ts","src/tools/git.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/tools` is the dispatch and handler layer that validates, state-gates, audits, and executes every tool call against a bound workspace.

## Interface

- `src/tools/dispatch.ts` exports `ToolDispatcher`, whose `call(raw, context?)` returns a `ToolOutcome` (`done` with a tool-specific value, or `refused` with `code`, `retryable`, `state: "refused"`, `reason`, and optional `causeCode`); it also exports `TOOL_CALL_TIMEOUT_MS` (30,000), `ToolDispatcherDeps`, `DispatcherController`, `CallLease`, `StatusValue`, `CheckpointToolValue`, `CheckpointListItem`, `CheckpointListValue`, `RollbackToolValue`, `RefusalEnvelope`, and `parseRefusal`, which re-derives `reason` from the error catalogue and returns `null` for non-refusals, unknown codes, or malformed `retryable`/`causeCode`.
- The dispatcher routes by the single key of the validated call to private handlers for `exec`, `run_code`, `read`, `write`, `edit`, `list`, `status`, `retry`, `checkpoint_create`, `checkpoint_restore`, `checkpoint_list`, `rollback`, `heal`, `skills_list`, `skills_read`, `lessons_search`, `lessons_read`, `kb_search`, and `git`; an unmatched value is refused with `SCHEMA_INVALID` and `tool: null`.
- `src/tools/workspace.ts` exports `writeWorkspaceFile`, `readWorkspaceFile`, `listWorkspaceDir`, and `editWorkspaceFile` plus `WorkspaceDeps`, `WriteOutcome`, `AuditSink`, and the pre-write hook types; the dispatcher calls these for the file tools.
- `src/tools/git.ts` exports `executeGitCall`, `gitClassOf`, `GitRunner`, `GitRunOutcome`, `GitValue`, `GitClass`, `GitController`, and `GitToolDeps`; the dispatcher's `#git` calls `executeGitCall` and supplies the audit-pair callback.
- `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, called by the dispatcher and by `src/tools/git.ts`.

## Contracts

- `ToolDispatcher.call` validates the raw call first, then validates any supplied `correlationId`, `upId`, `graphId`, `tenancy`, and `principal`, refusing with `SCHEMA_INVALID` before running the tool; the tenancy and principal checks require exact key sets and pattern-matching string values. A thrown `RealmError` is converted to a `refused` outcome; any other error propagates. A `RealmError` raised before any audit line is written is reported through the optional `logger.warn("tool.refused", ...)` instead.
- In `#exec`, policy is checked and the argv is built before the state check and before admission; a `connecting` state is waited out for `policy.toolQueueMs`, any other non-`active` state throws the code from `execRefusalCode`, and the lease is rechecked after the wait. Execution is wrapped in `withTimeout(..., TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")`, and the runner deadline is the smaller of that bound minus 2,000 ms, the lease's remaining time, and any budget gate's exec limit.
- `#audited` writes the `admission` audit line before executing and the `result` line after; a `RealmError` from execution gets a result line carrying its code and is rethrown. Checkpoint and heal calls are routed through `#audited` without `TOOL_CALL_TIMEOUT_MS`. `onAuditLine` observer exceptions are swallowed in `#append`.
- `retry` refuses `unbound` (`REALM_UNBOUND`) and `stopping` (`REALM_STOPPING`) before admission and again inside the admitted window; only `error` triggers `controller.create`, also under `TOOL_CALL_TIMEOUT_MS`. `status` is audited but not gated.
- Rollback addressing requires exactly one of `seq` or `correlationId`; both or neither throws `SCHEMA_INVALID`, an unknown correlation id throws `ROLLBACK_REFUSED`, a record at `seq <​= 0` throws `SCHEMA_INVALID`, and a resolved id maps to `record.seq - 1`. A `dryRun: true` call returns the plan without executing.
- In `src/tools/workspace.ts`, a write runs the mutation gate, `admitPath`, canonicalization, credential check, lock probe, byte-budget check, and contained pre-write hook before its admission line; a lock held by another owner surfaces as `LOCK_CONFLICT` from the probe, and `lockedWrite` re-checks under the authoritative acquire. `editWorkspaceFile` refuses an absent target, a truncated read (over 1,048,576 bytes), non-round-tripping UTF-8, a mismatched `ifMatchSha256`, or a `find` occurring other than exactly once, then delegates to `writeWorkspaceFile` with the computed digest as `ifMatchSha256`. Read and list run no mutation gate here. In the local `audited` helper, only `RealmError`s from execution get a result line; other errors are rethrown without one.
- In `src/tools/git.ts`, each op accepts exactly its own fields, other keys throwing `SCHEMA_INVALID`; non-read ops run the mutation gate, a missing `runGit` throws `POLICY_DENIED`, and dangerous local config keys (credential helpers, `core.askpass`, `filter.*`, diff/gpg command keys, `submodule.*`, include paths, protocol allow keys, `core.bare=true`, off-root `core.worktree`, and network URL rewrites) throw `POLICY_DENIED` from a `config --local`/`--worktree` scan whose own non-zero exit is ignored. Network ops require enabled `gitCredentials` with the parsed origin host and repo allowlisted, refuse a detached HEAD, and cap output at 65,536 chars with stderr summary capped at 2,048. Ref names are validated against `REF_PATTERN` plus per-component checks; commit messages are capped at 4,096 chars. A non-zero git exit is a `done` value, not a refusal.
- `waitLeavingConnecting` resolves on the first `state.transition` out of `connecting` or on timeout, clearing its timer and unsubscribing either way; `execRefusalCode` maps `unbound`/`stopping`/`connecting`/`error` to `REALM_UNBOUND`/`REALM_STOPPING`/`REALM_NOT_ACTIVE`/`REALM_NOT_ACTIVE`.

## Connections

- `src/tools/dispatch.ts` depends on `src/contract/validate.ts` for schemas and params, `src/audit/log.ts` and `src/observe/ids.ts` for audit and correlation ids, `src/core/policy.ts` for `checkExecPolicy`, `src/runtime/openshell.ts` and `src/runtime/session-execution.ts` for exec, `src/rollback/replay.ts` and `src/rollback/store.ts` for rollback, `src/session/checkpoint-lineage.ts` for checkpoints, `src/knowledge/local.ts` and `src/knowledge/substrate.ts` for the knowledge tools, `src/doctor/heal.ts`, and the injected controller, lock table, budgets, and `PinnedRoot`.
- `src/tools/workspace.ts` depends on `src/fs/canonicalize.ts`, `src/fs/credentials.ts`, `src/fs/read.ts`, `src/fs/list.ts`, `src/fs/write.ts`, and `src/fs/locks.ts`.
- `src/tools/git.ts` depends on the injected `GitRunner` and bound root; only the pre-admission config, branch, and remote lookups run outside `deps.audited`.

## Review notes

- Check stage ordering on any change: schema and context validation, exec policy/argv construction, state wait and refusal, lease recheck, then admission. Moving any step across the admission line changes which refusals are audited versus only logged.
- Verify both audit lines of a call carry the same `CallScope` fields, and that new context fields are validated in `call` before entering scope; rollback replay reconstructs the principal from scope, so a mismatch silently drops attribution.
- Recheck lock behaviour: the workspace probe acquires and releases, so correctness rests on `lockedWrite` re-acquiring; do not treat the probe as the authoritative lock.
- For git, confirm any new op is added consistently to `gitClassOf`, the `fieldsOf` allowlist, and `localArgv`, and that pre-admission git invocations stay unaudited and bounded.
- Confirm timeout changes keep the runner deadline below `TOOL_CALL_TIMEOUT_MS` by the 2,000 ms margin so the outer timeout remains a backstop.

<!-- openwiki:generated -->

## Files

- `src/tools/dispatch.ts`
- `src/tools/git.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
