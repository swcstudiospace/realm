// Startup maintenance (D-1409): the selective reap, the registry cleanup, the orphan temp-file sweep and the audit
// reconciliation, run before the gate opens, then the hydration of the adopted sessions while the daemon serves. startDaemon
// supplies the container seams, the store and the hydration; this module owns the order of the steps, their shared budget
// and the report they produce (CRASH-01, CRASH-02, CRASH-04).

import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { appendAudit } from "../audit/log.js";
import { reconcileAuditLogs } from "../audit/reconcile.js";
import type { Policy, SessionRecord } from "../contract/validate.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { withTimeout } from "../core/timeout.js";
import { errnoOf } from "../fs/canonicalize.js";
import { bindRoot, isInsideRoot, type PinnedRoot } from "../fs/root.js";
import { DEFAULT_SWEEP_DEADLINE_MS, ORPHAN_TEMP_MIN_AGE_MS, sweepOrphanTempFiles, type TempSweepAuditEntry } from "../fs/temp-sweep.js";
import { hydrateAdopted } from "../lifecycle/adoption.js";
import { storedPinOf } from "../lifecycle/session-state.js";
import type { Logger } from "../observe/logger.js";
import { sandboxBindingOf } from "../runtime/driver/sandbox-binding.js";
import type { HardeningBinding } from "../runtime/hardening.js";
import { isRealmSandboxName, OPENSHELL_SANDBOX_NAME_LABEL_KEY, realmSandboxName } from "../runtime/openshell.js";
import { type SessionContainers, type SessionProperty, verdictOf } from "../runtime/session-execution.js";
import { listRealmContainers, SWEEP_CALL_TIMEOUT_MS } from "../runtime/sweep.js";
import { sessionsDirOf } from "../session/paths.js";
import {
  reapStartupSelective,
  type InspectedCandidate,
  type ReapCandidate,
  type ReapInspection,
  type ReapVerdict,
  type SelectiveReapDeps,
  type SelectiveReapResult,
} from "../session/reap.js";
import { QUARANTINE_RETENTION_MS, type SessionStore } from "../session/store.js";
import { sweepCleanRoomStages } from "../session/clean-room-stage.js";
import { listWorkspaceEntryIds, removeWorkspaceEntry } from "../session/workspace-registry.js";
import type { ControlSelection } from "./channel.js";
import type { ReconcileSeedOutcome } from "./reconcile.js";
import { codeOf, type ResolvedSelection } from "./sessions.js";

// The budget of the startup temp-file sweep and audit reconciliation together, counted from the end of the reap. Both are
// optional cleanup, so a large workspace or audit history must not keep clients waiting: the work that does not fit is
// reported as unfinished and a later start finishes it. The gate opens once this work is done: the reconciliation needs no call in flight.
export const STARTUP_MAINTENANCE_BUDGET_MS = 10_000;

// The depth bound of the startup sweep's walk of the policy's workspace roots (the admission
// ceiling), in directory levels below the root. The recorded workspaces and the state roots
// are walked unbounded; see the sweep block in runStartupMaintenance for why the ceiling is
// bounded explicitly instead of walked in full.
export const POLICY_SWEEP_MAX_DEPTH = 2;

// What the startup maintenance did, handed to onStartup. The stable seam for the startup log line (Phases 17 and 19 reshape
// the reap and the logger, not this object). `failures` counts the maintenance steps that threw and the entries the sweeps
// report as failed; a failure never aborts the start.
export interface StartupReport {
  // The ids of the realm containers the reap removed and proved gone, in removal order.
  readonly containerIds: readonly string[];
  readonly containersRemoved: number;
  readonly recordsDeleted: number;
  // Records the reap quarantined instead of deleting (their containers were gone at startup).
  // They survive under the sessions directory's quarantine subdirectory and are recoverable.
  readonly recordsQuarantined?: number;
  // Quarantined records the startup prune removed past retention. Always set (0 when none) by startup itself.
  readonly quarantinePruned?: number;
  // The sessions the reap adopted: their containers and records were kept. Each is hydrated after the gate opens.
  readonly adopted: number;
  // One entry per container in containerIds, in no particular order: the container id and its RemovalCause, separated by one space.
  // Empty when the reap failed, because the reap then returns no result to read the causes from.
  readonly removedCauses: readonly string[];
  // The containers of the sessions the reap adopted, in adoption order. Each is hydrated after the gate opens.
  readonly adoptedContainerIds: readonly string[];
  // One entry per removal whose own failure carried a catalogue code, and whose container a later listing proved gone: the container
  // id and that code, separated by one space. Empty when the reap failed, as removedCauses is.
  readonly removalCodes: readonly string[];
  readonly tempFilesRemoved: number;
  readonly auditLinesReconciled: number;
  // True when the temp-file sweep stopped at its wall or entry bound before it had seen every directory.
  readonly truncated: boolean;
  // The sweep roots the budget left unfinished (the root being walked when it ran out, and every root not reached), as paths.
  readonly unfinishedSweepRoots: readonly string[];
  // The audit logs the budget left unfinished, as base names without a directory. A later start finishes them.
  readonly unfinishedAuditFiles: readonly string[];
  // True when the audit directory held more logs than one start considers, or the deadline ended its listing, so logs that
  // were not considered cannot be named in `unfinishedAuditFiles`.
  readonly auditListingTruncated: boolean;
  // True when no sweep root and no audit log is unfinished. It says nothing about the notice, which is about the reap and the
  // adoptions only.
  readonly maintenanceComplete: boolean;
  // Present only when the reap itself failed: the catalogue code it failed with. The report is then partial: it holds what the
  // reap had destroyed before it stopped, no sweep or reconciliation ran, and the start fails with that same error.
  readonly reapFailure?: ErrorCode;
  // Orphan temp files removed from no recorded workspace. They are counted here and written to no audit file (C9).
  readonly unattributedTempFiles: number;
  // Records the startup could not read. Their workspace is unknown, so they own no orphan (C9).
  readonly unattributedRecords: number;
  // The catalogue codes of the records whose read threw, one per such record. `unattributedRecords` also counts a record that
  // read as absent, which has no code.
  readonly unattributedRecordCodes: readonly ErrorCode[];
  // Registry entries of earlier generations that the startup removed.
  readonly registryEntriesRemoved: number;
  // The seeded sessions the startup reconcile recovered (SPE-51270): the reap's kept records and the adopted
  // sessions whose hydration failed, driven back by the daemon itself after hydration.
  readonly reconciled: number;
  // The seeded sessions the reconcile did not recover. Each is a named failure: its flight's final code is in
  // reconcileFailureCodes, its reconcile.exhausted line is in the daemon log, and its audit pair is closed.
  readonly reconcileFailed: number;
  // The final failure code of each session counted in reconcileFailed, in seed order.
  readonly reconcileFailureCodes: readonly ErrorCode[];
  // One entry per session counted in reconcileFailed, in seed order: the session id and its final code, separated by one
  // space. A flight failure is also named by its reconcile.exhausted log line and its closed audit pair; a handover failure
  // (the session entry could not be built, so no flight ever ran) is named here and in the daemon.startup line alone.
  readonly reconcileFailures: readonly string[];
  readonly failures: number;
  // The catalogue codes of the counted failures that carry one, in the order they happened: a sweep or a reconciliation that
  // threw, a sweep root that did not bind, a device that could not be read, and every failure the sweep and the reconciliation
  // report with its code. `failures` also counts the failures that carry none (a missing uid, a failed hydration), so it can be
  // larger than this list. A failed reap, or a registry cleanup that failed after it, sets `failures` to 1 and leaves this list
  // empty; its code is `reapFailure`.
  readonly failureCodes: readonly ErrorCode[];
}

// Every cause a startup removal can carry, and so every cause daemon.startup logs: a property the adoption verdict can fail
// (SessionProperty, or one of the three names adoptionVerdictOver adds), or "no-record" for a container that no session record names.
// The compiler holds the set: a verdict that returns another property name does not typecheck.
export type RemovalCause = SessionProperty | "workspace-root" | "workspace-pin" | "binding-roots" | "no-record";

// The reap's container seams, as startDaemon builds them over the libpod client. The store is the caller's.
export type StartupReapSeams = Omit<SelectiveReapDeps<RemovalCause>, "store"> & {
  // Runs once the reap has ended, to delete the gateway sandboxes of the containers it removed (startupReapSeamsOver).
  readonly settle?: () => Promise<void>;
};

interface StartupMaintenanceDeps {
  readonly store: Pick<SessionStore, "list" | "load" | "delete"> & Partial<Pick<SessionStore, "quarantine" | "pruneQuarantine">>;
  // The reap's container seams: the listing, the verdict, the removal and the removal proof.
  readonly reap: StartupReapSeams;
  // Hydrates the container of one adopted session and resolves with the session's snapshot.
  readonly hydrate: (sessionId: string, containerId: string) => Promise<StateSnapshot>;
  // Opens the gate: the daemon serves from here on. Called once the reap, the sweep and the reconciliation are done.
  readonly serve: () => void;
  // The adopted sessions whose hydration has not settled. A session is added after the reap and removed when its hydration settles.
  readonly pending: Set<string>;
  readonly policy: Policy;
  readonly stateDir: string;
  // The configured workspace root: its `.realm-clean-rooms` staging area is swept of copies no surviving session owns. Absent,
  // nothing is swept.
  readonly workspaceRoot?: string;
  // Wall-clock milliseconds, for the age of a temp file (its mtime is a wall-clock value).
  readonly now: () => number;
  // Monotonic milliseconds (performance.now()), for the budget. The deadline is read on this clock only.
  readonly monotonicNow: () => number;
  // The budget of the temp-file sweep and the audit reconciliation together, counted from the end of the reap.
  readonly budgetMs: number;
  // Receives the report once: the full one when the maintenance ended, a partial one (with `reapFailure`) when the reap failed.
  readonly onReport: (report: StartupReport) => void;
  // Drives the startup reconcile seed (SPE-51270): the reap's kept records and the adopted sessions whose
  // hydration did not leave them active, handed over after hydration. Absent, no seed is driven and the
  // report's reconcile fields are zero — the sessions are then the event-driven trigger's concern alone.
  readonly reconcileSeed?: (sessionIds: readonly string[]) => Promise<ReconcileSeedOutcome>;
}

// The whole startup block (D-1409), in this order: the selective reap, the registry cleanup, the temp-file sweep, the audit
// reconciliation, the gate, the hydration of the adopted sessions, the report. The reap's failure rejects and nothing is served;
// a failure of any later step is counted in the report and never aborts the start. The sweep and the reconciliation share ONE
// deadline, budgetMs after the reap; work cut off by it is reported as unfinished and finished by a later start. The reconciliation
// runs before the gate because it assumes no call is in flight.
export async function runStartupMaintenance(deps: StartupMaintenanceDeps): Promise<void> {
  // The reap's progress outlives its call, so a reap that fails halfway still reports what it destroyed.
  const containerIds: string[] = [];
  let failures = 0;
  const failureCodes: ErrorCode[] = [];
  let registryEntriesRemoved = 0;
  let unreadableRecords = 0;
  let unreadableRecordCodes: readonly ErrorCode[] = [];
  let unattributedTempFiles = 0;
  let owners: readonly RecordOwner[] = [];
  let reaped: SelectiveReapResult;
  try {
    // The owners are read before the reap deletes the records, so each orphan's removal can be attributed (C9).
    const captured = captureOwners(deps.store);
    owners = captured.owners;
    unreadableRecords = captured.unreadable;
    unreadableRecordCodes = captured.unreadableCodes;
    const quarantineFn = deps.store.quarantine;
    reaped = await reapStartupSelective({
      store: deps.store,
      ...(quarantineFn === undefined ? {} : { quarantine: (sessionId: string): void => { if (typeof quarantineFn !== "function") throw makeRealmError("SCHEMA_INVALID"); quarantineFn.call(deps.store, sessionId); } }),
      stateDir: deps.stateDir,
      listCandidates: deps.reap.listCandidates,
      verdict: deps.reap.verdict,
      remove: async (containerId) => {
        await deps.reap.remove(containerId);
        containerIds.push(containerId);
      },
      listSurvivors: deps.reap.listSurvivors,
    });
    await deps.reap.settle?.();
  } catch (error: unknown) {
    // The reap failed, possibly after it had removed containers. Hand the partial report to the observer so the log has it, and
    // rethrow the original error: nothing is served after it. The reap deleted no record.
    deps.onReport(
      failedStartReport({
        code: codeOf(error),
        containerIds,
        unattributedTempFiles,
        unreadableRecords,
        unreadableRecordCodes,
        registryEntriesRemoved,
      }),
    );
    throw error;
  }
  // A removal the reap proved gone is named even when its call was never seen to resolve.
  for (const removal of reaped.removed) {
    if (!containerIds.includes(removal.containerId)) {
      containerIds.push(removal.containerId);
    }
  }
  // The deadline counts from the end of the reap, as the sweep and the reconciliation have always been bounded. The hydration
  // below has its own bound (the controller's startup budget), so it is not counted against this one.
  const maintenanceNow = deps.monotonicNow();
  const deadline = maintenanceNow + deps.budgetMs;
  // F-9: reserve the second half of the shared budget for the sweep/audit:
  // the quarantine prune gets only the first half, so housekeeping cannot
  // consume the whole deadline and starve the essential sweep.
  // One clock reading sizes the reserve: maintenanceNow already anchors
  // `deadline`, so the prune share derives from it alone and a clock that
  // advances between calls cannot make the two shares inconsistent.
  const pruneDeadline = maintenanceNow + Math.max(0, Math.floor((deadline - maintenanceNow) / 2));
  let quarantinePruned = 0;
  // Retention pruning is wall-clock housekeeping, not sweep work: it takes Date.now(), never the injected
  // maintenance clock, so a failing sweep clock is charged to the sweep step alone (D-1409).
  const pruneFn: ((nowMs?: number, maxAgeMs?: number, budget?: { readonly maxEntries?: number; readonly isPastDeadline?: () => boolean; readonly onTruncated?: () => void }) => number | undefined) | undefined = deps.store.pruneQuarantine;
  if (pruneFn !== undefined) {
    // F-7: a throwing injected clock on this pre-check must count as a spent
    // budget, not escape runStartupMaintenance outside the prune try.
    let clockThrew = false;
    let beforeDeadline = false;
    try {
      beforeDeadline = deps.monotonicNow() < pruneDeadline;
    } catch {
      clockThrew = true;
    }
    if (clockThrew) {
      failures += 1;
      failureCodes.push("STARTUP_BUDGET_EXCEEDED");
    } else if (beforeDeadline) {
      // F-4: record whether the callback observed the spent budget during the
      // call, so a prune that returns early on the deadline is the promised
      // STARTUP_BUDGET_EXCEEDED failure, not an uncounted skip.
      const pruneState = { hitDeadline: false, truncated: false };
      try {
        // The prune re-checks the shared deadline between entries (F-38), not only here.
        if (typeof pruneFn !== "function") throw makeRealmError("SCHEMA_INVALID");
        // F-6: pass explicit numbers, never undefined -- a prune double
        // without default-parameter semantics would propagate undefined as
        // NaN comparisons and silently prune nothing while reporting 0.
        const pruned = pruneFn.call(deps.store, Date.now(), QUARANTINE_RETENTION_MS, {
          // Only the reserved prune deadline counts: a prune truncated by its
          // entry bound or internal cap, inside this share, is not a budget miss.
          onTruncated: () => {
            // F-6/F-10: ANY truncation (caller deadline, entry bound or the
            // prune's internal cap) leaves stale traces for a later start;
            // it must be reported below, not counted as a complete prune.
            pruneState.truncated = true;
            pruneState.hitDeadline = true;
          },
          isPastDeadline: () => {
            let past: boolean;
            try {
              past = deps.monotonicNow() >= pruneDeadline;
            } catch {
              // A throwing clock spent the deadline lookup: report past-deadline
              // (return true) instead of rethrowing, so pruneQuarantine returns
              // the count it removed rather than losing it to the throw.
              pruneState.hitDeadline = true;
              return true;
            }
            if (past) pruneState.hitDeadline = true;
            return past;
          },
        });
        // F-7: a void-returning pruneQuarantine double (Partial store seam,
        // JS caller) pruned nothing we can count; treat undefined as 0
        // instead of failing maintenance where an absent prune counts none.
        if (pruned !== undefined && (typeof pruned !== "number" || !Number.isFinite(pruned) || pruned < 0)) throw makeRealmError("SCHEMA_INVALID");
        quarantinePruned = pruned ?? 0;
        // F-6/F-10: ANY truncation (caller deadline, entry bound or internal
        // cap) leaves stale traces for a later start, so it is reported as a
        // STARTUP_BUDGET_EXCEEDED failure, never a complete successful prune.
        if (pruneState.hitDeadline) {
          failures += 1;
          failureCodes.push("STARTUP_BUDGET_EXCEEDED");
        }
      } catch (error: unknown) {
        failures += 1;
        failureCodes.push(pruneState.hitDeadline ? "STARTUP_BUDGET_EXCEEDED" : codeOf(error));
      }
    }
    // Already past the prune share (reap consumed it, or a zero/tiny budget):
    // defer the prune to a later start without counting a failure. The sweep
    // half of the budget remains, and housekeeping that never ran is not a
    // failed maintenance step; an in-flight truncation still counts above.
  }
  // The reap deleted the records of every session it did not adopt or keep, so no registry entry of those sessions is live:
  // each is removed. An adopted session's entry is written again by its hydration. A kept session's entry must also survive:
  // the reconcile seed below builds the kept session's entry from the pin its registry entry holds (SPE-51270), so removing
  // it here would strand the kept record's seed before any flight could run. A removal that fails is a reap failure: the
  // reap has already destroyed its containers and records, so the report says what it did and the start fails with the
  // removal's code.
  const survivingIds = new Set(reaped.adopted.map((adopted) => adopted.sessionId));
  for (const keptRecord of reaped.kept) {
    survivingIds.add(keptRecord.sessionId);
  }
  // F-19: a record whose delete/quarantine failed is neither deleted nor
  // quarantined, so it stays in the live store; its registry entry must survive
  // with it (the entry is removed only for sessions whose record actually went).
  for (const failure of reaped.failures ?? []) {
    survivingIds.add(failure.sessionId);
  }
  try {
    for (const id of listWorkspaceEntryIds(deps.stateDir)) {
      if (!survivingIds.has(id)) {
        removeWorkspaceEntry(deps.stateDir, id);
        registryEntriesRemoved += 1;
      }
    }
  } catch (error: unknown) {
    deps.onReport(
      failedStartReport({
        code: codeOf(error),
        containerIds,
        reaped,
        unattributedTempFiles,
        unreadableRecords,
        unreadableRecordCodes,
        registryEntriesRemoved,
      }),
    );
    throw error;
  }
  for (const session of reaped.adopted) {
    deps.pending.add(session.sessionId);
  }
  // Clean-room staging copies (E14, FF-K-6): before the gate opens, so no live room's copy is in flight. A copy that belongs to
  // an adopted or kept session stays with it; every other one is residue of a crashed or late-finishing room.
  if (deps.workspaceRoot !== undefined) {
    try {
      const staged = await sweepCleanRoomStages(deps.workspaceRoot, survivingIds);
      failures += staged.failed;
      failureCodes.push(...Array<ErrorCode>(staged.failed).fill("CLEANUP_FAILED"));
    } catch (error: unknown) {
      failures += 1;
      failureCodes.push(codeOf(error));
    }
  }
  let tempFilesRemoved = 0;
  let truncated = false;
  let unfinishedSweepRoots: readonly string[];
  // Whether the sweep ran to its end. A sweep that did not (no uid, or a throw) walked none of its roots, so the maintenance is not complete.
  let sweepFinished = false;
  const ownerUid = process.getuid?.();
  // The roots the sweep was to walk, once sweepRootsOf has returned. A sweep that does not finish leaves every one of them unfinished.
  let sweepRootList: readonly string[] = [];
  try {
    // The sweep walks in two scopes. The full scope — the recorded sessions' workspaces and the
    // state directory's own roots — is walked without a depth bound: a realm temp file can be
    // attributed to a session only through a recorded workspace (ownerOfPath), and those trees
    // are the realm's own working set. The policy's workspace roots are an admission ceiling,
    // not a sweep scope: on the Texas host the ceiling is /home/administrator/src, the whole
    // estate (8.5M entries, including other products' trees), and walking it in full truncated
    // on the entry bound at every start, so maintenanceComplete stayed false from 2026-12-06
    // on. The ceiling roots are therefore walked to an explicit depth bound
    // (POLICY_SWEEP_MAX_DEPTH: the root, one project level, and one level inside a project —
    // where a workspace root's own temp files land); deeper residue belongs to a recorded
    // workspace whenever a session exists, and is walked in the full scope. A bounded walk
    // that reaches its bound is finished, not truncated (temp-sweep.ts), so a start whose
    // scopes both complete reports maintenanceComplete honestly.
    const recordedRoots = [...new Set(owners.map((owner) => owner.workspaceRoot))];
    const fullRoots = sweepRootsOf(recordedRoots, deps.stateDir);
    const ceilingRoots = sweepRootsOf(deps.policy.workspaceRoots, deps.stateDir, undefined, false);
    // Cross-scope dedup by containment, not exact match (F-33): a ceiling root equal
    // to or inside a full root (same device, so the full walk reaches it) is dropped;
    // a ceiling root above a full root stays for its shallow siblings, but that full
    // subtree is excluded from the bounded walk. Unknown/different device keeps the
    // root and excludes nothing, as in sweepRootsOf.
    const containsPath = (ancestor: string, descendant: string): boolean => {
      // F-2: segment-exact containment: the relative path must be empty or a proper
      // descendant (never ".." or "../..." escaping the ancestor, never absolute).
      // Callers pair this with sameDevice, so fallback spellings of unresolvable
      // paths (canonicalOr) never exclude or cover.
      const rel = relative(ancestor, descendant);
      return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };
    // F-42: memoize canonical and device lookups: coveredByFull runs per root pair
    // (and again for ceiling failures), so statting every pair is O(n*m) stats.
    // A failed stat caches as unknown (undefined), preserving the unknown-as-
    // different-device policy below.
    const devCache = new Map<string, number | undefined>();
    const devOf = (path: string): number | undefined => {
      if (devCache.has(path)) return devCache.get(path);
      let dev: number | undefined;
      try { dev = statSync(path).dev; } catch { dev = undefined; }
      devCache.set(path, dev);
      return dev;
    };
    const sameDevice = (a: string, b: string): boolean => {
      const devA = devOf(a);
      const devB = devOf(b);
      return devA !== undefined && devB !== undefined && devA === devB;
    };
    // F-2: containment decisions trust only resolvable canonical spellings
    // (tryCanonical). canonicalOr's parent+basename fallback for an absent
    // root can be shared by two distinct absent roots through symlinked
    // parents, and statting that fallback spelling stats the shared parent
    // place, so sameDevice on fallback spellings can falsely cover/exclude.
    const resolvedCache = new Map<string, string | null>();
    const resolvedOf = (path: string): string | null => {
      if (resolvedCache.has(path)) return resolvedCache.get(path) ?? null;
      const resolved = tryCanonical(path);
      resolvedCache.set(path, resolved);
      return resolved;
    };
    const coveredByFull = (root: string): boolean => {
      const canon = resolvedOf(root);
      if (canon === null) return false;
      // F-57: string equality alone is not coverage; equality needs the
      // same-device check too.
      return fullRoots.roots.some((fullRoot) => {
        const full = resolvedOf(fullRoot);
        return full !== null && (full === canon || containsPath(full, canon)) && sameDevice(full, canon);
      });
    };
    const boundedRoots = ceilingRoots.roots.filter((root) => !coveredByFull(root));
    const boundedCanon = boundedRoots.map((root) => resolvedOf(root)).filter((root): root is string => root !== null);
    const boundedExcludeCanon = fullRoots.roots
      .map((root) => resolvedOf(root))
      .filter((full): full is string => full !== null)
      .filter((full) =>
        boundedCanon.some((bounded) => containsPath(bounded, full) && sameDevice(bounded, full)),
      );
    // F-7: exclude by both the canonical spelling and the full root's own
    // spelling, so a bounded walk whose child paths descend from a
    // symlink-spelled root still matches an exclusion named canonically
    // (and vice versa) instead of silently re-walking the full subtree.
    const boundedExcludeDirs = [
      ...new Set([
        ...boundedExcludeCanon,
        ...fullRoots.roots.filter((root) => { const resolved = resolvedOf(root); return resolved !== null && boundedExcludeCanon.includes(resolved); }),
      ]),
    ];
    sweepRootList = [...fullRoots.roots, ...boundedRoots];
    // A root present in both scopes fails to bind only once: count a ceiling failureCode
    // only for a root the full scope does not already carry.
    const fullFailureRoots = new Set(fullRoots.failureByRoot.map((failure) => canonicalOr(failure.root)));
    const ceilingFailureCodes = ceilingRoots.failureByRoot
      .filter((failure) => !coveredByFull(failure.root) && !fullFailureRoots.has(canonicalOr(failure.root)))
      .map((failure) => failure.code);
    failures += fullRoots.failureCodes.length + ceilingFailureCodes.length;
    failureCodes.push(...fullRoots.failureCodes, ...ceilingFailureCodes);
    if (ownerUid === undefined) {
      // Without a uid the owner rule cannot be applied, so nothing is removed; the report counts the gap and every root is unwalked.
      failures += 1;
      unfinishedSweepRoots = sweepRootList;
    } else {
      // F-20: one shared sweep deadline (half the remaining budget) for BOTH
      // scopes, so the bounded sweep cannot re-spend the full remaining budget
      // after the full sweep and starve the audit reconciliation that follows.
      const sweepNow = deps.monotonicNow();
      const sweepDeadline = sweepNow + Math.max(0, Math.floor((deadline - sweepNow) / 2));
      // F-55: the bounded scope gets its own guaranteed slice of what remains
      // after the full sweep (half the rest, at least 1ms while any remains),
      // never the spent shared deadline's 0, so its roots are walked or named
      // unfinished instead of silently receiving no time.
      const seenOkPaths = new Set<string>();
      const audit = (entry: TempSweepAuditEntry): void => {
        // F-16: dedupe every outcome by path across scopes, not only "ok":
        // a path attempted in both scopes (exclusion mismatch) must not
        // double-count unattributed files or audit lines.
        // F-2: include the path -- two hardlinked names share dev:ino but
        // are distinct removals (unlinking one leaves the other), so each
        // path audits and counts separately.
        const key = entry.dev !== undefined && entry.ino !== undefined
          ? `${canonicalOr(entry.path)}:${entry.dev}:${entry.ino}`
          : `${entry.path}:${canonicalOr(entry.path)}`;
        if (seenOkPaths.has(key)) return;
        const sessionId = ownerOfPath(owners, entry.path);
        if (sessionId === undefined) {
          seenOkPaths.add(key);
          unattributedTempFiles += 1;
          return;
        }
        // Record the dedupe key only after the audit line lands: a refused line
        // keeps the file in this scope, so a second scope must retry the audit
        // (and attribution) instead of deduping it away unaudited.
        appendAudit(deps.stateDir, {
          sessionId,
          tool: entry.tool,
          outcome: entry.outcome,
          path: entry.path,
          bytes: entry.bytes,
        });
        seenOkPaths.add(key);
      };
      const sweptFull = sweepOrphanTempFiles(fullRoots.roots, {
        now: deps.now(),
        minAgeMs: ORPHAN_TEMP_MIN_AGE_MS,
        ownerUid,
        deadlineMs: Math.min(DEFAULT_SWEEP_DEADLINE_MS, Math.max(0, Math.floor(sweepDeadline - deps.monotonicNow()))),
        deadlineAt: sweepDeadline,
        monotonicNow: deps.monotonicNow,
        audit,
      });
      // Dedup is by canonical path + inode (dev:ino) across scopes and is
      // NOT cleared: the same path again in the second scope is one removal,
      // but hardlinked names share an inode yet are distinct removals.
      // No clear() between scopes.
      const boundedNow = deps.monotonicNow();
      const boundedRemainingMs = Math.max(0, Math.floor(deadline - boundedNow));
      // Reserve at least 1ms for audit reconciliation after the bounded sweep.
      const boundedDeadlineMs = boundedRemainingMs < 2 ? 0 : Math.min(DEFAULT_SWEEP_DEADLINE_MS, Math.max(1, Math.floor((boundedRemainingMs - 1) / 2)));
      const boundedDeadlineAt = boundedNow + boundedDeadlineMs;
      const sweptBounded =
        boundedRoots.length === 0 || boundedDeadlineMs === 0
          ? { removed: [], truncated: boundedRoots.length > 0 && boundedDeadlineMs === 0, unfinishedRoots: boundedRoots.length > 0 && boundedDeadlineMs === 0 ? boundedRoots : ([] as readonly string[]), errors: [] as readonly ErrorCode[] }
          : sweepOrphanTempFiles(boundedRoots, {
              now: deps.now(),
              minAgeMs: ORPHAN_TEMP_MIN_AGE_MS,
              ownerUid,
              deadlineMs: boundedDeadlineMs,
              deadlineAt: boundedDeadlineAt,
              monotonicNow: deps.monotonicNow,
              maxDepth: POLICY_SWEEP_MAX_DEPTH,
              excludeDirs: boundedExcludeDirs,
              audit,
            });
      {
        const seenRemoved = new Set<string>();
        let counted = 0;
        for (const r of [...sweptFull.removed, ...sweptBounded.removed]) {
          const rk = r.dev !== undefined && r.ino !== undefined ? `${canonicalOr(r.path)}:${r.dev}:${r.ino}` : r.path;
          if (seenRemoved.has(rk)) continue;
          seenRemoved.add(rk); counted += 1;
        }
        tempFilesRemoved = counted;
      }
      truncated = sweptFull.truncated || sweptBounded.truncated;
      // F-5: residue deeper than POLICY_SWEEP_MAX_DEPTH belongs to no recorded
      // workspace and no other scope, so a depth left-over makes the ceiling
      // roots unfinished (maintenanceComplete false), not silently complete.
      unfinishedSweepRoots = [...sweptFull.unfinishedRoots, ...sweptBounded.unfinishedRoots, ...(sweptBounded.depthTruncated === true ? boundedRoots : [])];
      // An unreadable record has no known workspace, so it cannot be tied to
      // any bounded root: it is counted in unattributedRecords, not charged
      // against roots the bounded walk actually completed. A bounded walk
      // that finished within its depth bound is finished (see temp-sweep.ts),
      // so maintenanceComplete reflects real ceiling coverage, not the mere
      // presence of an unreadable record.
      sweepFinished = true;
      // Each failure the sweep counted carries its code in `errors`, and a refused audit line is one entry more.
      failures += sweptFull.errors.length + sweptBounded.errors.length;
      failureCodes.push(...sweptFull.errors, ...sweptBounded.errors);
    }
  } catch (error: unknown) {
    // The sweep never throws on a bad root or file; this is a failure of the sweep itself, counted in the report with its code.
    // Every root it was to walk is left unwalked.
    failures += 1;
    failureCodes.push(codeOf(error));
    unfinishedSweepRoots = sweepRootList;
  }
  let auditLinesReconciled = 0;
  let unfinishedAuditFiles: readonly string[] = [];
  let auditListingTruncated = false;
  let auditComplete: boolean;
  try {
    const reconciled = reconcileAuditLogs(deps.stateDir, { now: deps.monotonicNow, deadline });
    auditLinesReconciled = reconciled.appended;
    unfinishedAuditFiles = reconciled.unfinished;
    auditListingTruncated = reconciled.listingTruncated;
    auditComplete = reconciled.complete;
    failures += reconciled.failed;
    failureCodes.push(...reconciled.failures.map((failure) => failure.code));
  } catch (error: unknown) {
    // A failure of the reconciliation itself is counted in the report with its code; the lines it appended before it stopped are not.
    failures += 1;
    failureCodes.push(codeOf(error));
    auditComplete = false;
  }
  // The gate opens once the reap, the sweep and the reconciliation are done; the adopted sessions then hydrate (hydrateAdopted).
  deps.serve();
  // Each adopted session's hydration outcome, recorded as it settles: a session that did not come back active
  // joins the reconcile seed below, beside the reap's kept records (SPE-51270).
  const hydrationStates = new Map<string, string>();
  const recordingHydrate = async (sessionId: string, containerId: string): Promise<StateSnapshot> => {
    try {
      const snapshot = await deps.hydrate(sessionId, containerId);
      hydrationStates.set(sessionId, snapshot.state);
      return snapshot;
    } catch (error: unknown) {
      hydrationStates.set(sessionId, "threw");
      throw error;
    }
  };
  const hydrated = await hydrateAdopted(reaped.adopted, recordingHydrate, deps.policy.startupBudgetMs, deps.pending);
  // The reconcile seed: kept records first (they had no container to hydrate), then the adopted sessions
  // hydration left behind. The handover is awaited, so the report names every session the daemon could
  // not bring back; a handover that throws fails every seed with its code rather than stranding silently.
  const seedIds: string[] = [];
  for (const keptRecord of reaped.kept) {
    if (!seedIds.includes(keptRecord.sessionId)) {
      seedIds.push(keptRecord.sessionId);
    }
  }
  for (const session of reaped.adopted) {
    if (hydrationStates.get(session.sessionId) !== "active" && !seedIds.includes(session.sessionId)) {
      seedIds.push(session.sessionId);
    }
  }
  let reconciled = 0;
  let reconcileFailed = 0;
  let reconcileFailureCodes: readonly ErrorCode[] = [];
  let reconcileFailures: readonly string[] = [];
  if (deps.reconcileSeed !== undefined && seedIds.length > 0) {
    try {
      const outcome = await deps.reconcileSeed(seedIds);
      reconciled = outcome.recovered;
      reconcileFailed = outcome.failed;
      reconcileFailureCodes = outcome.failureCodes;
      reconcileFailures = outcome.failures.map((failure) => `${failure.sessionId} ${failure.code}`);
    } catch (error: unknown) {
      reconcileFailed = seedIds.length;
      reconcileFailureCodes = seedIds.map(() => codeOf(error));
      reconcileFailures = seedIds.map((sessionId) => `${sessionId} ${codeOf(error)}`);
    }
  }
  deps.onReport({
    containerIds,
    containersRemoved: reaped.counts.removed,
    recordsDeleted: reaped.counts.deleted,
    recordsQuarantined: reaped.quarantined?.length ?? reaped.counts.quarantined ?? 0,
    quarantinePruned,
    adopted: reaped.counts.adopted,
    removedCauses: reaped.removed.map((removal) => `${removal.containerId} ${removal.cause}`),
    adoptedContainerIds: reaped.adopted.map((session) => session.containerId),
    removalCodes: reaped.removed.flatMap((removal) => (removal.removalCode === undefined ? [] : [`${removal.containerId} ${removal.removalCode}`])),
    tempFilesRemoved,
    auditLinesReconciled,
    truncated,
    unfinishedSweepRoots,
    unfinishedAuditFiles,
    auditListingTruncated,
    maintenanceComplete: sweepFinished && unfinishedSweepRoots.length === 0 && auditComplete,
    unattributedTempFiles,
    unattributedRecords: unreadableRecords,
    unattributedRecordCodes: unreadableRecordCodes,
    registryEntriesRemoved,
    reconciled,
    reconcileFailed,
    reconcileFailureCodes,
    reconcileFailures,
    failures: failures + hydrated + (reaped.failures?.length ?? 0),
    failureCodes: [...failureCodes, ...(reaped.failures ?? []).flatMap((failure) => (failure.code === undefined ? [] : [failure.code]))],
  });
}

// The report of a start that failed in the reap, or in the registry cleanup after it. It holds what the reap had destroyed before
// it stopped (nothing, when the reap itself threw); no sweep or reconciliation ran. The start fails with `code`, so nothing is served.
function failedStartReport(failure: {
  readonly code: ErrorCode;
  readonly containerIds: readonly string[];
  readonly reaped?: SelectiveReapResult;
  readonly unattributedTempFiles: number;
  readonly unreadableRecords: number;
  readonly unreadableRecordCodes: readonly ErrorCode[];
  readonly registryEntriesRemoved: number;
}): StartupReport {
  const removed = failure.reaped?.removed ?? [];
  const adopted = failure.reaped?.adopted ?? [];
  return {
    containerIds: failure.containerIds,
    containersRemoved: failure.reaped?.counts.removed ?? failure.containerIds.length,
    recordsDeleted: failure.reaped?.counts.deleted ?? 0,
    recordsQuarantined: failure.reaped?.quarantined?.length ?? failure.reaped?.counts.quarantined ?? 0,
    quarantinePruned: 0,
    adopted: failure.reaped?.counts.adopted ?? 0,
    removedCauses: removed.map((removal) => `${removal.containerId} ${removal.cause}`),
    adoptedContainerIds: adopted.map((session) => session.containerId),
    removalCodes: removed.flatMap((removal) =>
      removal.removalCode === undefined ? [] : [`${removal.containerId} ${removal.removalCode}`],
    ),
    tempFilesRemoved: 0,
    auditLinesReconciled: 0,
    truncated: false,
    unfinishedSweepRoots: [],
    unfinishedAuditFiles: [],
    auditListingTruncated: false,
    maintenanceComplete: false,
    reapFailure: failure.code,
    unattributedTempFiles: failure.unattributedTempFiles,
    unattributedRecords: failure.unreadableRecords,
    unattributedRecordCodes: failure.unreadableRecordCodes,
    registryEntriesRemoved: failure.registryEntriesRemoved,
    reconciled: 0,
    reconcileFailed: 0,
    reconcileFailureCodes: [],
    reconcileFailures: [],
    failures: 1,
    failureCodes: [],
  };
}

// A record as it stood before the reap: the session it names and the workspace it was recorded for.
interface RecordOwner {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

// The records the reap is about to delete. A record that cannot be read has no known workspace, so it owns no orphan, and it
// is counted. The code of a read that threw is kept beside the count.
function captureOwners(store: Pick<SessionStore, "list" | "load">): {
  readonly owners: RecordOwner[];
  readonly unreadable: number;
  readonly unreadableCodes: ErrorCode[];
} {
  const owners: RecordOwner[] = [];
  let unreadable = 0;
  const unreadableCodes: ErrorCode[] = [];
  for (const sessionId of store.list()) {
    let record: SessionRecord | null;
    try {
      record = store.load(sessionId);
    } catch (error: unknown) {
      unreadable += 1;
      unreadableCodes.push(codeOf(error));
      continue;
    }
    if (record === null) {
      unreadable += 1;
    } else {
      owners.push({ sessionId, workspaceRoot: record.workspaceRoot });
    }
  }
  return { owners, unreadable, unreadableCodes };
}

// The session whose recorded workspace contains the path: an owner whose root is the path or one of its ancestors, the longest
// root winning. The comparison is by path segment, so /ws-other is not inside /ws. Undefined when no owner contains it.
function ownerOfPath(owners: readonly RecordOwner[], path: string): string | undefined {
  let best: RecordOwner | undefined;
  for (const owner of owners) {
    const rel = relative(owner.workspaceRoot, path);
    const contains = rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
    if (contains && (best === undefined || owner.workspaceRoot.length > best.workspaceRoot.length)) {
      best = owner;
    }
  }
  return best?.sessionId;
}

// The roots the orphan sweep walks (D-1401): the policy's workspace roots, the sessions directory, the runtime directory and
// the audit directory (where a kill during the atomic write of the reconciliation's progress record leaves a temp file).
// A root that lies inside an earlier one is dropped only when that earlier root's walk reaches it, that is when both are on
// the same device: the walk never crosses into another device, so a root on its own mount (for example /projects/ssd under
// /projects) is kept. When either device cannot be read the root is kept too, because walking a directory twice costs time
// and dropping one that is not covered costs the cleanup. A root that does not exist yet (for example the runtime directory, which
// is created only when a session writes its policy) has nothing to sweep: it is skipped and is not a failure. A root that exists but
// does not bind is passed on as it is: the sweep counts it as skipped and walks nothing. Both failures are returned with their
// catalogue codes. `deviceOf` is the stat seam.
export function sweepRootsOf(
  workspaceRoots: readonly string[],
  stateDir: string,
  deviceOf: ((path: string) => number) | undefined = (path) => statSync(path).dev,
  includeStateRoots = true,
): SweepRoots {
  const effectiveDeviceOf: (path: string) => number = deviceOf ?? ((path) => statSync(path).dev);
  const rawCandidates = includeStateRoots
    ? [...workspaceRoots, sessionsDirOf(stateDir), join(stateDir, "runtime"), join(stateDir, "audit")]
    : [...workspaceRoots];
  // F-3: deduplicate roots by canonical spelling before the loop, keeping the
  // first spelling, so duplicate roots (same realPath via another spelling)
  // never produce duplicate bound/failure entries that the retroactive-drop
  // splices (keyed on realPath) could drop belonging to a different root.
  const seenCandidates = new Set<string>();
  const candidates = rawCandidates.filter((candidate) => {
    // F-6: only a resolvable candidate dedupes by canonical spelling. An
    // absent/unresolvable candidate keeps its own spelling as its key, so
    // distinct absent roots (whose canonicalOr fallback via parent+basename
    // can collide through a final-element symlink) never collapse, and each
    // spelling's bind failure is counted under that spelling.
    const canonical = tryCanonical(candidate);
    // Unresolvable candidates key by their own spelling (namespaced so it
    // cannot collide with a resolvable candidate's canonical spelling),
    // never by canonicalOr's parent+basename fallback, which two distinct
    // absent roots through different symlinked parents can share.
    const key = canonical !== null ? `canon:${canonical}` : `raw:${candidate}`;
    if (seenCandidates.has(key)) return false;
    seenCandidates.add(key);
    return true;
  });
  const bound: PinnedRoot[] = [];
  const roots: string[] = [];
  const failureCodes: ErrorCode[] = [];
  const failureByRoot: { readonly root: string; readonly code: ErrorCode }[] = [];
  for (const candidate of candidates) {
    if (isAbsent(candidate)) {
      continue;
    }
    let pinned: PinnedRoot;
    try {
      pinned = bindRoot(candidate);
    } catch (error: unknown) {
      const canonicalResolved = tryCanonical(candidate);
      const canonical = canonicalResolved ?? candidate;
      let coveredByBound = false;
      for (const earlier of canonicalResolved === null ? [] : bound) {
        if (!isInsideRoot(earlier, canonical)) continue;
        const relation = deviceRelation(effectiveDeviceOf, earlier.realPath, canonical);
        if (relation.known && relation.same) { coveredByBound = true; break; }
      }
      if (coveredByBound) continue;
      failureCodes.push(codeOf(error));
      // F-58: report/sweep the configured candidate spelling, not its resolved
      // target (canonical is only for the containment/device checks above).
      failureByRoot.push({ root: candidate, code: codeOf(error) });
      roots.push(candidate);
      continue;
    }
    let covered = false;
    const pendingFailures: { covering: string; code: ErrorCode }[] = [];
    for (const earlier of bound) {
      if (!isInsideRoot(earlier, pinned.realPath)) continue;
      const relation = deviceRelation(effectiveDeviceOf, earlier.realPath, pinned.realPath);
      if (!relation.known) {
        pendingFailures.push({ covering: earlier.realPath, code: relation.failure });
      } else if (relation.same) { covered = true; break; }
    }
    if (covered) {
      // F-1: same-device coverage by another bound root already reaches this
      // root, so a pending unreadable relation to a different earlier root
      // adds no failure for the covered child: where that earlier root also
      // contains the covering root, its own unreadable relation was already
      // counted against the covering root (D-1401). Recording it again under
      // the child's realPath would count one unreadable relation twice.
      continue;
    }
    // Retroactively drop earlier roots this root covers on same device, with their failures.
    for (const earlier of [...bound]) {
      if (!isInsideRoot(pinned, earlier.realPath)) continue;
      const relation = deviceRelation(effectiveDeviceOf, pinned.realPath, earlier.realPath);
      if (relation.known && relation.same) {
        const idx = bound.indexOf(earlier);
        if (idx >= 0) bound.splice(idx, 1);
        const ridx = roots.indexOf(earlier.realPath);
        if (ridx >= 0) roots.splice(ridx, 1);
        for (let i = failureByRoot.length - 1; i >= 0; i -= 1) {
          // F-5: match canonically: a failure recorded under pinned.realPath or a
          // symlink spelling canonicalizes to earlier.realPath even when its
          // stored spelling differs, so it is dropped with its covered root.
          const entryRoot = failureByRoot[i]?.root;
          // F-6: drop entries nested inside the covered earlier root too, not
          // only entries spelled exactly at it: a covered child's entry is
          // recorded under the child's realPath, and equality alone left its
          // code behind after the earlier root was dropped.
          // F-4: an unresolvable entry (tryCanonical null) is never dropped
          // here, matching the failed-root branch below: its fallback
          // spelling may lexically fall inside the dropped root without
          // naming the same place.
          const entryCanon = entryRoot === undefined ? null : tryCanonical(entryRoot);
          if (entryCanon !== null && isInsideRoot(earlier, entryCanon) && !bound.some((b) => b.realPath === entryCanon)) {
            const rel = deviceRelation(effectiveDeviceOf, pinned.realPath, entryCanon);
            // Exact entry for the covered root itself drops unconditionally:
            // the outer relation already proved pinned covers earlier on the
            // same device, so re-proving it (which may be unknown/flaky) must
            // not leave the dropped root's failure double-counted.
            if (entryCanon === earlier.realPath || (rel.known && rel.same)) {
              failureByRoot.splice(i, 1);
              // Drop the nested failed root from roots too: the failed-root
              // retro-drop below iterates failureByRoot, from which this entry
              // is now gone, so it would never remove the roots entry and the
              // covered failed root would leak into the sweep (and its bind
              // failure be counted again).
              for (const spelling of [entryRoot, entryCanon]) { if (spelling === undefined || spelling === null) continue; const nestedRidx = roots.indexOf(spelling); if (nestedRidx >= 0) roots.splice(nestedRidx, 1); }
            }
          }
        }
        // failureCodes stays 1:1 with failureByRoot, in order: rebuild it from the
        // surviving per-root entries instead of deleting the first identical code,
        // which could be another root's.
        failureCodes.splice(0, failureCodes.length, ...failureByRoot.map((failure) => failure.code));
      }
    }
    // Retroactively drop failed roots (never bound, so never in `bound`) this root covers
    // on the same device, with their failures: the covering walk reaches their subtree.
    for (const failure of [...failureByRoot]) {
      // F-66/F-67: equality is coverage (isInsideRoot is inclusive), so a
      // failed root spelling the pinned root itself is dropped like any
      // covered failure. Test the canonical spelling, not the stored
      // candidate spelling (F-58 keeps the candidate for reporting): a
      // failed root named through a symlink or a non-canonical spelling
      // inside this root is covered even though its spelling is not.
      // F-5: an unresolvable failure root has no trustworthy canonical
      // spelling (canonicalOr would fall back to its candidate spelling, whose
      // lexical containment and device stats need not name the same place),
      // so it is never retroactively dropped as covered.
      const canonical = tryCanonical(failure.root);
      if (canonical === null || !isInsideRoot(pinned, canonical)) continue;
      // Still-bound guard (as in the bound-root drop above): a pending-failure
      // entry for a root that remains bound must not remove that root from
      // `roots` while leaving it in `bound`, which neither sweeps nor counts
      // it. Skipping here also avoids re-evaluating deviceRelation for a pair
      // whose earlier evaluation dropped (or kept) the bound root.
      if (bound.some((b) => b.realPath === canonical)) continue;
      let relation = deviceRelation(effectiveDeviceOf, pinned.realPath, canonical);
      // No dirname fallback: a bind mount at the file itself is on a different
      // device than its parent, so same-device(parent) must never drop this root.
      if (relation.known && relation.same) {
        const ridx = roots.indexOf(failure.root);
        if (ridx >= 0) roots.splice(ridx, 1);
        for (let i = failureByRoot.length - 1; i >= 0; i -= 1) {
          { const er = failureByRoot[i]?.root; if (er === failure.root || (er !== undefined && tryCanonical(er) === canonical)) failureByRoot.splice(i, 1); }
        }
        failureCodes.splice(0, failureCodes.length, ...failureByRoot.map((entry) => entry.code));
      }
    }
    // One failure per kept root per code, however many earlier roots cover it with an
    // unreadable device relation: the covering root is not part of the identity, so a
    // root inside two earlier roots counts the identical code once, not per ancestor.
    // F-14: a covering root retroactively removed above is no longer bound, so a
    // pending failure recorded against it (this root's relation to it was
    // unreadable) must not be counted against the covering root that remains.
    const stillBound = new Set(bound.map((entry) => entry.realPath));
    const recordedCodes = new Set(failureByRoot.filter((f) => f.root === pinned.realPath || tryCanonical(f.root) === pinned.realPath).map((f) => f.code));
    // F-41: also drop a pending failure whose covering root lies inside this root
    // (pinned covers it, equal roots included): pinned's own walk reaches that
    // subtree, so counting the unknown relation against pinned over-counts a
    // failure for a subtree the walk may device-filter, marking maintenance
    // incomplete spuriously. The kept covering root is still walked on its own.
    for (const failure of pendingFailures.filter((entry) => stillBound.has(entry.covering) && !isInsideRoot(pinned, entry.covering))) {
      if (recordedCodes.has(failure.code)) continue;
      recordedCodes.add(failure.code);
      failureCodes.push(failure.code);
      failureByRoot.push({ root: pinned.realPath, code: failure.code });
    }
    bound.push(pinned);
    roots.push(pinned.realPath);
  }
  return { roots, failureCodes: failureByRoot.map((failure) => failure.code), failureByRoot };
}

// The canonical spelling of a root that did not bind, so the same root names the same failure in every scope.
function canonicalOr(candidate: string): string {
  // F-11: normalize spelling variants (trailing slash, redundant separators,
  // "." segments) so the same unresolvable place dedupes to one key.
  const normalized = candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
  try {
    return realpathSync(normalized);
  } catch {
    // F-8: an unresolvable candidate still dedupes by its resolvable parent:
    // spelling the same place through a symlinked parent and through the
    // real parent share one key (parent realpath + basename), instead of
    // each counting a separate bind failure.
    try {
      return join(realpathSync(dirname(candidate)), basename(candidate));
    } catch {
      return candidate;
    }
  }
}

function tryCanonical(candidate: string): string | null {
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
}

// Whether nothing is at the path. Only ENOENT counts: any other stat failure is left to bindRoot, which counts it as before.
function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error: unknown) {
    return errnoOf(error) === "ENOENT";
  }
}

// The sweep roots, and the catalogue code of each failure met while finding them.
export interface SweepRoots {
  readonly roots: readonly string[];
  readonly failureCodes: readonly ErrorCode[];
  // Each failureCode with the root it belongs to, so a caller walking overlapping root
  // scopes can count a shared root's failure only once.
  readonly failureByRoot: readonly { readonly root: string; readonly code: ErrorCode }[];
}

// Whether two roots lie on one device. A device that cannot be read gives an unknown relation, carrying the code of the failed stat.
type DeviceRelation = { readonly known: true; readonly same: boolean } | { readonly known: false; readonly failure: ErrorCode };

function deviceRelation(deviceOf: (path: string) => number, covering: string, nested: string): DeviceRelation {
  try {
    return { known: true, same: deviceOf(covering) === deviceOf(nested) };
  } catch (error: unknown) {
    // The root is kept and walked on its own, the conservative answer to an unreadable device; the caller counts the code.
    return { known: false, failure: codeOf(error) };
  }
}

// The notice text (D-1404): present only when the startup maintenance destroyed a container or a session record, or adopted a
// session. The destroyed and the adopted sessions are two sentences, joined by a space.
export function startupNoticeOf(report: StartupReport): string | undefined {
  if (report.containersRemoved === 0 && report.recordsDeleted === 0 && report.adopted === 0) {
    return undefined;
  }
  const parts: string[] = [];
  if (report.containersRemoved > 0 || report.recordsDeleted > 0) {
    parts.push(
      `A previous daemon's sandbox was destroyed at startup: ${String(report.containersRemoved)} container(s), ${String(report.recordsDeleted)} session record(s). Files in the workspace were kept; state outside it was lost.`,
    );
  }
  if (report.adopted > 0) {
    parts.push(
      `${String(report.adopted)} session(s) from the previous daemon were adopted and kept. Their records were kept and each was brought back while the daemon served; a session that did not come back is in error.`,
    );
  }
  return parts.join(" ");
}

// The adoption verdict's inputs: the libpod client, the state directory and the logger, the image and the roots the create
// path binds, the host readers, and the daemon's selection rules, which resolve a session record's workspace.
export interface AdoptionVerdictDeps {
  readonly libpod: SessionContainers;
  readonly stateDir: string;
  readonly logger: Logger;
  readonly image: string;
  readonly secretRoot: string | undefined;
  readonly sandboxStateRoot: string | undefined;
  readonly readOciConfig: (path: string) => string;
  readonly readProcStatus: (pid: number) => string;
  // Explicit operator opt-in to accept a rootful Podman (REALM_ALLOW_ROOTFUL_PODMAN="1"). Absent, the binding carries the
  // libpod rootless flag unchanged.
  readonly allowRootfulPodman?: boolean;
  readonly resolve: (selection: ControlSelection) => ResolvedSelection;
}

// The adoption verdict of one session record against its container candidate (verdictOf). The record's workspace resolves
// under the rules of a selection, and the binding is the one the create path derives for the session's sandbox. Only a
// refusal of the record's own workspace is a verdict here; a libpod failure rejects the whole reap, which then removes nothing.
export function adoptionVerdictOver(
  deps: AdoptionVerdictDeps,
): (record: SessionRecord, candidate: InspectedCandidate) => Promise<ReapVerdict<RemovalCause>> {
  return async (record: SessionRecord, candidate: InspectedCandidate): Promise<ReapVerdict<RemovalCause>> => {
    let resolved: ResolvedSelection;
    try {
      resolved = deps.resolve({ workspaceRoot: record.workspaceRoot, sessionId: record.sessionId });
    } catch (error: unknown) {
      deps.logger.info("startup.adoption_refused", { sessionId: record.sessionId, code: codeOf(error) });
      return { ok: false, property: "workspace-root", causeCode: codeOf(error) };
    }
    try {
      storedPinOf(deps.stateDir, record.sessionId, record.workspaceRoot);
    } catch (error: unknown) {
      deps.logger.info("startup.adoption_refused", { sessionId: record.sessionId, code: codeOf(error) });
      return { ok: false, property: "workspace-pin", causeCode: codeOf(error) };
    }
    const { secretRoot, sandboxStateRoot } = deps;
    if (
      secretRoot === undefined ||
      sandboxStateRoot === undefined ||
      !isAbsolute(secretRoot) ||
      !isAbsolute(sandboxStateRoot)
    ) {
      return { ok: false, property: "binding-roots", causeCode: "SCHEMA_INVALID" };
    }
    const info = await withTimeout(deps.libpod.info(), SWEEP_CALL_TIMEOUT_MS, "PODMAN_MACHINE_DOWN");
    const binding: HardeningBinding = {
      image: deps.image,
      rootless: info.rootless || deps.allowRootfulPodman === true,
      sessionId: record.sessionId,
      ...sandboxBindingOf(
        { workspaceRoot: resolved.pinned.realPath, stateRoot: sandboxStateRoot, secretRoot },
        realmSandboxName(record.sessionId),
      ),
    };
    return verdictOf(candidate.inspect, {
      sessionId: record.sessionId,
      containerId: candidate.containerId,
      binding,
      readOciConfig: deps.readOciConfig,
      readProcStatus: deps.readProcStatus,
    });
  };
}

// The reap's container seams over the libpod client. Every call is bounded. An inspection that fails is kept as the
// candidate's failure (the reap then rejects before any removal); it is not swallowed. When deleteGatewaySandbox is given, the
// OpenShell sandbox of each removed realm container is deleted too. The container is gone, so the gateway still holds the
// sandbox name, and the session's next create would be refused as "already exists" (driver waits for the name to be released).
// A failed delete is written to the daemon's stderr and does not stop the reap.
export function startupReapSeamsOver(
  libpod: SessionContainers,
  verdict: StartupReapSeams["verdict"],
  deleteGatewaySandbox?: (sandboxName: string) => Promise<boolean>,
): StartupReapSeams {
  const sandboxOf = new Map<string, string>();
  const removedSandboxes = new Set<string>();
  return {
    listCandidates: async (): Promise<readonly ReapCandidate[]> => {
      const candidates: ReapCandidate[] = [];
      for (const container of await listRealmContainers(libpod)) {
        const sandbox = container.labels?.[OPENSHELL_SANDBOX_NAME_LABEL_KEY];
        if (sandbox !== undefined && isRealmSandboxName(sandbox)) {
          sandboxOf.set(container.id, sandbox);
        }
        let inspection: ReapInspection;
        try {
          inspection = {
            ok: true,
            inspect: await withTimeout(libpod.inspectContainer(container.id), SWEEP_CALL_TIMEOUT_MS, "PODMAN_MACHINE_DOWN"),
          };
        } catch (error: unknown) {
          inspection = { ok: false, error };
        }
        candidates.push({ containerId: container.id, labels: container.labels ?? {}, inspection });
      }
      return candidates;
    },
    verdict,
    remove: async (containerId: string): Promise<void> => {
      await withTimeout(libpod.removeContainer(containerId, { force: true }), SWEEP_CALL_TIMEOUT_MS, "PODMAN_MACHINE_DOWN");
      const sandbox = sandboxOf.get(containerId);
      sandboxOf.delete(containerId);
      if (sandbox !== undefined) {
        removedSandboxes.add(sandbox);
      }
    },
    // Called once the reap has ended. A removed container's gateway sandbox is deleted only when no surviving realm container
    // carries its name: a stray can share its session's name with a container that stays. The deletes are not awaited, because
    // the gateway can outlast the startup budget; the session's next create waits for the name to be released (agentos-driver.ts).
    settle: async (): Promise<void> => {
      let liveNames: Set<string>;
      try {
        liveNames = new Set(
          (await listRealmContainers(libpod)).map((container) => container.labels?.[OPENSHELL_SANDBOX_NAME_LABEL_KEY] ?? ""),
        );
      } catch {
        process.stderr.write(
          `realm daemon: ${String(removedSandboxes.size)} gateway sandbox(es) of removed containers were not deleted: the container list failed\n`,
        );
        removedSandboxes.clear();
        return;
      }
      for (const sandbox of removedSandboxes) {
        if (!liveNames.has(sandbox) && deleteGatewaySandbox !== undefined) {
          void deleteGatewaySandbox(sandbox).then((deleted) => {
            if (!deleted) {
              process.stderr.write(`realm daemon: the gateway sandbox ${sandbox} of a removed container was not deleted\n`);
            }
          });
        }
      }
      removedSandboxes.clear();
    },
    listSurvivors: async (): Promise<readonly string[]> =>
      (await listRealmContainers(libpod)).map((container) => container.id),
  };
}
