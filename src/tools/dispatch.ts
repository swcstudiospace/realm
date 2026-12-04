// Shared tool dispatcher (TOOL-03, TOOL-04; D-88 to D-98). It is the only entry point for the six
// tools. Every call runs these stages in this order, and a refusal at any stage returns a structured
// result and runs no later stage and no execution (D-89):
//   1. schema: validate("tools", raw). The shell form then runs checkExecPolicy, so SHELL_NOT_ALLOWED
//      precedes the state check. The argv is built here too, so a malformed argv is refused before any
//      admission line is written.
//   2. state: exec runs only while active, in both modes (D-109). A write asks the mutation gate
//      (D-63). read, list, status, and retry are not gated. A call in connecting waits at most
//      policy.toolQueueMs for the state to leave connecting (D-91).
//   3. lock: a write canonicalizes its target, runs the credential check, and probes the path lock.
//      The workspace handlers run this stage (src/tools/workspace.ts, D-34), so it is not repeated
//      here. The other tools have no target.
//   4. admission: one audit line with phase "admission", written before execution (S-21).
//   5. execution: the file handlers, or the OpenShell runner under TOOL_CALL_TIMEOUT_MS (D-91).
//   6. result: one audit line with phase "result" (OQ-P4-07).
// The file tools write their own audit lines, so the dispatcher writes them only for exec, status,
// and retry. The dispatcher reads no process.env. It uses the controller's lock table (D-96), and it
// subscribes to the controller's event bus for one queue wait and removes that subscription when the
// wait settles (D-105).

import { appendAudit, summarizeExec, type AuditEntryInput, type ExecSummary } from "../audit/log.js";
import { isCorrelationId, newCorrelationId } from "../observe/ids.js";
import {
  validate,
  type ExecParams,
  type Policy,
  type ToolCall,
  type ToolName,
  type WriteParams,
} from "../contract/validate.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { EventBus } from "../core/events.js";
import { checkExecPolicy } from "../core/policy.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { displayStatus, type DisplayStatus } from "../core/status.js";
import type { State } from "../core/states.js";
import { withTimeout } from "../core/timeout.js";
import type { Logger } from "../observe/logger.js";
import type { ListResult } from "../fs/list.js";
import type { LockTable } from "../fs/locks.js";
import type { ReadResult } from "../fs/read.js";
import type { PinnedRoot } from "../fs/root.js";
import type { LifecycleController } from "../lifecycle/controller.js";
import { buildExecArgv, type OpenShellRunner, type OpenShellRunOutcome } from "../runtime/openshell.js";
import { runSandboxExec } from "../runtime/session-execution.js";
import {
  listWorkspaceDir,
  readWorkspaceFile,
  writeWorkspaceFile,
  type WorkspaceDeps,
  type WriteOutcome,
} from "./workspace.js";

// The controller members the dispatcher reads. Pick keeps the dispatcher off the controller's private
// state, so it can be composed with any object that offers these members.
export type DispatcherController = Pick<
  LifecycleController,
  "events" | "snapshot" | "mutationGate" | "create"
>;

// The bound on one call's awaited work (D-91). It is a constant, not a policy key (D-101).
export const TOOL_CALL_TIMEOUT_MS = 30_000;

// The runner must kill its child before the dispatcher outer bound settles, so the outer bound is only a backstop.
const EXEC_RUNNER_MARGIN_MS = 2_000;

export interface ToolDispatcherDeps {
  readonly sessionId: string;
  readonly boundRoot: PinnedRoot;
  readonly policy: Policy;
  readonly controller: DispatcherController;
  // The lock table the controller holds (D-96). The same instance must be passed to both.
  readonly locks: LockTable;
  readonly stateDir: string;
  readonly runOpenShell: OpenShellRunner;
  // Optional sink for refusals that write no audit line (Phase 64): a call refused before its
  // admission line leaves no audit line (D-90), so the refusal is logged here with the call's id
  // instead. Absent: refusals surface only as the returned outcome, as before.
  readonly logger?: Logger;
}

export interface StatusValue {
  readonly snapshot: StateSnapshot;
  readonly display: DisplayStatus;
}

// A refusal carries its catalogue code and retryable flag. tool is null when the schema stage refused
// a call whose tool name could not be read.
export type ToolOutcome =
  | { readonly outcome: "done"; readonly tool: "exec"; readonly value: OpenShellRunOutcome }
  | { readonly outcome: "done"; readonly tool: "read"; readonly value: ReadResult }
  | { readonly outcome: "done"; readonly tool: "write"; readonly value: WriteOutcome }
  | { readonly outcome: "done"; readonly tool: "list"; readonly value: ListResult }
  | { readonly outcome: "done"; readonly tool: "status"; readonly value: StatusValue }
  | { readonly outcome: "done"; readonly tool: "retry"; readonly value: StateSnapshot }
  | {
      readonly outcome: "refused";
      readonly tool: ToolName | null;
      readonly code: ErrorCode;
      readonly retryable: boolean;
      // Present only when the refusing RealmError carried a cause. Additive and optional.
      readonly causeCode?: ErrorCode;
    };

// The audit identity of one call (D-1703, O-g). `upId` is the correlation id of the `up` that admitted the call; it is
// present only when the call arrives over an attached session and names that session on both audit lines.
interface CallScope {
  readonly correlationId: string;
  readonly upId?: string;
  // The graph binding of the session that admitted the call; present only when the session is bound to a graph, so
  // both audit lines of every call over that session carry it and a line without one is the pre-binding shape.
  readonly graphId?: string;
  // The verified attribution of a call made with a capability token (CAPT-07): host and key id on every line of the call.
  readonly host?: string;
  readonly kid?: string;
}

// The graph id shape (src/audit/log.ts holds the same pattern for the persisted line): a refused context id is
// rejected here before any audit line, never written and relied on to fail at the log.
const SAFE_GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The verified principal the daemon passes when a capability token authorised the call: exactly host and kid.
interface CallPrincipal {
  readonly host: string;
  readonly kid: string;
}

const PRINCIPAL_HOST = /^[a-z][a-z0-9-]{0,31}$/;
const PRINCIPAL_KID = /^[a-z0-9]{1,16}$/;

// Exactly the keys host and kid, both strings of their shapes. Anything else is malformed.
function isPrincipal(value: unknown): value is CallPrincipal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const names = Object.keys(value);
  const host: unknown = Reflect.getOwnPropertyDescriptor(value, "host")?.value;
  const kid: unknown = Reflect.getOwnPropertyDescriptor(value, "kid")?.value;
  return (
    names.length === 2 &&
    typeof host === "string" &&
    typeof kid === "string" &&
    PRINCIPAL_HOST.test(host) &&
    PRINCIPAL_KID.test(kid)
  );
}

export class ToolDispatcher {
  private readonly deps: ToolDispatcherDeps;
  private readonly workspace: Omit<WorkspaceDeps, "audit">;

  constructor(deps: ToolDispatcherDeps) {
    this.deps = deps;
    this.workspace = {
      sessionId: deps.sessionId,
      boundRoot: deps.boundRoot,
      locks: deps.locks,
      credentialAllow: deps.policy.credentialAllow,
      mutationGate: () => deps.controller.mutationGate(),
    };
  }

  // The only entry point for tool calls (D-88). A refusal is returned, never thrown. Only a defect
  // that is not a RealmError escapes. The correlation id is the call's join key: a caller edge
  // (MCP) may supply it, validated here, and an absent one is minted here, so both audit lines of
  // the call share one (D-1703, Phase 64). Every exec audit line carries it, and a denial recorded
  // after admission (the result line of a failed execution) carries it too. The tool result shape
  // is unchanged.
  async call(
    raw: unknown,
    context?: { readonly correlationId?: string; readonly upId?: string; readonly graphId?: string; readonly principal?: CallPrincipal },
  ): Promise<ToolOutcome> {
    const parsed = validate("tools", raw);
    if (!parsed.ok) {
      return refused(null, parsed.error.code);
    }
    const tool = Object.keys(parsed.value)[0] as ToolName;
    const supplied = context?.correlationId;
    if (supplied !== undefined && !isCorrelationId(supplied)) {
      return refused(tool, "SCHEMA_INVALID");
    }
    const upId = context?.upId;
    if (upId !== undefined && !isCorrelationId(upId)) {
      return refused(tool, "SCHEMA_INVALID");
    }
    const graphId = context?.graphId;
    if (graphId !== undefined && !SAFE_GRAPH_ID.test(graphId)) {
      return refused(tool, "SCHEMA_INVALID");
    }
    const principal: unknown = context?.principal;
    if (principal !== undefined && !isPrincipal(principal)) {
      return refused(tool, "SCHEMA_INVALID");
    }
    const scope: CallScope = {
      correlationId: supplied ?? newCorrelationId(),
      ...(upId === undefined ? {} : { upId }),
      ...(graphId === undefined ? {} : { graphId }),
      ...(principal === undefined ? {} : { host: principal.host, kid: principal.kid }),
    };
    // Whether an audit line was written for this call. A refusal after admission is already
    // joined by its audit lines; only a refusal before any line is logged below.
    const seen: { audited: boolean } = { audited: false };
    const markAudited = (): void => {
      seen.audited = true;
    };
    try {
      return await this.#run(parsed.value, scope, markAudited);
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        if (!seen.audited) {
          // Refused before admission: no audit line by rule (D-90), so the structured
          // refusal log carries the call's id instead. No silent drop, no phantom id:
          // this path runs only with a scope whose id is valid or freshly minted.
          this.deps.logger?.warn("tool.refused", {
            correlationId: scope.correlationId,
            ...(scope.upId === undefined ? {} : { upId: scope.upId }),
            ...(scope.graphId === undefined ? {} : { graphId: scope.graphId }),
            ...(scope.host === undefined ? {} : { host: scope.host }),
            ...(scope.kid === undefined ? {} : { kid: scope.kid }),
            tool,
            code: error.code,
            ...(error.causeCode === undefined ? {} : { causeCode: error.causeCode }),
          });
        }
        return refused(tool, error.code, error.causeCode);
      }
      throw error;
    }
  }

  #workspace(scope: CallScope, markAudited: () => void): WorkspaceDeps {
    return {
      ...this.workspace,
      audit: (entry) => {
        appendAudit(this.deps.stateDir, { ...entry, ...scope });
        markAudited();
      },
    };
  }

  // Dispatches by tool key. Every ToolCall member has a branch; a value that matches none is refused (TOOL-03).
  async #run(call: ToolCall, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const workspace = this.#workspace(scope, markAudited);
    if ("exec" in call) {
      return this.#exec(call.exec, scope, markAudited);
    }
    if ("read" in call) {
      return { outcome: "done", tool: "read", value: readWorkspaceFile(workspace, call.read) };
    }
    if ("write" in call) {
      return this.#write(call.write, workspace);
    }
    if ("list" in call) {
      return { outcome: "done", tool: "list", value: listWorkspaceDir(workspace, call.list) };
    }
    if ("status" in call) {
      return this.#status(scope, markAudited);
    }
    if ("retry" in call) {
      return this.#retry(scope, markAudited);
    }
    return refused(null, "SCHEMA_INVALID");
  }

  // A write in connecting waits for the state to leave it (D-91). The workspace handler then runs the
  // mutation gate, so an advisory write in a non-active state proceeds with its warning and a
  // required-mode write is refused with the deny code.
  async #write(params: WriteParams, workspace: WorkspaceDeps): Promise<ToolOutcome> {
    if (this.deps.controller.snapshot().state === "connecting") {
      await waitLeavingConnecting(this.deps.controller.events, this.deps.policy.toolQueueMs);
    }
    return { outcome: "done", tool: "write", value: writeWorkspaceFile(workspace, params) };
  }

  // exec runs only while active, in both modes (D-89, D-109). The argv form and the shell form both
  // reach the runner through runSandboxExec, which runs the workload under the in-sandbox watchdog and
  // builds the pinned exec argv. The audit summary below comes from the caller's params, so the watchdog
  // never appears in an audit line. The dispatcher also bounds the call with TOOL_CALL_TIMEOUT_MS, so a
  // runner that ignores its own deadline still returns TOOL_TIMEOUT.
  async #exec(params: ExecParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    checkExecPolicy(this.deps.policy, params);
    const workload: readonly string[] = "argv" in params ? params.argv : ["/bin/sh", "-c", params.script];
    // Refuses a malformed workload before admission. runSandboxExec adds the watchdog prefix and builds the argv.
    buildExecArgv(this.deps.sessionId, workload);
    let state = this.deps.controller.snapshot().state;
    if (state === "connecting") {
      await waitLeavingConnecting(this.deps.controller.events, this.deps.policy.toolQueueMs);
      state = this.deps.controller.snapshot().state;
    }
    if (state !== "active") {
      throw makeRealmError(execRefusalCode(state));
    }
    const value = await this.#audited("exec", summarizeExec(params), scope, () =>
      withTimeout(
        runSandboxExec(
          this.deps.runOpenShell,
          this.deps.sessionId,
          workload,
          TOOL_CALL_TIMEOUT_MS - EXEC_RUNNER_MARGIN_MS,
        ),
        TOOL_CALL_TIMEOUT_MS,
        "TOOL_TIMEOUT",
      )
    , markAudited);
    return { outcome: "done", tool: "exec", value };
  }

  // status is not gated. It returns the controller snapshot with its display mapping (D-27).
  async #status(scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited("status", null, scope, () => {
      const snapshot = this.deps.controller.snapshot();
      return Promise.resolve({ snapshot, display: displayStatus(snapshot) });
    }, markAudited);
    return { outcome: "done", tool: "status", value };
  }

  // retry follows the state (D-95, C-1, D-110). Only error runs create, bound to the workspace path.
  // unbound and stopping are refused before admission, so the call is not run and not audited. The
  // admission append is I/O, so the state is read again inside the admitted window and the decision
  // uses that read (M-01).
  async #retry(scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    refuseRetryIn(this.deps.controller.snapshot().state);
    const value = await this.#audited("retry", null, scope, async () => {
      const current = this.deps.controller.snapshot();
      refuseRetryIn(current.state);
      if (current.state !== "error") {
        return current;
      }
      return withTimeout(
        this.deps.controller.create(this.deps.boundRoot.realPath),
        TOOL_CALL_TIMEOUT_MS,
        "TOOL_TIMEOUT",
      );
    }, markAudited);
    return { outcome: "done", tool: "retry", value };
  }

  // Runs one call between its admission and result lines (D-89 stages 4 to 6) for the tools the
  // dispatcher audits itself. An admission line that cannot be written throws AUDIT_WRITE_FAILED and
  // nothing executes. A refusal from execution is recorded with its code and rethrown. A result line
  // that cannot be written throws AUDIT_WRITE_FAILED, and the effect is not rolled back (OQ-P4-07).
  async #audited<T>(
    tool: "exec" | "status" | "retry",
    execSummary: ExecSummary | null,
    scope: CallScope,
    execute: () => Promise<T>,
    markAudited: () => void,
  ): Promise<T> {
    const base: AuditEntryInput = {
      sessionId: this.deps.sessionId,
      tool,
      outcome: "ok",
      ...scope,
      ...(execSummary === null ? {} : { execSummary }),
    };
    appendAudit(this.deps.stateDir, { ...base, phase: "admission" });
    markAudited();
    let value: T;
    try {
      value = await execute();
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        appendAudit(this.deps.stateDir, { ...base, outcome: error.code, phase: "result" });
      }
      throw error;
    }
    appendAudit(this.deps.stateDir, { ...base, phase: "result" });
    return value;
  }
}

function refused(tool: ToolName | null, code: ErrorCode, causeCode?: ErrorCode): ToolOutcome {
  const retryable = ERROR_CATALOGUE[code].retryable;
  return causeCode === undefined
    ? { outcome: "refused", tool, code, retryable }
    : { outcome: "refused", tool, code, retryable, causeCode };
}

// retry is refused in unbound and stopping (D-95). It runs before admission and again at the decision point.
function refuseRetryIn(state: State): void {
  if (state === "unbound") {
    throw makeRealmError("REALM_UNBOUND");
  }
  if (state === "stopping") {
    throw makeRealmError("REALM_STOPPING");
  }
}

// The refusal an exec receives outside active (D-89, D-91). Only connecting waits, so the other
// non-active states return at once.
function execRefusalCode(state: Exclude<State, "active">): ErrorCode {
  switch (state) {
    case "unbound":
      return "REALM_UNBOUND";
    case "stopping":
      return "REALM_STOPPING";
    case "connecting":
    case "error":
      return "REALM_NOT_ACTIVE";
  }
}

// Resolves when the state leaves connecting, or when toolQueueMs has passed, whichever comes first
// (D-91). Either outcome clears the timer and removes the listener (C-2, D-105).
function waitLeavingConnecting(events: EventBus, toolQueueMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, toolQueueMs);
    const unsubscribe = events.subscribe((event) => {
      if (event.from === "connecting") {
        finish();
      }
    });
    function finish(): void {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    }
  });
}
