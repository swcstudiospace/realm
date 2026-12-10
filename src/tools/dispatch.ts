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

import { appendAudit, summarizeExec, type AuditEntryInput, type AuditTenancy, type AuditTenancyWork, type ExecSummary } from "../audit/log.js";
import { isCorrelationId, newCorrelationId } from "../observe/ids.js";
import {
  validate,
  type ExecParams,
  type Policy,
  type ToolCall,
  type ToolName,
  type WriteParams,
} from "../contract/validate.js";
import { ERROR_CATALOGUE, ERROR_CODES, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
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
import { capturePreImage } from "../rollback/store.js";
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
  // Optional observer of every audit line the dispatcher appends (n2-3): the
  // checkpoint ledger's drain trigger, called with the entry after its line is
  // durable. It must not throw, as the refusal logger must not.
  readonly onAuditLine?: (entry: AuditEntryInput) => void;
}

export interface StatusValue {
  readonly snapshot: StateSnapshot;
  readonly display: DisplayStatus;
}

// A refusal carries its catalogue code, its catalogue retryable flag, and the structured refusal
// envelope beside the human message: `reason` is the catalogue reason for the code (the text a
// RealmError carries as its message) and `state` is the refusal outcome state, "refused". Both are
// additive and optional on the variant, so v1 shapes that omit them (and lenient parsers) stay
// valid. `tool` is null when the schema stage refused a call whose tool name could not be read.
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
      // The structured refusal envelope (Phase 79 U2): the outcome state and the catalogue reason
      // for `code`, sourced from the catalogue; the catalogue carries no session state, so none is
      // invented here.
      readonly state?: "refused";
      readonly reason?: string;
    };

// The structured refusal envelope (Phase 79 U2): the typed legible form of a refusal, beside the
// human message. `state` is the refusal outcome state; `reason` and `retryable` come from the
// RealmError catalogue for `code`. It carries no session state, because the catalogue carries none.
export interface RefusalEnvelope {
  readonly state: "refused";
  readonly code: ErrorCode;
  readonly reason: string;
  readonly retryable: boolean;
  // Present only when the refusal carried a cause. Additive and optional.
  readonly causeCode?: ErrorCode;
}

// Parses an emitted refusal (or a v1 refusal without the envelope fields) to the typed envelope.
// The human message is never read: `reason` is re-derived from the catalogue by `code`, and
// `retryable` is the carried flag. Returns null for a done outcome, for a non-record, for an
// unknown code, and for a refusal whose retryable flag or cause is malformed.
export function parseRefusal(value: unknown): RefusalEnvelope | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record["outcome"] !== "refused" && record["state"] !== "refused") {
    return null;
  }
  const code: unknown = record["code"];
  if (typeof code !== "string" || !ERROR_CODES.includes(code as ErrorCode)) {
    return null;
  }
  const retryable: unknown = record["retryable"];
  if (typeof retryable !== "boolean") {
    return null;
  }
  const causeCode: unknown = record["causeCode"];
  if (causeCode !== undefined && (typeof causeCode !== "string" || !ERROR_CODES.includes(causeCode as ErrorCode))) {
    return null;
  }
  const entry = ERROR_CATALOGUE[code as ErrorCode];
  return causeCode === undefined
    ? { state: "refused", code: code as ErrorCode, reason: entry.reason, retryable }
    : { state: "refused", code: code as ErrorCode, reason: entry.reason, retryable, causeCode: causeCode as ErrorCode };
}

// The audit identity of one call (D-1703, O-g). `upId` is the correlation id of the `up` that admitted the call; it is
// present only when the call arrives over an attached session and names that session on both audit lines.
interface CallScope {
  readonly correlationId: string;
  readonly upId?: string;
  // The graph binding of the session that admitted the call; present only when the session is bound to a graph, so
  // both audit lines of every call over that session carry it and a line without one is the pre-binding shape.
  readonly graphId?: string;
  // The tenancy of the session that admitted the call; present only when the session is bound to a tenancy, so
  // both audit lines of every call over that session carry it and a line without one is the pre-tenancy shape.
  readonly tenancy?: AuditTenancy;
  // The verified attribution of a call made with a capability token (CAPT-07): host and key id on every line of the call.
  readonly host?: string;
  readonly kid?: string;
  // The final rcap2 token's audience did, when the gate verified one.
  readonly did?: string;
}

// The graph id shape (src/audit/log.ts holds the same pattern for the persisted line): a refused context id is
// rejected here before any audit line, never written and relied on to fail at the log.
const SAFE_GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// The verified principal the daemon passes when a capability token authorised the call: exactly host and kid, plus
// the final rcap2 token's audience did when the gate verified one.
interface CallPrincipal {
  readonly host: string;
  readonly kid: string;
  readonly did?: string;
}

const PRINCIPAL_HOST = /^[a-z][a-z0-9-]{0,31}$/;
const PRINCIPAL_KID = /^[a-z0-9]{1,16}$/;
const PRINCIPAL_DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{32,64}$/;

// Exactly the keys host and kid (and optionally did), each a string of its shape. Anything else is malformed.
function isPrincipal(value: unknown): value is CallPrincipal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const names = Object.keys(value);
  const host: unknown = Reflect.getOwnPropertyDescriptor(value, "host")?.value;
  const kid: unknown = Reflect.getOwnPropertyDescriptor(value, "kid")?.value;
  const did: unknown = Reflect.getOwnPropertyDescriptor(value, "did")?.value;
  return (
    (names.length === 2 || (names.length === 3 && names.includes("did"))) &&
    names.includes("host") &&
    names.includes("kid") &&
    typeof host === "string" &&
    typeof kid === "string" &&
    PRINCIPAL_HOST.test(host) &&
    PRINCIPAL_KID.test(kid) &&
    (did === undefined || (typeof did === "string" && PRINCIPAL_DID.test(did)))
  );
}
// The tenancy shape (src/audit/log.ts holds the same pattern for the persisted line): exactly
// { kind, work }, where work is exactly one of a claim, a plan phase, or a machine, every id SAFE_ID.
// A malformed tenancy is rejected here before any audit line, never written and relied on to fail at the log.
const TENANCY_KINDS: readonly string[] = ["swarm-lane", "gsd-phase", "autonogrammer-machine", "human", "other"];

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_GRAPH_ID.test(value);
}

function isTenancyWork(value: unknown): value is AuditTenancyWork {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const own = Object.keys(value);
  const exact = (keys: readonly string[]): boolean =>
    own.length === keys.length && keys.every((key) => own.includes(key));
  if (exact(["claimId"]) || exact(["claimId", "correlation"])) {
    const claimId: unknown = Reflect.getOwnPropertyDescriptor(value, "claimId")?.value;
    const correlation: unknown = Reflect.getOwnPropertyDescriptor(value, "correlation")?.value;
    return isSafeId(claimId) && (correlation === undefined || isSafeId(correlation));
  }
  if (exact(["planPhase"]) || exact(["planPhase", "planStep"])) {
    const planPhase: unknown = Reflect.getOwnPropertyDescriptor(value, "planPhase")?.value;
    const planStep: unknown = Reflect.getOwnPropertyDescriptor(value, "planStep")?.value;
    return isSafeId(planPhase) && (planStep === undefined || isSafeId(planStep));
  }
  if (exact(["machineId"])) {
    return isSafeId(Reflect.getOwnPropertyDescriptor(value, "machineId")?.value);
  }
  return false;
}

// Exactly { kind, work } with a known kind and a valid work shape. Anything else is malformed.
function isTenancy(value: unknown): value is AuditTenancy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const own = Object.keys(value);
  if (own.length !== 2 || !own.includes("kind") || !own.includes("work")) {
    return false;
  }
  const kind: unknown = Reflect.getOwnPropertyDescriptor(value, "kind")?.value;
  const work: unknown = Reflect.getOwnPropertyDescriptor(value, "work")?.value;
  return typeof kind === "string" && TENANCY_KINDS.includes(kind) && isTenancyWork(work);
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
  // after admission (the result line of a failed execution) carries it too. A refused result gains
  // only the additive envelope fields (state, reason); codes, retryable values and admission are unchanged.
  async call(
    raw: unknown,
    context?: { readonly correlationId?: string; readonly upId?: string; readonly graphId?: string; readonly tenancy?: AuditTenancy; readonly principal?: CallPrincipal },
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
    const tenancy: unknown = context?.tenancy;
    if (tenancy !== undefined && !isTenancy(tenancy)) {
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
      ...(tenancy === undefined ? {} : { tenancy }),
      ...(principal === undefined
        ? {}
        : { host: principal.host, kid: principal.kid, ...(principal.did === undefined ? {} : { did: principal.did }) }),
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
            ...(scope.tenancy === undefined ? {} : { tenancyKind: scope.tenancy.kind }),
            ...(scope.host === undefined ? {} : { host: scope.host }),
            ...(scope.kid === undefined ? {} : { kid: scope.kid }),
            tool,
            code: error.code,
            ...(error.causeCode === undefined ? {} : { causeCode: error.causeCode }),
            state: "refused",
            reason: error.reason,
            retryable: error.retryable,
          });
        }
        return refused(tool, error.code, error.causeCode);
      }
      throw error;
    }
  }

  // Appends one audit line and pokes the audit-line observer with the entry as
  // written, after the line is durable.
  #append(entry: AuditEntryInput): void {
    appendAudit(this.deps.stateDir, entry);
    try {
      this.deps.onAuditLine?.(entry);
    } catch {
      // Contained: a throwing observer (the ledger poke) never fails the call.
    }
  }

  #workspace(scope: CallScope, markAudited: () => void): WorkspaceDeps {
    return {
      ...this.workspace,
      audit: (entry) => {
        this.#append({ ...entry, ...scope });
        markAudited();
      },
      // Always-on pre-image capture (rollback, n2-4 SPE-45731). The hook runs
      // inside workspace.ts, which contains a throwing hook or capture so the
      // call never fails; the step replays as unrestorable instead.
      preWrite: (observation) => {
        capturePreImage({
          stateDir: this.deps.stateDir,
          sessionId: this.deps.sessionId,
          correlationId: scope.correlationId,
          path: observation.path,
          preImage: observation.preImage,
          existed: observation.existed,
          tooLarge: observation.tooLarge,
        });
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
    this.#append({ ...base, phase: "admission" });
    markAudited();
    let value: T;
    try {
      value = await execute();
    } catch (error: unknown) {
      if (error instanceof RealmError) {
        this.#append({ ...base, outcome: error.code, phase: "result" });
      }
      throw error;
    }
    this.#append({ ...base, phase: "result" });
    return value;
  }
}

function refused(tool: ToolName | null, code: ErrorCode, causeCode?: ErrorCode): ToolOutcome {
  const entry = ERROR_CATALOGUE[code];
  const envelope = { state: "refused" as const, reason: entry.reason };
  return causeCode === undefined
    ? { outcome: "refused", tool, code, retryable: entry.retryable, ...envelope }
    : { outcome: "refused", tool, code, retryable: entry.retryable, causeCode, ...envelope };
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
