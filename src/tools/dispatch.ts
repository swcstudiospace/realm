// Shared tool dispatcher (TOOL-03, TOOL-04; D-88 to D-98). It is the only entry point for the eighteen
// tools (the frozen six, run_code (exec through the in-image language launcher) plus, since Phase 91, edit, checkpoint_create, checkpoint_restore, checkpoint_list
// and rollback, heal since Phase 94, and, since Phase 96, the read-only host-local knowledge tools
// skills_list, skills_read, lessons_search, lessons_read and kb_search, and, since P-SPE-26 ruling B, git). Every call runs these stages in
// this order, and a refusal at any stage returns a structured result and runs no later stage and no
// execution (D-89):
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
// The file tools write their own audit lines, so the dispatcher writes them only for exec, status, retry,
// edit (around its inner write pair), the checkpoint tools, rollback, heal, and the knowledge tools. The
// knowledge tools are host-local and read-only: they are not state-gated and never reach the sandbox.
// The git tool's handler lives in src/tools/git.ts; the dispatcher runs its state and mutation-gate stages.
// The dispatcher reads no process.env. It uses the controller's lock table (D-96), and it
// subscribes to the controller's event bus for one queue wait and removes that subscription when the
// wait settles (D-105).

import { join } from "node:path";
import { appendAudit, summarizeExec, summarizeRunCode, type AuditEntryInput, type AuditTenancy, type AuditTenancyWork, type ExecSummary } from "../audit/log.js";
import { isCorrelationId, newCorrelationId } from "../observe/ids.js";
import {
  validate,
  type CheckpointIdParams,
  type DirectoryGrant,
  type EditParams,
  type ExecParams,
  type GitParams,
  type HealParams,
  type KnowledgeNameParams,
  type KnowledgeSearchParams,
  type LessonsSearchParams,
  type Policy,
  type RollbackParams,
  type RunCodeParams,
  type SkillsListParams,
  type ToolCall,
  type ToolName,
  type WriteParams,
} from "../contract/validate.js";
import { ERROR_CATALOGUE, ERROR_CODES, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { BudgetGate } from "../budgets/gate.js";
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
import { readCheckpointRecords } from "../audit/checkpoint-chain.js";
import { listCheckpointRecords } from "../quotas/inventory.js";
import { executeRollback, planRollback, type ReplayDeps, type RollbackPlan, type RollbackReceipt } from "../rollback/replay.js";
import type { SandboxRunning } from "../session/checkpoint.js";
import { restoreRecorded, snapshotRecorded } from "../session/checkpoint-lineage.js";
import { runHeal, type HealReport } from "../doctor/heal.js";
import { readWorkspaceEntry, workspaceEntryOf, type WorkspaceEntry } from "../session/workspace-registry.js";
import {
  listSkills,
  readLesson,
  readSkill,
  searchKb,
  searchLessons,
  type KnowledgeReadValue,
  type KnowledgeSearchValue,
  type SkillsListValue,
} from "../knowledge/local.js";
import { searchSubstrateLessons, type SubstrateConfig } from "../knowledge/substrate.js";
import {
  editWorkspaceFile,
  listWorkspaceDir,
  readWorkspaceFile,
  writeWorkspaceFile,
  type WorkspaceDeps,
  type WriteOutcome,
} from "./workspace.js";
import { executeGitCall, gitClassOf, type GitRunner, type GitValue } from "./git.js";
import { grantIdPrefix } from "../core/directory-grants.js";
import { bindRoot } from "../fs/root.js";
import { execRefusalCode, waitLeavingConnecting } from "./state-wait.js";

// The controller members the dispatcher reads. Pick keeps the dispatcher off the controller's private
// state, so it can be composed with any object that offers these members.
export type DispatcherController = Pick<
  LifecycleController,
  "events" | "snapshot" | "mutationGate" | "create"
>;

// The bound on one call's awaited work (D-91). It is a constant, not a policy key (D-101).
export const TOOL_CALL_TIMEOUT_MS = 30_000;

// The lease a call was admitted under (E5, FF-L-8): recheck throws the typed fence refusal when the lease is no longer the call's,
// remainingMs is what the lease has left (undefined when there is none), which bounds an exec.
export interface CallLease {
  readonly recheck: () => void;
  readonly remainingMs: () => number | undefined;
}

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
  // The session's runtime budget gate (policy key budgets, E15): the write-rate, exec wall clock and disk
  // budgets (a snapshot is admitted through it). Absent when the policy names no budgets, and every call then runs as it did before the key existed.
  readonly budgets?: BudgetGate;
  // The workspace entry and stopped-sandbox predicate the checkpoint tools run against (Phase 91). Absent:
  // the stored registry entry for the session, else the entry the bound root derives, and a predicate that
  // reads the controller snapshot (any state but unbound is running, the CLI checkpoint proof's rule).
  readonly checkpointEntry?: WorkspaceEntry;
  readonly sandboxRunning?: SandboxRunning;
  // The heal seam (Phase 94): one bounded heal loop for this session's realm. Absent, the dispatcher
  // runs runHeal over its own stateDir and bound workspace with no environment, so the pinned
  // repairs fail closed on their protected-location guard instead of improvising.
  readonly heal?: (dryRun: boolean) => Promise<HealReport>;
  // The host-local skill directories the knowledge tools read (Phase 96), resolved once by an entry
  // edge from REALM_SKILL_DIRS or the HOME defaults (resolveSkillDirs in src/knowledge/local.ts).
  // Absent: no skill directories, so skills_list is empty and skills_read is absent; lessons come
  // from <stateDir>/knowledge/lessons and kb_search from the bound workspace either way.
  readonly skillDirs?: readonly string[];
  // The substrate endpoint lessons_search with source "substrate" runs against (Phase 97),
  // resolved once by an entry edge from REALM_SUBSTRATE_MCP_URL/REALM_SUBSTRATE_TOKEN
  // (resolveSubstrateConfig in src/knowledge/substrate.ts). Absent: that source refuses
  // POLICY_DENIED (substrate not configured); the local source is unaffected. The config's
  // token never reaches an audit line: the knowledge calls audit no parameter summary.
  readonly substrate?: SubstrateConfig;
  // The daemon-side git runner (P-SPE-26, ruling B): one constructed git argv in the bound
  // workspace, run host-side. Absent, the git tool refuses POLICY_DENIED (not configured).
  readonly runGit?: GitRunner;
  // The confinement phase's path scope (FF-C-5): asked with a file tool's workspace-relative path; throws POLICY_DENIED outside it.
  // For a call routed to a directory grant, the path is grant-relative and the grant's id rides along.
  readonly admitPath?: (relPath: string, grantId?: string) => void;
  // The session's live directory grants (Realm for AI Surfaces), read on every call so a
  // revoked or expired grant stops resolving at once: the router checks grant state per
  // call, never a bind-time snapshot. Absent: no directory is granted, and a grants/...
  // path is an ordinary workspace-relative path that dies in canonicalize as today.
  readonly grantsForSession?: (sessionId: string) => readonly DirectoryGrant[];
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
// What a checkpoint create or restore reports: the checkpoint id, its manifest entry count, and the
// cleanup warnings the checkpoint library committed with (the CLI prints one warning line per entry).
export interface CheckpointToolValue {
  readonly id: string;
  readonly entries: number;
  readonly warnings: readonly string[];
}

// One checkpoint of the bound session as checkpoint_list reports it: complete means its manifest is present.
export interface CheckpointListItem {
  readonly id: string;
  readonly bytes: number;
  readonly mtimeMs: number;
  readonly complete: boolean;
}

export interface CheckpointListValue {
  readonly checkpoints: readonly CheckpointListItem[];
}

// What a rollback call reports: the plan alone for a dry run, the receipt for an executed replay. A blocked
// replay is a receipt (done, blockedAt, pending), never a refusal, exactly as executeRollback reports it.
export type RollbackToolValue =
  | { readonly dryRun: true; readonly plan: RollbackPlan }
  | { readonly dryRun: false; readonly receipt: RollbackReceipt };
export type ToolOutcome =
  | { readonly outcome: "done"; readonly tool: "exec"; readonly value: OpenShellRunOutcome }
  | { readonly outcome: "done"; readonly tool: "run_code"; readonly value: OpenShellRunOutcome }
  | { readonly outcome: "done"; readonly tool: "read"; readonly value: ReadResult }
  | { readonly outcome: "done"; readonly tool: "write"; readonly value: WriteOutcome }
  | { readonly outcome: "done"; readonly tool: "edit"; readonly value: WriteOutcome }
  | { readonly outcome: "done"; readonly tool: "list"; readonly value: ListResult }
  | { readonly outcome: "done"; readonly tool: "status"; readonly value: StatusValue }
  | { readonly outcome: "done"; readonly tool: "retry"; readonly value: StateSnapshot }
  | { readonly outcome: "done"; readonly tool: "checkpoint_create"; readonly value: CheckpointToolValue }
  | { readonly outcome: "done"; readonly tool: "checkpoint_restore"; readonly value: CheckpointToolValue }
  | { readonly outcome: "done"; readonly tool: "checkpoint_list"; readonly value: CheckpointListValue }
  | { readonly outcome: "done"; readonly tool: "skills_list"; readonly value: SkillsListValue }
  | { readonly outcome: "done"; readonly tool: "skills_read"; readonly value: KnowledgeReadValue }
  | { readonly outcome: "done"; readonly tool: "lessons_search"; readonly value: KnowledgeSearchValue }
  | { readonly outcome: "done"; readonly tool: "lessons_read"; readonly value: KnowledgeReadValue }
  | { readonly outcome: "done"; readonly tool: "kb_search"; readonly value: KnowledgeSearchValue }
  | { readonly outcome: "done"; readonly tool: "rollback"; readonly value: RollbackToolValue }
  | { readonly outcome: "done"; readonly tool: "heal"; readonly value: HealReport }
  | { readonly outcome: "done"; readonly tool: "git"; readonly value: GitValue }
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
  // The directory grant a call was routed to (Realm for AI Surfaces): its id, on both audit
  // lines of the call. Present only for a grant-routed call (the git tool's pair; the file
  // tools carry the same fact through WorkspaceDeps.rootFact), so an ordinary call's lines
  // keep their pre-grant shape.
  readonly root?: string;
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
    const budgets = deps.budgets;
    this.workspace = {
      sessionId: deps.sessionId,
      boundRoot: deps.boundRoot,
      locks: deps.locks,
      credentialAllow: deps.policy.credentialAllow,
      mutationGate: () => deps.controller.mutationGate(),
      ...(deps.admitPath === undefined ? {} : { admitPath: deps.admitPath }),
      ...(budgets === undefined ? {} : { checkWrite: (bytes: number): void => { budgets.checkWrite(bytes); } }),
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
    context?: { readonly correlationId?: string; readonly upId?: string; readonly graphId?: string; readonly tenancy?: AuditTenancy; readonly principal?: CallPrincipal; readonly lease?: CallLease },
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
      return await this.#run(parsed.value, scope, markAudited, context?.lease);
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

  // The grant a path names, and its pinned root, or undefined when the path names no live
  // grant of this session (Realm for AI Surfaces). The grant set is read live on every
  // call — never a bind-time snapshot — so a revoked or expired grant stops resolving the
  // moment the revoke lands. A grant whose directory no longer pins to the identity
  // recorded at grant time (a different directory swapped into its place) is excluded and
  // logged, never substituted: the caller falls back to the workspace root, where the
  // path dies in canonicalize like any other ungranted path.
  #grantRoute(rawPath: string): { readonly grant: DirectoryGrant; readonly root: PinnedRoot; readonly remainder: string } | undefined {
    const grantsForSession = this.deps.grantsForSession;
    if (grantsForSession === undefined || !rawPath.startsWith("grants/")) {
      return undefined;
    }
    const rest = rawPath.slice("grants/".length);
    const slash = rest.indexOf("/");
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const matches = grantsForSession(this.deps.sessionId).filter((grant) => grantIdPrefix(grant.id) === token);
    const grant = matches[0];
    if (matches.length !== 1 || grant === undefined) {
      return undefined;
    }
    let root: PinnedRoot;
    try {
      root = bindRoot(grant.path);
    } catch {
      this.deps.logger?.warn("tool.grant_unpinned", { sessionId: this.deps.sessionId, grantId: grant.id });
      return undefined;
    }
    if (root.dev !== grant.dev || root.ino !== grant.ino) {
      this.deps.logger?.warn("tool.grant_unpinned", { sessionId: this.deps.sessionId, grantId: grant.id });
      return undefined;
    }
    return { grant, root, remainder: slash === -1 ? "." : rest.slice(slash + 1) || "." };
  }

  // The workspace deps one file call runs with: the bound root's, or — when the call's
  // path carries a live grant's grants/<id8>/ prefix — the grant's, with the grant's
  // pinned root, its scope (the write refusal for a read-only grant lives in workspace.ts),
  // its id as the audit root fact, the grant-relative path, and the phase admission asked
  // with the grant-relative path and the grant's id. The pre-image capture keeps the
  // caller's original path, so a grant write's pre-image is recorded under the path the
  // caller named, not the routed remainder.
  #routedWorkspace(
    scope: CallScope,
    markAudited: () => void,
    rawPath: string,
  ): { readonly workspace: WorkspaceDeps; readonly path: string } {
    const workspace = this.#workspace(scope, markAudited);
    const route = this.#grantRoute(rawPath);
    if (route === undefined) {
      return { workspace, path: rawPath };
    }
    const admitPath = this.deps.admitPath;
    const basePreWrite = workspace.preWrite;
    return {
      workspace: {
        ...workspace,
        boundRoot: route.root,
        grantScope: route.grant.scope,
        rootFact: route.grant.id,
        ...(admitPath === undefined
          ? {}
          : {
              admitPath: (relPath: string) => {
                admitPath(relPath, route.grant.id);
              },
            }),
        ...(basePreWrite === undefined
          ? {}
          : {
              preWrite: (observation: { readonly path: string; readonly preImage: Buffer | null; readonly existed: boolean; readonly tooLarge: boolean }) => {
                basePreWrite({ ...observation, path: rawPath });
              },
            }),
      },
      path: route.remainder,
    };
  }

  // Dispatches by tool key. Every ToolCall member has a branch; a value that matches none is refused (TOOL-03).
  async #run(call: ToolCall, scope: CallScope, markAudited: () => void, lease?: CallLease): Promise<ToolOutcome> {
    if ("exec" in call) {
      return { outcome: "done", tool: "exec", value: await this.#exec("exec", call.exec, summarizeExec(call.exec), scope, markAudited, lease) };
    }
    if ("run_code" in call) {
      const argv = runCodeArgv(call.run_code);
      const value = await this.#exec("run_code", { argv }, summarizeRunCode(call.run_code), scope, markAudited, lease);
      return { outcome: "done", tool: "run_code", value };
    }
    if ("read" in call) {
      const routed = this.#routedWorkspace(scope, markAudited, call.read.path);
      return { outcome: "done", tool: "read", value: readWorkspaceFile(routed.workspace, { ...call.read, path: routed.path }) };
    }
    if ("write" in call) {
      const routed = this.#routedWorkspace(scope, markAudited, call.write.path);
      return this.#write({ ...call.write, path: routed.path }, routed.workspace);
    }
    if ("edit" in call) {
      const routed = this.#routedWorkspace(scope, markAudited, call.edit.path);
      return this.#edit({ ...call.edit, path: routed.path }, routed.workspace, scope, markAudited);
    }
    if ("list" in call) {
      const routed = this.#routedWorkspace(scope, markAudited, call.list.path);
      return { outcome: "done", tool: "list", value: listWorkspaceDir(routed.workspace, { ...call.list, path: routed.path }) };
    }
    if ("status" in call) {
      return this.#status(scope, markAudited);
    }
    if ("retry" in call) {
      return this.#retry(scope, markAudited);
    }
    if ("checkpoint_create" in call) {
      return this.#checkpointCreate(call.checkpoint_create, scope, markAudited);
    }
    if ("checkpoint_restore" in call) {
      return this.#checkpointRestore(call.checkpoint_restore, scope, markAudited);
    }
    if ("checkpoint_list" in call) {
      return this.#checkpointList(scope, markAudited);
    }
    if ("rollback" in call) {
      return this.#rollback(call.rollback, scope, markAudited);
    }
    if ("heal" in call) {
      return this.#heal(call.heal, scope, markAudited);
    }
    if ("skills_list" in call) {
      return this.#skillsList(call.skills_list, scope, markAudited);
    }
    if ("skills_read" in call) {
      return this.#skillsRead(call.skills_read, scope, markAudited);
    }
    if ("lessons_search" in call) {
      return this.#lessonsSearch(call.lessons_search, scope, markAudited);
    }
    if ("lessons_read" in call) {
      return this.#lessonsRead(call.lessons_read, scope, markAudited);
    }
    if ("kb_search" in call) {
      return this.#kbSearch(call.kb_search, scope, markAudited);
    }
    if ("git" in call) {
      return this.#git(call.git, scope, markAudited);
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

  // An edit in connecting waits like a write (D-91). The outer pair names the edit call; the workspace
  // handler's write pair inside it carries the pre-image capture, path lock and content digest, so a failed
  // precondition (absent target, find not exactly once) is recorded on the edit result line while a landed
  // edit is recorded by both pairs under the one correlation id.
  async #edit(params: EditParams, workspace: WorkspaceDeps, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    if (this.deps.controller.snapshot().state === "connecting") {
      await waitLeavingConnecting(this.deps.controller.events, this.deps.policy.toolQueueMs);
    }
    const value = await this.#audited(
      "edit",
      null,
      scope,
      () => Promise.resolve(editWorkspaceFile(workspace, params)),
      markAudited,
      params.path,
    );
    return { outcome: "done", tool: "edit", value };
  }

  // The scope the checkpoint library runs against: the caller's entry when one was injected, else the stored
  // registry entry for this session, else the entry the bound root derives (SCHEMA_INVALID when the session
  // id is not the bound workspace's id, refused unchanged). The stopped-sandbox predicate mirrors the CLI
  // checkpoint proof: any controller state but unbound counts as running, so the library refuses a live
  // sandbox with REALM_NOT_ACTIVE before it copies or moves anything.
  #checkpointScope(): { readonly entry: WorkspaceEntry; readonly sandboxRunning: SandboxRunning } {
    const entry =
      this.deps.checkpointEntry ??
      readWorkspaceEntry(this.deps.stateDir, this.deps.sessionId) ??
      workspaceEntryOf(this.deps.boundRoot, this.deps.sessionId);
    const sandboxRunning: SandboxRunning =
      this.deps.sandboxRunning ?? (() => this.deps.controller.snapshot().state !== "unbound");
    return { entry, sandboxRunning };
  }

  // Checkpoint create and restore run the session checkpoint library unchanged, catalogue codes and all, and record each
  // in the session's lineage graph (src/session/checkpoint-lineage.ts).
  // Neither is wrapped in TOOL_CALL_TIMEOUT_MS: the library bounds every copy and move step itself, and
  // abandoning the await here would leave its lock and work directory to recovery while the caller was
  // already told the call timed out.
  async #checkpointCreate(params: CheckpointIdParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "checkpoint_create",
      null,
      scope,
      async () => {
        const { entry, sandboxRunning } = this.#checkpointScope();
        // The disk budget admits the snapshot inside the library, after its scan and before its copy, with the bytes it would add.
        const budgets = this.deps.budgets;
        const result = await snapshotRecorded({
          entry,
          stateRoot: this.deps.stateDir,
          sandboxRunning,
          checkpointId: params.id,
          ...(budgets === undefined ? {} : { admit: (projectedBytes: number) => budgets.admitSnapshot(projectedBytes) }),
        });
        return { id: params.id, entries: result.manifest.entries.length, warnings: result.warnings };
      },
      markAudited,
    );
    return { outcome: "done", tool: "checkpoint_create", value };
  }

  async #checkpointRestore(params: CheckpointIdParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "checkpoint_restore",
      null,
      scope,
      async () => {
        const { entry, sandboxRunning } = this.#checkpointScope();
        const result = await restoreRecorded({
          entry,
          stateRoot: this.deps.stateDir,
          sandboxRunning,
          checkpointId: params.id,
        });
        return { id: params.id, entries: result.manifest.entries.length, warnings: result.warnings };
      },
      markAudited,
    );
    return { outcome: "done", tool: "checkpoint_restore", value };
  }

  // Listing reads the bound session's checkpoint directory only, so it needs neither the workspace entry nor
  // a stopped sandbox. Partials are listed with complete false: they belong to recovery, never to a restore.
  async #checkpointList(scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "checkpoint_list",
      null,
      scope,
      async () => ({ checkpoints: await listCheckpointRecords(this.deps.stateDir, this.deps.sessionId) }),
      markAudited,
    );
    return { outcome: "done", tool: "checkpoint_list", value };
  }

  // The host-local knowledge tools (Phase 96): read-only, not state-gated, served from host paths
  // by src/knowledge/local.ts and never inside the sandbox. kb_search follows the read handler
  // exactly (stage 2 above): the same fs.read capability and the same bound workspace, returning
  // only capped markdown excerpts where read returns whole files, so gating it alone would add
  // no containment. Skills come from the entry-edge skill directories, lessons from
  // <stateDir>/knowledge/lessons, and kb_search from the bound workspace's markdown files. Each
  // call is audited between its admission and result lines like status.
  async #skillsList(params: SkillsListParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "skills_list",
      null,
      scope,
      () => Promise.resolve(listSkills(this.deps.skillDirs ?? [], params.query)),
      markAudited,
    );
    return { outcome: "done", tool: "skills_list", value };
  }

  async #skillsRead(params: KnowledgeNameParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "skills_read",
      null,
      scope,
      () => Promise.resolve(readSkill(this.deps.skillDirs ?? [], params.name)),
      markAudited,
    );
    return { outcome: "done", tool: "skills_read", value };
  }

  async #lessonsSearch(params: LessonsSearchParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "lessons_search",
      null,
      scope,
      () =>
        params.source === "substrate"
          ? searchSubstrateLessons(this.deps.substrate, params.query)
          : Promise.resolve(searchLessons(join(this.deps.stateDir, "knowledge", "lessons"), params.query)),
      markAudited,
    );
    return { outcome: "done", tool: "lessons_search", value };
  }

  async #lessonsRead(params: KnowledgeNameParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "lessons_read",
      null,
      scope,
      () => Promise.resolve(readLesson(join(this.deps.stateDir, "knowledge", "lessons"), params.name)),
      markAudited,
    );
    return { outcome: "done", tool: "lessons_read", value };
  }

  async #kbSearch(params: KnowledgeSearchParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "kb_search",
      null,
      scope,
      () => Promise.resolve(searchKb(this.deps.boundRoot.realPath, params.query)),
      markAudited,
    );
    return { outcome: "done", tool: "kb_search", value };
  }

  // The rollback target as a toSeq. Exactly one address is required. A correlationId resolves through the
  // checkpoint chain record that carries it (the same key the pre-image store joins on), to one before that
  // record's seq: the plan walks records with seq above toSeq, so the addressed call itself is undone too,
  // which is what addressing a call by its correlation id means. An unknown id refuses with ROLLBACK_REFUSED.
  // A record at seq 0 would resolve to -1, below the schema's seq minimum of 0, so it refuses with
  // SCHEMA_INVALID before any plan is derived; seq 1 resolves to 0 and undoes that call too.
  #resolveRollbackToSeq(params: RollbackParams): number {
    if (params.seq !== undefined && params.correlationId !== undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (params.seq !== undefined) {
      return params.seq;
    }
    if (params.correlationId === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const record = readCheckpointRecords(this.deps.stateDir, this.deps.sessionId).find(
      (candidate) => candidate.correlationId === params.correlationId,
    );
    if (record === undefined) {
      throw makeRealmError("ROLLBACK_REFUSED");
    }
    if (record.seq <= 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return record.seq - 1;
  }

  // The replay dependencies executeRollback runs against. Restores go back through this dispatcher as fresh
  // write calls under the step's own correlation id (undo of undo), carrying this call's attribution.
  #replayDeps(scope: CallScope, markAudited: () => void): ReplayDeps {
    const principal =
      scope.host !== undefined && scope.kid !== undefined
        ? { host: scope.host, kid: scope.kid, ...(scope.did === undefined ? {} : { did: scope.did }) }
        : undefined;
    return {
      pinned: this.deps.boundRoot,
      locks: this.deps.locks,
      credentialAllow: this.deps.policy.credentialAllow,
      // Replay's own lines carry the step correlation ids (delete steps and the receipt), while the outer
      // rollback pair carries this call's, so the sink appends each entry as written and only marks audited.
      audit: (entry) => {
        this.#append(entry);
        markAudited();
      },
      mutationGate: () => this.deps.controller.mutationGate(),
      dispatcherCall: (tool, correlationId) =>
        this.call(tool, {
          correlationId,
          ...(scope.upId === undefined ? {} : { upId: scope.upId }),
          ...(scope.graphId === undefined ? {} : { graphId: scope.graphId }),
          ...(scope.tenancy === undefined ? {} : { tenancy: scope.tenancy }),
          ...(principal === undefined ? {} : { principal }),
        }),
    };
  }

  // A dry run returns the plan and mutates nothing. An executed rollback re-derives the plan inside
  // executeRollback and refuses on a digest mismatch (ROLLBACK_REFUSED), so the plan derived here is the
  // confirmation the execution replays. A blocked replay is the returned receipt, not a refusal.
  async #rollback(params: RollbackParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "rollback",
      null,
      scope,
      async (): Promise<RollbackToolValue> => {
        const toSeq = this.#resolveRollbackToSeq(params);
        const plan = planRollback({ stateDir: this.deps.stateDir, sessionId: this.deps.sessionId, toSeq });
        if (params.dryRun === true) {
          return { dryRun: true, plan };
        }
        const receipt = await executeRollback({
          stateDir: this.deps.stateDir,
          sessionId: this.deps.sessionId,
          toSeq,
          planDigest: plan.digest,
          deps: this.#replayDeps(scope, markAudited),
        });
        return { dryRun: false, receipt };
      },
      markAudited,
    );
    return { outcome: "done", tool: "rollback", value };
  }

  // Heal (Phase 94) runs the bounded diagnose-and-repair loop between its audit pair, like the
  // checkpoint tools: the loop bounds its own rounds, so it is not wrapped in TOOL_CALL_TIMEOUT_MS
  // (abandoning the await would leave a repair half-applied while the caller was told it timed out).
  // An unhealthy report is a done outcome, never a refusal: the remaining ids are the result.
  async #heal(params: HealParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const value = await this.#audited(
      "heal",
      null,
      scope,
      async (): Promise<HealReport> => {
        const dryRun = params.dryRun === true;
        if (this.deps.heal !== undefined) {
          return this.deps.heal(dryRun);
        }
        return runHeal({
          stateDir: this.deps.stateDir,
          env: {},
          workspace: this.deps.boundRoot.realPath,
          dryRun,
        });
      },
      markAudited,
    );
    return { outcome: "done", tool: "heal", value };
  }

  // The git tool (P-SPE-26, ruling B): its state and gate stages run inside its handler
  // (src/tools/git.ts) with the dispatcher's audit pair supplied here. A pathspec carrying
  // a live grant's grants/<id8>/ prefix routes the whole call to that grant's root, with
  // the prefix stripped from every pathspec (Realm for AI Surfaces): the grant roots are
  // additional allowed roots under the same routing prefix as the file tools. A mutating
  // op against a read-only grant is refused POLICY_DENIED here, before the handler runs,
  // so it writes no admission line — the file tools' scope posture.
  async #git(params: GitParams, scope: CallScope, markAudited: () => void): Promise<ToolOutcome> {
    const pathspecs: readonly string[] = [
      ...(params.path === undefined ? [] : [params.path]),
      ...(params.paths ?? []),
    ];
    const routes = pathspecs.map((pathspec) => this.#grantRoute(pathspec));
    const routedGrants = routes.filter(
      (candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined,
    );
    // Mixed roots refuse (F-3): a call naming both a grant and any other root (a
    // workspace pathspec, another grant, or an unknown grants/ prefix) must not be
    // silently retargeted onto the grant root.
    if (
      routedGrants.length > 0 &&
      (routedGrants.length !== pathspecs.length || new Set(routedGrants.map((entry) => entry.grant.id)).size !== 1)
    ) {
      throw makeRealmError("POLICY_DENIED");
    }
    const route = routedGrants[0];
    if (route !== undefined && route.grant.scope === "read-only" && gitClassOf(params.op) !== "read") {
      throw makeRealmError("POLICY_DENIED");
    }
    // Each pathspec strips through its own route's remainder (F-4): the grant root
    // itself ('grants/<id8>', remainder '.') reaches git as '.', never unstripped.
    const strip = (pathspec: string, index: number): string => routes[index]?.remainder ?? pathspec;
    const routedParams: GitParams =
      route === undefined
        ? params
        : {
            ...params,
            ...(params.path === undefined ? {} : { path: strip(params.path, 0) }),
            ...(params.paths === undefined
              ? {}
              : { paths: params.paths.map((spec, i) => strip(spec, (params.path === undefined ? 0 : 1) + i)) }),
          };
    const value = await executeGitCall(
      {
        boundRoot: route?.root ?? this.deps.boundRoot,
        policy: this.deps.policy,
        controller: this.deps.controller,
        ...(this.deps.runGit === undefined ? {} : { runGit: this.deps.runGit }),
        audited: (path, execute) =>
          this.#audited("git", null, route === undefined ? scope : { ...scope, root: route.grant.id }, execute, markAudited, path),
      },
      routedParams,
    );
    return { outcome: "done", tool: "git", value };
  }

  // exec runs only while active, in both modes (D-89, D-109). The argv form and the shell form both
  // reach the runner through runSandboxExec, which runs the workload under the in-sandbox watchdog and
  // builds the pinned exec argv. The audit summary below comes from the caller's params, so the watchdog
  // never appears in an audit line. The dispatcher also bounds the call with TOOL_CALL_TIMEOUT_MS, so a
  // runner that ignores its own deadline still returns TOOL_TIMEOUT. run_code reaches the same path with the
  // argv of the in-image launcher and its own audit summary, which never carries the code text.
  async #exec(
    tool: "exec" | "run_code",
    params: ExecParams,
    summary: ExecSummary,
    scope: CallScope,
    markAudited: () => void,
    lease?: CallLease,
  ): Promise<OpenShellRunOutcome> {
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
    // The queue wait above may have outlived the lease the call was admitted under: ask again before anything runs.
    lease?.recheck();
    return this.#audited(tool, summary, scope, () =>
      withTimeout(this.#runBudgeted(workload, lease), TOOL_CALL_TIMEOUT_MS, "TOOL_TIMEOUT")
    , markAudited);
  }

  // One exec under the session's exec wall-clock budget, when the policy sets one (E15): the runner deadline, and so the
  // in-sandbox watchdog built from it, is the smaller of the dispatcher's bound and execWallMs.
  #runBudgeted(workload: readonly string[], lease?: CallLease): Promise<OpenShellRunOutcome> {
    const defaultMs = Math.min(TOOL_CALL_TIMEOUT_MS - EXEC_RUNNER_MARGIN_MS, lease?.remainingMs() ?? Infinity);
    const run = (deadlineMs: number): Promise<OpenShellRunOutcome> =>
      runSandboxExec(this.deps.runOpenShell, this.deps.sessionId, workload, deadlineMs);
    return this.deps.budgets === undefined ? run(defaultMs) : this.deps.budgets.runExec(defaultMs, run);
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
    tool: ToolName,
    execSummary: ExecSummary | null,
    scope: CallScope,
    execute: () => Promise<T>,
    markAudited: () => void,
    path?: string,
  ): Promise<T> {
    const base: AuditEntryInput = {
      sessionId: this.deps.sessionId,
      tool,
      outcome: "ok",
      ...scope,
      ...(execSummary === null ? {} : { execSummary }),
      ...(path === undefined ? {} : { path }),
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

// The in-image launcher that run_code invokes: language, then --code <text> or --file <path>, then -- and the program args.
const RUN_CODE_LAUNCHER = "/usr/local/lib/realm/run-code";

function runCodeArgv(params: RunCodeParams): readonly string[] {
  const source = params.code === undefined ? ["--file", params.path ?? ""] : ["--code", params.code];
  const args = params.args ?? [];
  return [RUN_CODE_LAUNCHER, params.language, ...source, ...(args.length === 0 ? [] : ["--", ...args])];
}
