<!-- openwiki:v1 {"module":"src/tools","sourcesHash":"fee2bb4bcf3449efc7b8c88e0f0e2c77be4bedfcd2a25bc115583e6fa9efc5b2","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/tools/call-context.ts","src/tools/dispatch.ts","src/tools/git-remote.ts","src/tools/git.ts","src/tools/grant-route.ts","src/tools/phase-admit.ts","src/tools/state-wait.ts","src/tools/workspace.ts"]} -->
# src/tools

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/tools` dispatches validated tool calls to workspace, execution, checkpoint, rollback, healing, knowledge, and git handlers while applying state, routing, and audit rules.

## Interface

- `src/tools/dispatch.ts` exports `ToolDispatcher`, whose `call(raw, context)` validates and routes every tool call; `TOOL_CALL_TIMEOUT_MS`, `CallLease`, `ToolDispatcherDeps`, `DispatcherController`, `ToolOutcome`, `RefusalEnvelope`, and `parseRefusal` define its bounds, dependencies, and result shapes. Rollback re-enters `call` internally through `ReplayDeps.dispatcherCall`.
- `src/tools/call-context.ts` exports `SAFE_GRAPH_ID`, `CallPrincipal`, `isPrincipal`, and `isTenancy`; `ToolDispatcher.call` uses the validators for caller-supplied graph, tenancy, and principal context.
- `src/tools/workspace.ts` exports `writeWorkspaceFile`, `readWorkspaceFile`, `listWorkspaceDir`, `editWorkspaceFile`, `planEdit`, and `currentSha256`, plus `WorkspaceDeps` and `WriteOutcome`; the dispatcher calls them for `read`, `write`, `edit`, and `list`, and uses `currentSha256` and `planEdit` for gated edits.
- `src/tools/git.ts` exports `executeGitCall`, `gitClassOf`, `GitRunner`, `GitRunOutcome`, `GitValue`, and `GitToolDeps`; the dispatcher supplies its audit callback and optional runner, runtime, journal, and path-admission dependencies.
- `src/tools/git-remote.ts` exports `parseGitRemote`, `isAllowlistedRemote`, and `hasControlCharacter`; `executeGitCall` uses the first two for network operations.
- `src/tools/grant-route.ts` exports `grantRouteOf`, `routeGitCall`, `admitUnder`, `routedWorkspaceOf`, `dataplaneNameOf`, and `runtimeUnder`, used by the dispatcher to route file and git calls through directory grants.
- `src/tools/phase-admit.ts` exports `admitsPath` and `admitGitCall`, used for `kb_search` filtering and whole-tree git operations.
- `src/tools/state-wait.ts` exports `execRefusalCode` and `waitLeavingConnecting`, used by both the dispatcher and `src/tools/git.ts`.

## Contracts

- `ToolDispatcher.call` first runs `validate("tools", raw)`. Invalid calls, correlation IDs, up IDs, graph IDs, tenancy, or principals return `SCHEMA_INVALID` refusals. It converts `RealmError` failures to structured refused outcomes containing catalogue code, retryability, state, and reason; other errors are rethrown after receipt failure notification.
- Dispatcher-audited calls append an admission entry before execution and a result entry afterward. A `RealmError` during execution also produces a result entry carrying its code. Pre-admission refusals are reported through the optional logger instead.
- `exec` and `run_code` apply execution policy and construct the workload before admission, wait while `connecting`, require state `active`, recheck the lease, and apply `TOOL_CALL_TIMEOUT_MS`. File writes similarly wait while connecting and recheck leases around mutation and data-plane admission.
- Workspace writes check the mutation gate, phase admission, canonical target, credential access, grant scope, path lock, and write budget before auditing and calling `lockedWrite`. Paths containing a `.git` segment are refused. Edits require an existing non-binary target, enforce `ifMatchSha256`, and require exactly one occurrence of `find`.
- `src/tools/git.ts` accepts only the fields listed for each operation, validates reference names and paths, normalizes paths before credential and phase checks, and returns non-zero git exits as done outcomes. Network operations require an enabled credential policy, a named current branch, exactly one origin URL, and an allowlisted remote.
- `src/tools/git-remote.ts` accepts only `https`, `ssh`, `git+ssh`, and `ssh+git` forms or SCP-like SSH syntax, rejects controls and malformed authorities, restricts ports to the scheme default, and rejects loopback, private, link-local, reserved, mapped, and other non-public IP forms. Host and repository allowlists are matched independently.

## Connections

- `src/tools/dispatch.ts` depends on `../audit/log.js`, `../contract/validate.js`, `../core/*`, `../fs/*`, `../lifecycle/controller.js`, `../runtime/*`, `../session/*`, `../rollback/*`, `../knowledge/*`, `../budgets/gate.js`, and `../doctor/heal.js`.
- `src/tools/workspace.ts` depends on filesystem canonicalization, credential, locking, capped-read, list, and atomic-write modules under `../fs/`.
- `src/tools/git.ts` depends on `../contract/validate.js`, `../core/errors.js`, `../fs/credentials.js`, `../fs/root.js`, and data-plane types from `../knowledge/`.
- `src/tools/grant-route.ts` depends on `../core/confinement-graph.js`, `../core/directory-grants.js`, `../fs/canonicalize.js`, and `../fs/root.js`.

## Review notes

- Check stage ordering when changing handlers: schema and context validation, connecting-state wait, active-state and mutation checks, routing and path admission, lease rechecks, admission audit, execution, then result audit.
- Preserve correlation, graph, tenancy, principal, and grant-root fields across both audit lines and recursive rollback calls.
- Verify grant routing uses grants supplied for the current call, rejects mixed or read-only git routes, and removes pre-image capture for granted workspaces.
- For git changes, inspect constructed argv, per-operation fields, recordable-path checks, output caps, remote parsing, allowlist matching, and journal behaviour after failed pushes.
- Test refusals before admission, execution `RealmError`s, non-`RealmError` defects, lease expiry after waits, and timeout behaviour separately.

<!-- openwiki:generated -->

## Files

- `src/tools/call-context.ts`
- `src/tools/dispatch.ts`
- `src/tools/git-remote.ts`
- `src/tools/git.ts`
- `src/tools/grant-route.ts`
- `src/tools/phase-admit.ts`
- `src/tools/state-wait.ts`
- `src/tools/workspace.ts`
