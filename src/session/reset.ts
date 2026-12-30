// The Great-Reset machinery (Realm 20, E18, SPE-51402): reset ONE session's sandbox to a pristine state behind a clean
// preservation inventory, with a journal and a rollback. This module builds and proves the machinery; running a reset
// against a live sandbox is an owner operation, and a reset of the whole estate is unrepresentable here: every entry point
// takes its target through parseResetTarget (src/core/reset-contract.ts), which accepts exactly one session id and refuses a
// list, a wildcard and a set word such as "all", and the target must be the one session the caller's workspace entry names.
//
// The reset is a state machine over six steps (RESET_STEPS), driven from a journal (reset-journal.ts) that is published
// atomically after every step:
//
//   stop      stop the session's sandbox through the daemon (the lifecycle contract's unbound state);
//   snapshot  take the pre-reset boundary snapshot (phase `reset`, label `<resetId>-pre`) and record it in the lineage;
//   recreate  create a fresh sandbox from the pinned image digest (the daemon's up);
//   restore   put the workspace back from the snapshot when the new sandbox changed it (stop, restore, start again);
//   verify    the workspace equals the inventory, the lineage and the audit chain still verify, the policy, image and
//             preserved scratch are unchanged, and a new binding receipt is issued and accepted;
//   commit    append the `reset` lineage node, issue the reset receipt, close the audit pair.
//
// A fresh run first asks whether the host's side of the binding is live, and is refused (RESET_REFUSED) when it is not: verify
// could not issue its receipt, after the sandbox had already been destroyed.
//
// The stop precedes the snapshot (the checkpoint library refuses to snapshot or restore a running sandbox), and the restore
// follows the recreate (only the fresh sandbox's start can change the workspace). Any failure at or after the first step
// triggers the rollback: stop whatever runs now, put the workspace back from the pre-reset snapshot when its digest differs
// from the inventory, start the sandbox again if it was running before, and record `rolled-back` with the failed step and
// code. A rollback that itself fails leaves `rollback-failed`, the journal and the snapshot, for `realm reset rollback`.
//
// Resumability. A step is journalled `done` only after its effect happened, and every step is idempotent: the stop and the
// start are idempotent ports, the boundary snapshot is idempotent per (phase, label), the restore runs only while the
// digest differs, the verify only reads and issues a receipt, and the lineage reset node is found by its label before it is
// added. A run that finds a `running` journal and the same confirmation continues from the first pending step. The audit
// begin and end lines are written once each and flagged after; a crash between a line and its flag repeats the line on the
// resume, so the pair is at-least-once, never missing.
//
// Concurrency. The journal write names the content it replaces, so two runs on one session cannot both advance: the second
// write is refused. That guards the journal, not the effects, which run before the write; so `runReset` and `rollbackReset`
// hold the session's exclusive reset lock (reset-lock.ts) for the whole run, and a second run or a rollback that races a
// running reset is refused LOCK_CONFLICT before it stops, starts or restores anything (FF-S-8). The library calls take their
// own session lock.
//
// The lease fence (FF-S-10). A caller passes `deps.fence`, which refuses (the lease codes) when the session's lease is held
// by another driver. It runs under the lock, before the first effect of a run, a resume or a rollback, never between steps:
// the stop step ends the session's lease with the session, so a token presented after it would read as stale.

import { checkAuditFile } from "../audit/chain.js";
import { appendAudit } from "../audit/log.js";
import { verifyBindingReceipt, type BindingReceipt, type ReceiptAuthority } from "../core/binding-receipt.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import {
  issueResetReceipt,
  parseResetTarget,
  resetIdOf,
  NOT_PRESERVED_IN_SANDBOX,
  RESET_STEPS,
  verifyResetReceipt,
  type PreservationInventory,
  type ResetReceiptVerdict,
  type ResetStep,
  type ScratchItem,
} from "../core/reset-contract.js";
import { withTimeout } from "../core/timeout.js";
import { withResetLock } from "./reset-lock.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import type { SandboxRunning } from "./checkpoint.js";
import type { SnapshotAdmission } from "../budgets/snapshot-admission.js";
import { restoreRecorded, takeBoundarySnapshot, type BoundaryResult } from "./checkpoint-lineage.js";
import { LineageStore, type LineageStoreOptions } from "./lineage.js";
import {
  auditFileOf,
  checkpointEntriesDigestOf,
  collectInventory,
  workspaceDigestOf,
  type InventoryFinding,
  type ResetFacts,
} from "./reset-inventory.js";
import {
  listResetJournals,
  PENDING_STEPS,
  ResetJournalStore,
  type ResetFailure,
  type ResetJournal,
  type ResetState,
  type StepStatus,
} from "./reset-journal.js";
import type { WorkspaceEntry } from "./workspace-registry.js";

// The phase of the pre-reset boundary snapshot and of the lineage reset node.
const RESET_PHASE = "reset";
const SHA256_HEX = /^[0-9a-f]{64}$/;

// The bounds of the async boundaries of a reset, in milliseconds. The defaults sit above the daemon's own bounds for the
// same operation (down 70 s of teardown, up 230 s of startup budget, a boundary snapshot three 300 s library steps), so the
// daemon's refusal is the one an operator sees; a test passes short bounds to prove a hung port is bounded.
export interface ResetBounds {
  readonly readMs: number;
  readonly stopMs: number;
  readonly startMs: number;
  readonly checkpointMs: number;
}

const DEFAULT_BOUNDS: ResetBounds = { readMs: 30_000, stopMs: 150_000, startMs: 270_000, checkpointMs: 1_020_000 };

// The two checkpoint operations a reset needs. libraryCheckpointOps binds them to the checkpoint library and the lineage.
export interface ResetCheckpointOps {
  // The idempotent pre-reset boundary snapshot of the workspace (the sandbox must be stopped).
  readonly snapshot: (label: string) => Promise<BoundaryResult>;
  // Puts the workspace back from a checkpoint (the sandbox must be stopped) and records a restore node.
  readonly restore: (checkpointId: string) => Promise<void>;
}

// Everything a reset does to or asks of the world outside the state directory. The production ports are the daemon (down,
// up, status) and the preflight service; the tests' ports are a fake driver.
export interface ResetPorts {
  // Whether the session's sandbox runs now.
  readonly sandboxActive: (sessionId: string) => Promise<boolean>;
  // Stops the session's sandbox. Idempotent: a sandbox that is already stopped is not an error.
  readonly stopSandbox: (sessionId: string) => Promise<void>;
  // Creates a fresh sandbox from the pinned image and starts it. Idempotent; reports the image digest it was created from.
  // `imageDigest` is the digest-pinned reference (name@sha256:digest) the sandbox was created from.
  readonly startSandbox: (sessionId: string) => Promise<{ readonly imageDigest: string }>;
  // The sha256 of the policy file and the digest-pinned image reference of the configuration.
  readonly readFacts: () => Promise<ResetFacts>;
  // The scratch items the operator marked preserved, each with the sha256 of its content.
  readonly readScratch: (sessionId: string) => Promise<readonly ScratchItem[]>;
  // Whether the host's side of the session's binding is live now (the designated broker, or a live attach of the host),
  // whatever the sandbox's state. Read-only. A fresh run asks before its first effect.
  readonly bindingReachable: (sessionId: string) => Promise<boolean>;
  // Issues a binding receipt through the preflight service (src/cli/preflight.ts); a failed evaluation rejects.
  readonly issueBindingReceipt: (workspaceRoot: string, sessionId: string) => Promise<BindingReceipt>;
  // The facts the receipt verdict needs besides the receipt itself: whether the seam accepts the receipt's binding as live now
  // (the preflight `--verify` path re-evaluates the daemon session and the host's binding), and the verifier's own authority
  // (the key it trusts and the session's binding instance now).
  readonly bindingPresentation: (receipt: BindingReceipt) => Promise<{ readonly live: boolean; readonly authority: ReceiptAuthority }>;
  readonly checkpoints: ResetCheckpointOps;
}

export interface ResetDeps {
  readonly stateRoot: string;
  // The one session's workspace entry: the reset's only scope.
  readonly entry: WorkspaceEntry;
  readonly ports: ResetPorts;
  readonly now: () => Date;
  readonly bounds?: Partial<ResetBounds>;
  readonly lineage?: LineageStoreOptions;
  // The session lease fence (FF-S-10): throws the typed lease refusal when the session's lease is held by a driver other than the
  // caller. Run once at the start of a run, a resume and a rollback, before any effect. Absent, no fence is applied.
  readonly fence?: () => void;
  // Test seam. Awaited after a step's journal write; a throw ends the run there without a rollback, as a crash would.
  readonly afterStep?: (step: ResetStep) => void | Promise<void>;
}

// Binds the two checkpoint operations to the checkpoint library: the boundary snapshot and the recorded restore, for one
// session, under the stopped-sandbox proof the caller supplies.
export function libraryCheckpointOps(args: {
  readonly stateRoot: string;
  readonly entry: WorkspaceEntry;
  readonly sandboxRunning: SandboxRunning;
  readonly quota?: QuotaLimits;
  // The disk-budget admission of the pre-reset snapshot (E15): a reset's snapshot is held to diskMb like any other.
  readonly admit?: SnapshotAdmission;
  readonly lineage?: LineageStoreOptions;
}): ResetCheckpointOps {
  const { stateRoot, entry, sandboxRunning, quota, admit, lineage } = args;
  return {
    snapshot: (label) =>
      takeBoundarySnapshot({
        entry,
        stateRoot,
        sandboxRunning,
        phase: RESET_PHASE,
        label,
        ...(quota === undefined ? {} : { quota }),
        ...(admit === undefined ? {} : { admit }),
        ...(lineage === undefined ? {} : { lineage }),
      }),
    restore: async (checkpointId) => {
      await restoreRecorded({
        entry,
        stateRoot,
        sandboxRunning,
        checkpointId,
        ...(lineage === undefined ? {} : { lineage }),
      });
    },
  };
}

// ---- Plan ----------------------------------------------------------------------------------------------------------

export interface ResetStepPlan {
  readonly step: ResetStep;
  readonly description: string;
}

const STEP_PLAN: readonly ResetStepPlan[] = [
  { step: "stop", description: "stop the session's sandbox through the daemon" },
  { step: "snapshot", description: "take the pre-reset boundary snapshot and record it in the checkpoint lineage" },
  { step: "recreate", description: "create a fresh sandbox from the pinned image digest" },
  { step: "restore", description: "put the workspace back from the snapshot if the new sandbox changed it" },
  {
    step: "verify",
    description: "check workspace, lineage, audit chain, policy, image and scratch, then issue and check a new binding receipt",
  },
  { step: "commit", description: "record the reset node in the lineage, issue the reset receipt and close the audit pair" },
];

export type ResetPlan =
  | {
      readonly clean: true;
      readonly sessionId: string;
      readonly resetId: string;
      readonly inventory: PreservationInventory;
      readonly sandboxActive: boolean;
      // The in-sandbox state the reset destroys and does not restore (FF-S-9): the inventory preserves the workspace and the
      // records outside the sandbox only, so this is what an operator loses.
      readonly notPreserved: readonly { readonly id: string; readonly description: string }[];
      readonly steps: readonly ResetStepPlan[];
      // The journal of an unfinished reset of this session, if one exists: it must be resumed or rolled back first.
      readonly unfinished?: ResetStatusEntry;
    }
  | { readonly clean: false; readonly sessionId: string; readonly findings: readonly InventoryFinding[] };

export interface ResetOutcome {
  readonly outcome: "committed" | "rolled-back";
  readonly journal: ResetJournal;
}

export interface ResetStatusEntry {
  readonly sessionId: string;
  readonly resetId: string;
  readonly state: ResetState;
  readonly inventoryDigest: string;
  readonly steps: Readonly<Record<ResetStep, StepStatus>>;
  readonly failure?: ResetFailure;
  readonly rollbackError?: ErrorCode;
  // The verdict of the self-verifying reset receipt of a committed reset.
  readonly receipt?: { readonly digest: string; readonly verdict: ResetReceiptVerdict };
  readonly startedAt: string;
  readonly updatedAt: string;
}

function boundsOf(deps: ResetDeps): ResetBounds {
  return { ...DEFAULT_BOUNDS, ...deps.bounds };
}

// Runs one async boundary under its bound. A synchronous throw of the work is a rejection like any other.
function within<T>(work: () => Promise<T>, ms: number): Promise<T> {
  return withTimeout(Promise.resolve().then(work), ms, "TOOL_TIMEOUT");
}

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

// The target of a call: exactly one session id (parseResetTarget), and the one the caller's entry names.
function targetOf(deps: ResetDeps, target: unknown): string {
  const sessionId = parseResetTarget(target);
  if (sessionId !== deps.entry.sessionId) {
    throw makeRealmError("RESET_REFUSED");
  }
  return sessionId;
}

// A journal field that an earlier step must have set: absent means the journal is not one this machinery wrote.
function recorded<T>(value: T | undefined): T {
  if (value === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function summarize(journal: ResetJournal): ResetStatusEntry {
  const { receipt } = journal;
  return {
    sessionId: journal.sessionId,
    resetId: journal.resetId,
    state: journal.state,
    inventoryDigest: journal.inventory.digest,
    steps: journal.steps,
    ...(journal.failure === undefined ? {} : { failure: journal.failure }),
    ...(journal.rollbackError === undefined ? {} : { rollbackError: journal.rollbackError }),
    ...(receipt === undefined
      ? {}
      : {
          receipt: {
            digest: receipt.digest,
            verdict: verifyResetReceipt(receipt, {
              sessionId: journal.sessionId,
              workspaceRoot: journal.inventory.workspaceRoot,
              inventoryDigest: journal.inventory.digest,
            }),
          },
        }),
    startedAt: journal.startedAt,
    updatedAt: journal.updatedAt,
  };
}

// Reads the inventory and describes the steps. Read-only: it calls no port that mutates, writes no file and creates no
// directory. A dirty inventory is reported as findings, not thrown, so the operator sees all of them.
export async function planReset(deps: ResetDeps, target: unknown): Promise<ResetPlan> {
  const sessionId = targetOf(deps, target);
  const bounds = boundsOf(deps);
  const { ports } = deps;
  const outcome = await collectInventory({
    stateRoot: deps.stateRoot,
    entry: deps.entry,
    readFacts: () => ports.readFacts(),
    readScratch: () => ports.readScratch(sessionId),
    readTimeoutMs: bounds.readMs,
    ...(deps.lineage === undefined ? {} : { lineage: deps.lineage }),
  });
  if (!outcome.clean) {
    return { clean: false, sessionId, findings: outcome.findings };
  }
  const journal = new ResetJournalStore(deps.stateRoot, sessionId).read();
  const sandboxActive = await within(() => ports.sandboxActive(sessionId), bounds.readMs);
  return {
    clean: true,
    sessionId,
    resetId: resetIdOf(sessionId, outcome.inventory.digest),
    inventory: outcome.inventory,
    sandboxActive,
    notPreserved: NOT_PRESERVED_IN_SANDBOX,
    steps: STEP_PLAN,
    ...(journal?.state === "running" ? { unfinished: summarize(journal) } : {}),
  };
}

// The journals, read-only: the one session's (a target) or every session's (no target).
export function resetStatus(stateRoot: string, target?: unknown): readonly ResetStatusEntry[] {
  if (target === undefined) {
    return listResetJournals(stateRoot).map(summarize);
  }
  const sessionId = parseResetTarget(target);
  const journal = new ResetJournalStore(stateRoot, sessionId).read();
  return journal === undefined ? [] : [summarize(journal)];
}

// ---- Run -----------------------------------------------------------------------------------------------------------

interface Context {
  readonly deps: ResetDeps;
  readonly sessionId: string;
  readonly bounds: ResetBounds;
  readonly store: ResetJournalStore;
}

function contextOf(deps: ResetDeps, sessionId: string): Context {
  return { deps, sessionId, bounds: boundsOf(deps), store: new ResetJournalStore(deps.stateRoot, sessionId) };
}

// Publishes a journal with a fresh update time and returns what was published.
function persist(ctx: Context, journal: ResetJournal): ResetJournal {
  const next: ResetJournal = { ...journal, updatedAt: ctx.deps.now().toISOString() };
  ctx.store.write(next);
  return next;
}

function completed(journal: ResetJournal, step: ResetStep): Readonly<Record<ResetStep, StepStatus>> {
  const steps: Record<ResetStep, StepStatus> = { ...journal.steps };
  steps[step] = "done";
  return steps;
}

// The reset.begin audit line, written once: the line first, the flag after. A line that cannot be written stops the run
// before anything is destroyed.
function openAudit(ctx: Context, journal: ResetJournal): ResetJournal {
  if (journal.audit.begin) {
    return journal;
  }
  appendAudit(ctx.deps.stateRoot, {
    sessionId: ctx.sessionId,
    tool: "reset.begin",
    outcome: "ok",
    phase: "admission",
    correlationId: journal.resetId,
    sha256: journal.inventory.digest,
  });
  return persist(ctx, { ...journal, audit: { ...journal.audit, begin: true } });
}

// The reset.end audit line, written once and only after a reset.begin: the outcome is "ok" or the code the reset ended on. The
// line of a committed reset carries the reset receipt's digest (the anchor `realm reset verify` looks for, FF-R-5); any other
// ending carries the inventory digest, as the begin line does.
function closeAudit(ctx: Context, journal: ResetJournal, outcome: "ok" | ErrorCode): ResetJournal {
  if (journal.audit.end || !journal.audit.begin) {
    return journal;
  }
  appendAudit(ctx.deps.stateRoot, {
    sessionId: ctx.sessionId,
    tool: "reset.end",
    outcome,
    phase: "result",
    correlationId: journal.resetId,
    sha256: outcome === "ok" && journal.receipt !== undefined ? journal.receipt.digest : journal.inventory.digest,
  });
  return persist(ctx, { ...journal, audit: { ...journal.audit, end: true } });
}

// The result of a journal that is already terminal: closes an audit pair a crash left open, then reports the outcome.
function settled(ctx: Context, journal: ResetJournal): ResetOutcome {
  if (journal.state === "committed") {
    return { outcome: "committed", journal: closeAudit(ctx, journal, "ok") };
  }
  if (journal.state === "rolled-back") {
    return { outcome: "rolled-back", journal: closeAudit(ctx, journal, "RESET_ROLLED_BACK") };
  }
  throw makeRealmError("RESET_REFUSED");
}

// Runs the reset the confirmation names. The confirmation is the inventory digest `plan` printed: a fresh run recomputes the
// inventory and refuses unless it is clean and its digest equals the confirmation, so a plan that went stale (any preserved
// fact changed since) cannot run. A run that finds an unfinished journal of the same confirmation resumes it; a journal that
// is already terminal for the same confirmation reports its outcome without doing anything.
export async function runReset(deps: ResetDeps, target: unknown, confirm: string): Promise<ResetOutcome> {
  const sessionId = targetOf(deps, target);
  if (!SHA256_HEX.test(confirm)) {
    throw makeRealmError("RESET_REFUSED");
  }
  return await withResetLock(deps.stateRoot, sessionId, () => {
    deps.fence?.();
    return runLocked(deps, sessionId, confirm);
  });
}

// The body of runReset, run under the session's reset lock and after the lease fence.
async function runLocked(deps: ResetDeps, sessionId: string, confirm: string): Promise<ResetOutcome> {
  const ctx = contextOf(deps, sessionId);
  const existing = ctx.store.read();
  if (existing !== undefined) {
    if (existing.state === "running") {
      if (existing.inventory.digest !== confirm) {
        throw makeRealmError("RESET_REFUSED");
      }
      // A journal that already records a failure was interrupted in its rollback: the resume finishes the rollback.
      return existing.failure === undefined ? drive(ctx, existing) : rollBack(ctx, existing, existing.failure);
    }
    if (existing.state === "rollback-failed") {
      throw makeRealmError("RESET_REFUSED");
    }
    if (existing.inventory.digest === confirm) {
      return settled(ctx, existing);
    }
  }
  const outcome = await collectInventory({
    stateRoot: deps.stateRoot,
    entry: deps.entry,
    readFacts: () => deps.ports.readFacts(),
    readScratch: () => deps.ports.readScratch(sessionId),
    readTimeoutMs: ctx.bounds.readMs,
    ...(deps.lineage === undefined ? {} : { lineage: deps.lineage }),
  });
  if (!outcome.clean) {
    throw makeRealmError("RESET_INVENTORY_DIRTY");
  }
  const { inventory } = outcome;
  if (inventory.digest !== confirm) {
    throw makeRealmError("RESET_REFUSED");
  }
  // Verify issues a binding receipt after the sandbox is destroyed: a binding that cannot be had is refused before that.
  if (!(await within(() => deps.ports.bindingReachable(sessionId), ctx.bounds.readMs))) {
    throw makeRealmError("RESET_REFUSED");
  }
  const sandboxWasActive = await within(() => deps.ports.sandboxActive(sessionId), ctx.bounds.readMs);
  const startedAt = deps.now().toISOString();
  const fresh: ResetJournal = {
    schema: 1,
    resetId: resetIdOf(sessionId, inventory.digest),
    sessionId,
    state: "running",
    inventory,
    sandboxWasActive,
    steps: PENDING_STEPS,
    audit: { begin: false, end: false },
    startedAt,
    updatedAt: startedAt,
  };
  ctx.store.write(fresh);
  return drive(ctx, fresh);
}

// Runs the pending steps in order. A failing step rolls back; a throw from the afterStep seam, which stands for a crash,
// leaves the journal as published.
async function drive(ctx: Context, start: ResetJournal): Promise<ResetOutcome> {
  let journal = openAudit(ctx, start);
  for (const step of RESET_STEPS) {
    if (journal.steps[step] === "done") {
      continue;
    }
    try {
      journal = await executeStep(ctx, journal, step);
    } catch (error) {
      return rollBack(ctx, journal, { step, code: codeOf(error) });
    }
    await ctx.deps.afterStep?.(step);
  }
  // The audit pair closes after the committed journal is published, outside the rollback: a reset that committed is never
  // rolled back because its closing audit line failed; the next run of the same confirmation closes the pair.
  return { outcome: "committed", journal: closeAudit(ctx, journal, "ok") };
}

function executeStep(ctx: Context, journal: ResetJournal, step: ResetStep): Promise<ResetJournal> {
  switch (step) {
    case "stop":
      return stopStep(ctx, journal);
    case "snapshot":
      return snapshotStep(ctx, journal);
    case "recreate":
      return recreateStep(ctx, journal);
    case "restore":
      return restoreStep(ctx, journal);
    case "verify":
      return verifyStep(ctx, journal);
    case "commit":
      return Promise.resolve(commitStep(ctx, journal));
  }
}

async function stopSandbox(ctx: Context): Promise<void> {
  const { ports } = ctx.deps;
  await within(() => ports.stopSandbox(ctx.sessionId), ctx.bounds.stopMs);
  if (await within(() => ports.sandboxActive(ctx.sessionId), ctx.bounds.readMs)) {
    throw makeRealmError("AGENTOS_STOP_FAILED");
  }
}

// Starts the sandbox and holds it to the pinned image: a sandbox created from any other image is refused.
async function startSandbox(ctx: Context, inventory: PreservationInventory): Promise<string> {
  const started = await within(() => ctx.deps.ports.startSandbox(ctx.sessionId), ctx.bounds.startMs);
  if (started.imageDigest !== inventory.image) {
    throw makeRealmError("POLICY_DENIED");
  }
  return started.imageDigest;
}

async function stopStep(ctx: Context, journal: ResetJournal): Promise<ResetJournal> {
  await stopSandbox(ctx);
  return persist(ctx, { ...journal, steps: completed(journal, "stop") });
}

// The pre-reset snapshot must hold exactly the content the inventory promised to preserve; a workspace that changed since
// the confirmation (a writer outside the sandbox) refuses the reset before anything else is destroyed.
async function snapshotStep(ctx: Context, journal: ResetJournal): Promise<ResetJournal> {
  const result = await within(() => ctx.deps.ports.checkpoints.snapshot(`${journal.resetId}-pre`), ctx.bounds.checkpointMs);
  if (checkpointEntriesDigestOf(ctx.deps.stateRoot, ctx.sessionId, result.checkpointId) !== journal.inventory.workspace.digest) {
    throw makeRealmError("RESET_REFUSED");
  }
  return persist(ctx, {
    ...journal,
    steps: completed(journal, "snapshot"),
    snapshot: { checkpointId: result.checkpointId, nodeId: result.nodeId, contentDigest: result.contentDigest },
  });
}

async function recreateStep(ctx: Context, journal: ResetJournal): Promise<ResetJournal> {
  const imageDigest = await startSandbox(ctx, journal.inventory);
  return persist(ctx, { ...journal, steps: completed(journal, "recreate"), imageDigest });
}

// Puts the workspace back from the pre-reset snapshot, but only when the tree differs from the inventory: a tree that
// already equals it needs nothing, which also makes a repeated step harmless. The library refuses a restore while a sandbox
// runs, so a running sandbox is stopped first and started again after.
async function restoreStep(ctx: Context, journal: ResetJournal): Promise<ResetJournal> {
  const expected = journal.inventory.workspace.digest;
  if ((await workspaceDigestOf(ctx.deps.entry)).digest !== expected) {
    const snapshot = recorded(journal.snapshot);
    await stopSandbox(ctx);
    await within(() => ctx.deps.ports.checkpoints.restore(snapshot.checkpointId), ctx.bounds.checkpointMs);
    if ((await workspaceDigestOf(ctx.deps.entry)).digest !== expected) {
      throw makeRealmError("RESET_INVENTORY_DIRTY");
    }
    await startSandbox(ctx, journal.inventory);
  }
  return persist(ctx, { ...journal, steps: completed(journal, "restore") });
}

// The verify step: every fact the inventory promised, read again, then the new binding receipt.
async function verifyStep(ctx: Context, journal: ResetJournal): Promise<ResetJournal> {
  const { deps, sessionId } = ctx;
  const { inventory } = journal;
  const dirty = (): RealmError => makeRealmError("RESET_INVENTORY_DIRTY");

  if ((await workspaceDigestOf(deps.entry)).digest !== inventory.workspace.digest) {
    throw dirty();
  }
  const lineage = new LineageStore(deps.stateRoot, sessionId, deps.lineage);
  if (!lineage.verify().ok || lineage.nodeOfCheckpoint(recorded(journal.snapshot).checkpointId) === undefined) {
    throw dirty();
  }
  const facts = await within(() => deps.ports.readFacts(), ctx.bounds.readMs);
  if (facts.policySha256 !== inventory.policySha256 || facts.image !== inventory.image) {
    throw dirty();
  }
  const scratch = await within(() => deps.ports.readScratch(sessionId), ctx.bounds.readMs);
  const expectedScratch = inventory.scratch.map((item) => `${item.name}:${item.sha256}`).sort();
  const actualScratch = scratch.map((item) => `${item.name}:${item.sha256}`).sort();
  if (expectedScratch.length !== actualScratch.length || expectedScratch.some((item, index) => item !== actualScratch[index])) {
    throw dirty();
  }
  // The chain verifies, and the head the inventory pinned is still in it (an earlier tail or a rewritten line is a break).
  const auditCheck = checkAuditFile(auditFileOf(deps.stateRoot, sessionId), inventory.audit.head === null ? {} : { head: inventory.audit.head });
  if (!auditCheck.ok) {
    throw dirty();
  }
  if (!(await within(() => deps.ports.sandboxActive(sessionId), ctx.bounds.readMs))) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  const receipt = await within(() => deps.ports.issueBindingReceipt(inventory.workspaceRoot, sessionId), ctx.bounds.readMs);
  const presented = await within(() => deps.ports.bindingPresentation(receipt), ctx.bounds.readMs);
  const verdict = verifyBindingReceipt(receipt, {
    workspace: inventory.workspaceRoot,
    sessionId,
    now: deps.now(),
    bindingLive: presented.live,
    authority: presented.authority,
  });
  if (!verdict.accepted) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  return persist(ctx, { ...journal, steps: completed(journal, "verify"), bindingReceiptDigest: receipt.digest });
}

// Appends the reset node (found by its label when a crashed run already did), issues the reset receipt and publishes the
// committed journal.
function commitStep(ctx: Context, journal: ResetJournal): ResetJournal {
  const { deps, sessionId } = ctx;
  const snapshot = recorded(journal.snapshot);
  const bindingReceiptDigest = recorded(journal.bindingReceiptDigest);
  const lineage = new LineageStore(deps.stateRoot, sessionId, deps.lineage);
  const node =
    lineage.findReset(journal.resetId) ??
    lineage.add({
      kind: "reset",
      checkpointId: snapshot.checkpointId,
      contentDigest: snapshot.contentDigest,
      phase: RESET_PHASE,
      label: journal.resetId,
      receiptDigest: bindingReceiptDigest,
    }).node;
  const receipt = issueResetReceipt({
    resetId: journal.resetId,
    sessionId,
    workspaceRoot: journal.inventory.workspaceRoot,
    inventoryDigest: journal.inventory.digest,
    snapshot: { checkpointId: snapshot.checkpointId, contentDigest: snapshot.contentDigest },
    lineageNode: { id: node.id, hash: node.hash },
    bindingReceiptDigest,
    imageDigest: recorded(journal.imageDigest),
    completedAt: deps.now(),
  });
  return persist(ctx, { ...journal, state: "committed", steps: completed(journal, "commit"), receipt });
}

// ---- Rollback ------------------------------------------------------------------------------------------------------

// Whether a step can write the workspace: the stop step only stops the sandbox, and the snapshot step writes only the
// checkpoint directory; every later step runs or restores into the tree. A new step must declare itself here.
const STEP_WRITES_WORKSPACE: Readonly<Record<ResetStep, boolean>> = {
  stop: false,
  snapshot: false,
  recreate: true,
  restore: true,
  verify: true,
  commit: true,
};

// Whether a step that may write the workspace has run: finished, or the step that failed (a crash or a failure mid-step
// may have left part of its writes).
function resetMayHaveWritten(journal: ResetJournal): boolean {
  return RESET_STEPS.some(
    (step) => STEP_WRITES_WORKSPACE[step] && (journal.steps[step] === "done" || journal.failure?.step === step),
  );
}

// Puts the session back as it was: nothing of the reset's sandbox runs, the workspace equals the inventory (restored from the
// pre-reset snapshot when it does not), and the sandbox runs again if it ran before the reset.
async function undoEffects(ctx: Context, journal: ResetJournal): Promise<void> {
  const { deps } = ctx;
  let active = await within(() => deps.ports.sandboxActive(ctx.sessionId), ctx.bounds.readMs);
  // Once the stop step completed, a sandbox that runs is the reset's own fresh one.
  if (active && journal.steps.stop === "done") {
    await stopSandbox(ctx);
    active = false;
  }
  const expected = journal.inventory.workspace.digest;
  // A tree that differs from the inventory while no snapshot is journalled and only steps that never write the workspace
  // have run was changed by a writer outside the reset: there is nothing of the reset's to restore, and demanding a snapshot
  // would wedge the rollback in `rollback-failed` with the sandbox left stopped. Once a step that may write the workspace has
  // run, a differing tree is restored from the snapshot, and a journal without one fails the rollback closed (SCHEMA_INVALID).
  const externalOnly = journal.snapshot === undefined && !resetMayHaveWritten(journal);
  if (!externalOnly && (await workspaceDigestOf(deps.entry)).digest !== expected) {
    const snapshot = recorded(journal.snapshot);
    if (active) {
      await stopSandbox(ctx);
      active = false;
    }
    await within(() => deps.ports.checkpoints.restore(snapshot.checkpointId), ctx.bounds.checkpointMs);
    if ((await workspaceDigestOf(deps.entry)).digest !== expected) {
      throw makeRealmError("RESET_INVENTORY_DIRTY");
    }
  }
  if (journal.sandboxWasActive && !active) {
    await within(() => deps.ports.startSandbox(ctx.sessionId), ctx.bounds.startMs);
  }
}

// Records the failure, undoes the reset's effects and records `rolled-back`; an undo that fails leaves `rollback-failed`
// and RESET_ROLLBACK_FAILED. A journal write that fails here leaves the last published journal, still `running` or
// `rollback-failed`, so `realm reset rollback` can finish the job.
async function rollBack(ctx: Context, journal: ResetJournal, failure: ResetFailure): Promise<ResetOutcome> {
  const failed = persist(ctx, { ...journal, failure });
  try {
    await undoEffects(ctx, failed);
  } catch (error) {
    const rollbackError = codeOf(error);
    const stuck = persist(ctx, { ...failed, state: "rollback-failed", rollbackError });
    closeAudit(ctx, stuck, "RESET_ROLLBACK_FAILED");
    throw makeRealmError("RESET_ROLLBACK_FAILED", rollbackError);
  }
  const rolledBack = persist(ctx, { ...failed, state: "rolled-back" });
  return { outcome: "rolled-back", journal: closeAudit(ctx, rolledBack, "RESET_ROLLED_BACK") };
}

// The operator's rollback of an unfinished or stuck reset. An unfinished (`running`) reset is rolled back as if its next
// step had failed; a `rollback-failed` one retries the undo; a `rolled-back` one reports itself; a committed reset is not
// rolled back (RESET_REFUSED), and neither is a session that has no journal.
export async function rollbackReset(deps: ResetDeps, target: unknown): Promise<ResetOutcome> {
  const sessionId = targetOf(deps, target);
  return await withResetLock(deps.stateRoot, sessionId, () => {
    deps.fence?.();
    return rollbackLocked(deps, sessionId);
  });
}

// The body of rollbackReset, run under the session's reset lock and after the lease fence.
async function rollbackLocked(deps: ResetDeps, sessionId: string): Promise<ResetOutcome> {
  const ctx = contextOf(deps, sessionId);
  const journal = ctx.store.read();
  if (journal === undefined || journal.state === "committed") {
    throw makeRealmError("RESET_REFUSED");
  }
  if (journal.state === "rolled-back") {
    return settled(ctx, journal);
  }
  const pending = RESET_STEPS.find((step) => journal.steps[step] === "pending") ?? "commit";
  return rollBack(ctx, journal, journal.failure ?? { step: pending, code: "RESET_ROLLED_BACK" });
}
