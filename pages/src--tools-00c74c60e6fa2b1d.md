<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"ac1403cc3c16fb65d97594587fe5a89079000cb9342239c0330471f628f134d5","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/tools/dispatch.ts","src/tools/git-remote.ts","src/tools/git.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module dispatches structured tool calls to workspace, sandbox, checkpoint, rollback, healing, knowledge, and git handlers while applying validation, state, gating, timeout, and audit behaviour in `src/tools/dispatch.ts`, `src/tools/workspace.ts`, `src/tools/git.ts`, `src/tools/git-remote.ts`, and `src/tools/state-wait.ts`.

## Interface

`src/tools/dispatch.ts` exports `ToolDispatcher`, whose `call(raw, context)` validates and dispatches a call and returns a `ToolOutcome`; it also exports `TOOL_CALL_TIMEOUT_MS`, `parseRefusal`, `RefusalEnvelope`, and dependency and result types including `ToolDispatcherDeps`, `DispatcherController`, `CallLease`, `StatusValue`, and `CheckpointListValue`. `ToolDispatcher.call` branches internally to private handlers for `exec`, `run_code`, `read`, `write`, `edit`, `list`, `status`, `retry`, checkpoint tools, `rollback`, `heal`, knowledge tools, and `git`; rollback replay re-enters `call` through `ReplayDeps.dispatcherCall`.

`src/tools/workspace.ts` exports `readWorkspaceFile`, `writeWorkspaceFile`, `editWorkspaceFile`, `listWorkspaceDir`, `WorkspaceDeps`, `WriteOutcome`, `AuditSink`, and pre-write observation types.

`src/tools/git.ts` exports `executeGitCall`, `gitClassOf`, `GitRunner`, `GitRunOutcome`, `GitValue`, `GitClass`, `GitController`, and `GitToolDeps`. `src/tools/git-remote.ts` exports `parseGitRemote`, `isAllowlistedRemote`, and `hasControlCharacter`. `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, used by both the dispatcher and the git handler.

## Contracts

`ToolDispatcher.call` first calls `validate("tools", raw)`; invalid calls, correlation or upstream ids, graph ids, tenancy, and principal values return `refused` outcomes rather than being executed. Realm errors caught by `call` are converted to refused outcomes using catalogue `retryable`, `reason`, and optional `causeCode`; non-`RealmError` exceptions are rethrown. Calls refused before an audit line are reported through the optional `logger.warn("tool.refused", ...)` path when a logger is supplied.

Exec and `run_code` run `checkExecPolicy`, build and validate the workload argv before admission, wait out `connecting`, require state `active`, recheck an optional lease, and execute under `withTimeout(..., TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")`; budgeted execution derives its runner deadline from the timeout margin, lease remainder, and budget gate. Write and edit wait out `connecting` and delegate mutation gating to workspace handlers. Retry refuses `unbound` with `REALM_UNBOUND` and `stopping` with `REALM_STOPPING` before admission, then repeats the state check inside the audited execution.

For dispatcher-audited tools, `#audited` appends an `admission` line before execution and a `result` line afterwards; a Realm error during execution appends a result line carrying its code before rethrowing. Workspace handlers apply mutation-gate refusal before audit, then path-scope, canonicalization or read/list execution, credential checks, lock probing, optional write-budget checks, contained pre-write capture, and their own audit pair. `editWorkspaceFile` requires an existing non-truncated UTF-8 target, exactly one occurrence of `find`, and digest agreement when `ifMatchSha256` is supplied or computed for the subsequent write.

Git operations accept only their listed fields, validate ref names and paths, normalize paths before credential and path-scope checks, and classify `status`, `diff`, `log`, and `branch_list` as read while other listed operations are write or network. Network git operations require enabled `gitCredentials`, a named current branch, exactly one effective origin URL, successful `parseGitRemote`, and `isAllowlistedRemote`; missing runner or failed policy checks throw `POLICY_DENIED`. Non-zero git exits are returned as done `GitValue` outcomes with capped output.

`parseGitRemote` returns `undefined` for empty, dash-leading, whitespace/control-containing, unsupported-scheme, malformed-userinfo, non-default-port, non-public-host, and malformed repository inputs. `isAllowlistedRemote` checks hosts and repositories as independent sets after normalization. `waitLeavingConnecting` resolves on a transition away from `connecting` or after `toolQueueMs`, clearing its timer and subscription in both cases.

## Connections

The dispatcher depends on contract validation, audit logging, error catalogue types, exec policy, state and status types, timeout helpers, filesystem read/list/lock/root abstractions, OpenShell and sandbox execution, checkpoint lineage and inventory, rollback capture and replay, healing, workspace registry, local and substrate knowledge sources, and the git handler. Workspace handlers depend on canonicalization, credential checks, capped reads, directory listing, locked writes, hashing, and atomic-write helpers. The git handler depends on state-wait helpers, remote parsing and allowlist checks, credential access checks, and an injected host git runner. Optional dispatcher behaviour is injected through `ToolDispatcherDeps`, including budgets, checkpoint entry or sandbox state, healing, skill directories, substrate configuration, git runner, logger, audit observer, and path admission.

## Review notes

Check that validation and context-shape checks still precede admission and execution, and that pre-admission refusals do not acquire audit lines. Preserve admission-before-execution and result-after-execution ordering, correlation and attribution propagation, and containment of audit-observer and pre-write-hook failures. Review any change to state waits, lease rechecks, timeout margins, budget deadlines, mutation gating, lock probing, canonicalization, credential checks, or digest preconditions against every affected tool branch. For git changes, verify constructed argv arrays remain structured and operation-specific, path and ref validation happens before execution, network URL judgement and allowlist normalization remain aligned, output and stderr caps remain enforced, and audit summaries exclude commit messages and diff content.

<!-- openwiki:generated -->

## Files

- `src/tools/dispatch.ts`
- `src/tools/git-remote.ts`
- `src/tools/git.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
