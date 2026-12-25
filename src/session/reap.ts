// Startup reaper (D-84, D-86, RT-08, D19-1). The selective reaper runs once at startup. A container that a session record
// names and whose verdict passes is adopted, and its record is kept. Every other realm container is removed with its cause,
// and each removal is proven by one listing taken after all of them. A record that is not adopted is deleted only after every
// removal is proven, so a rejected reap deletes nothing. An inspection failure rejects before any removal, and so does a
// verdict that throws. A record with a null container id (a crash during realm up, D-86) is reaped by the label sweep.
//
// The reap is not silent: it returns what it adopted, removed and deleted, and the daemon reports it. startDaemon runs it inside
// runStartupMaintenance (src/daemon/startup.ts), which hands the counts and the removed container ids to its onStartup
// observer (the daemon entry logs them on one line) and carries a notice on the status, up and down replies for its lifetime.
//
// Single-owner precondition (D-87, OQ-P4-06, CBIND): the reap must run before any LifecycleController or ToolDispatcher exists in the
// process, and only one host daemon may own the state directory. The precondition extends to cross-process: a session with a
// live workspace binding (binding lock file present) is kept, never deleted or removed. Nothing here checks that another process is not reaping or
// using a live session; that check is the takeover rule of the binding lock.
//
// This module imports no runtime module (D-50). The listing, inspection, verdict and removal arrive as function arguments.

import type { SessionRecord } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { SessionStore } from "./store.js";
import { bindingLockPathOf } from "./paths.js";
import { bindingIsLive } from "./workspace-binding.js";
// Bound for the whole selective reap: the listing, the inspections, every verdict, every removal and the proving listing.
// A reap that does not finish in time rejects with PODMAN_MACHINE_DOWN, the code D-53 gives a runtime socket timeout, before
// any record is deleted; the next start reaps again.
export const REAP_SWEEP_TIMEOUT_MS = 60_000;
// F-2: aggregate bound on verdict-failed persist/delete retry sleep across
// every record, not just per record: without it N failing records block
// startup for ~0.8s each and the post-reap startup budget never limits it.
const REAP_RETRY_BUDGET_MS = 1_000;

// ---- Selective reap (Phase 19, D19-1) ---------------------------------------------------------------------------------
// A container that a session record names and that the caller's verdict accepts is adopted, and its record is kept. Every other
// realm container is removed with its cause, and every record that is not adopted is deleted. All dependencies are injected.

// The labels of one candidate container, as libpod reports them.
export type ReapLabels = Readonly<Record<string, string>>;

// The engine's inspect of one container, or null when the engine reports no such container.
export type ReapInspect = Readonly<Record<string, unknown>> | null;

// The outcome of inspecting one candidate. A candidate whose inspection failed is never removed.
export type ReapInspection = { readonly ok: true; readonly inspect: ReapInspect } | { readonly ok: false; readonly error: unknown };

export interface ReapCandidate {
  readonly containerId: string;
  readonly labels: ReapLabels;
  readonly inspection: ReapInspection;
}

// A candidate whose inspection succeeded. The verdict receives only this form.
export interface InspectedCandidate {
  readonly containerId: string;
  readonly labels: ReapLabels;
  readonly inspect: ReapInspect;
}

// The caller's verdict on a candidate. A refusal names the failed property, typed by the caller, and carries its catalogue code.
export type ReapVerdict<Property extends string = string> = { readonly ok: true } | { readonly ok: false; readonly property: Property; readonly causeCode: ErrorCode };

export interface SelectiveReapDeps<Property extends string = string> {
  // save/loadWithHash serve the security-disposition persist below; they
  // are optional seams -- the persist probes for them and is a no-op where
  // the store cannot supply them (the daemon's maintenance store is one).
  readonly store: Pick<SessionStore, "list" | "load" | "delete"> & Partial<Pick<SessionStore, "save" | "loadWithHash">>;
  // Quarantines one record instead of deleting it (SessionStore.quarantine in production), but
  // only for the "no-container" cause: the container is simply gone (possibly removed by the
  // driver's adoption in the same boot, a driver verdict not a session verdict), so the record
  // stays recoverable as the session's trace. A record that never named a container (a crash
  // during realm up) is the same benign case: MULTI-03 pins its quarantine at daemon startup.
  // Records removed for security verdicts ("verdict-failed", "privileged") and unreadable
  // records are hard-deleted: a quarantined trace an operator could restore by moving its
  // file back would defeat the removal. Absent, every planned deletion deletes, as before.
  readonly quarantine?: (sessionId: string) => void;
  // The state directory the binding lock files live in. Present, a session with a live binder is kept
  // by the reap (CBIND precondition). Absent, no binding is consulted.
  readonly stateDir?: string;
  // Lists the realm containers and inspects each one. Called once, before any verdict or removal.
  readonly listCandidates: () => Promise<readonly ReapCandidate[]>;
  // Judges a candidate against the record that names its container. Called once per record, before any removal.
  readonly verdict: (record: SessionRecord, candidate: InspectedCandidate) => ReapVerdict<Property> | Promise<ReapVerdict<Property>>;
  // Removes one container. A rejection leaves that container unproven unless the proof below no longer lists it.
  readonly remove: (containerId: string) => Promise<void>;
  // Lists the realm containers that still exist. Called once, after every removal; it is the removal proof.
  readonly listSurvivors: () => Promise<readonly string[]>;
}

export interface SelectiveReapResult<Property extends string = string> {
  // Containers that passed the verdict. Their records are kept.
  readonly adopted: readonly { readonly sessionId: string; readonly containerId: string }[];
  // Containers removed and proven gone. The cause is the verdict property that failed, or "no-record". removalCode is the code of
  // the removal's own failure, when the removal threw but the listing proved the container gone: that code is kept, not dropped.
  readonly removed: readonly { readonly containerId: string; readonly cause: Property | "no-record"; readonly removalCode?: ErrorCode }[];
  // Records deleted. The cause is "unreadable" (the record could not be loaded), "no-container" (no candidate names its
  // container) or "verdict-failed" (its container failed the verdict and was removed).
  readonly deleted: readonly { readonly sessionId: string; readonly cause: string; readonly containerId?: string | null }[];
  // Records kept by the binding precondition (CBIND) that no candidate names a container for: neither adopted nor
  // deleted, with the state the record was kept in. The daemon's startup reconcile (SPE-51270) is handed these, so a
  // bound session whose container did not survive is driven back instead of forgotten.
  readonly kept: readonly { readonly sessionId: string; readonly state: SessionRecord["state"] }[];
  // Records quarantined instead of deleted (cause "no-container", when the quarantine seam is
  // present). They are not counted in deleted: nothing was destroyed.
  readonly quarantined?: readonly { readonly sessionId: string; readonly cause: string }[];
  // Per-entry delete/quarantine failures isolated by the reap loop (present only when non-empty, so
  // a clean reap's result shape is unchanged). A failed entry is neither deleted nor quarantined.
  readonly failures?: readonly { readonly sessionId: string; readonly code?: ErrorCode }[];
  // quarantined is optional (F-4): older callers constructing this shape may omit it;
  // readers fall back to quarantined.length.
  readonly counts: { readonly adopted: number; readonly removed: number; readonly deleted: number; readonly quarantined?: number; readonly failures?: number };
}

interface StoredRecord {
  readonly sessionId: string;
  readonly record: SessionRecord | undefined;
}

interface SweepPlan<Property extends string = string> {
  readonly adopted: SelectiveReapResult["adopted"];
  readonly removed: SelectiveReapResult<Property>["removed"];
  readonly deleted: SelectiveReapResult["deleted"];
  readonly kept: SelectiveReapResult["kept"];
}

// Runs the selective reap. The sweep never deletes a record: the records are deleted here, only after the sweep has resolved
// with every removal proven. A sweep that misses the bound rejects, and its late result is ignored, so it deletes no record.
// Once the bound expires the sweep starts no further removal, so a late sweep cannot remove a container either. The promise
// settles only after every removal and the proof have finished, or the bound has rejected it.
export async function reapStartupSelective<Property extends string>(deps: SelectiveReapDeps<Property>): Promise<SelectiveReapResult<Property>> {
  const sweep = { open: true };
  const plan = await withTimeout(runSelectiveSweep(deps, sweep), REAP_SWEEP_TIMEOUT_MS, "PODMAN_MACHINE_DOWN").catch(
    (error: unknown) => {
      sweep.open = false;
      throw error;
    },
  );
  const retryDeadlineMs = performance.now() + REAP_RETRY_BUDGET_MS;
  const deleted: { sessionId: string; cause: string; containerId?: string | null }[] = [];
  const quarantined: { sessionId: string; cause: string }[] = [];
  const entryFailures: { sessionId: string; code?: ErrorCode }[] = [];
  // F-6: a verdict-failed record must stay hard-delete-only across boots. Once its
  // container is proven gone, persist containerId=null (when the store can save)
  // BEFORE the delete attempt: if the delete transiently fails, the next boot sees
  // a null-containerId record and hard-deletes it instead of quarantining it as a
  // benign no-container record. Best effort; a store without save is a no-op here.
  // Returns true only when the record is durably marked containerId=null (or
  // already was): a security-failed record left with a string containerId
  // would be quarantined as benign no-container on the next boot.
  // save/loadWithHash are optional store seams: a store that cannot
  // persist returns false here and the caller must not
  // delete-then-resurrect (below).
  const canPersistSecurityDisposition =
    typeof deps.store.save === "function" && typeof deps.store.loadWithHash === "function";
  const persistSecurityDisposition = (sessionId: string): boolean => {
    const { save, loadWithHash } = deps.store;
    if (typeof save !== "function" || typeof loadWithHash !== "function") return false;
    const loaded = loadWithHash.call(deps.store, sessionId);
    // F-5: a null record (absent/unreadable between judge() and here) is NOT
    // a durable containerId=null marking: report not-persisted so the entry
    // fails and its registry entry survives, instead of counting a delete
    // of an already-vanished record as a successful hard-delete.
    if (loaded.record === null) return false;
    if (loaded.record.containerId === null || loaded.record.containerId === undefined) return true;
    save.call(deps.store, { ...loaded.record, containerId: null }, loaded.sha256);
    const after = loadWithHash.call(deps.store, sessionId);
    return after.record !== null && (after.record.containerId === null || after.record.containerId === undefined);
  };
  for (const entry of plan.deleted) {
    try {
      // judge() gives both a null-containerId record and a record whose named container is
      // gone the cause "no-container"; only the latter (containerId is a string) is
      // quarantined. A null-containerId record never had a container and is hard-deleted.
      if (deps.quarantine !== undefined && entry.cause === "no-container" && typeof entry.containerId === "string") {
        deps.quarantine(entry.sessionId);
        quarantined.push({ sessionId: entry.sessionId, cause: entry.cause });
      } else {
        // A store without save/loadWithHash cannot persist the disposition (F-3): hard-delete as before instead of failing it on every boot.
        if (entry.cause === "verdict-failed" && canPersistSecurityDisposition && !persistSecurityDisposition(entry.sessionId)) {
          // F-4: never delete (or leave) a security-failed record whose
          // disposition is not durable: the retry loop below re-persists.
          throw makeRealmError("CLEANUP_FAILED");
        }
        deps.store.delete(entry.sessionId);
        deleted.push({ sessionId: entry.sessionId, cause: entry.cause });
      }
    } catch (error: unknown) {
      // F-6: a store that can never persist (no save/loadWithHash) fails
      // immediately below; retrying it would only burn the shared retry
      // budget sleeping against a permanently unpersistable store.
      if (entry.cause === "verdict-failed" && canPersistSecurityDisposition) {
        // F-2: one persist retry is not enough -- a transient failure that
        // consumes the pre-delete persist and the first catch persist (and
        // the interleaved deletes) would leave a string-containerId record
        // for the next boot to quarantine as benign. Bounded rounds of
        // persist-then-delete: the disposition is durable (verified null)
        // or the record is gone before this entry is reported failed.
        let deleteRetried = false;
        // F-9: bounded persist-then-delete rounds with no early break: a
        // persisted disposition whose delete transiently fails retries in
        // the next round (the loop is synchronous; no interleaving), and a
        // delete is not attempted until the disposition is durable, so a
        // surviving record never loses its marking.
        let pastDeadlineDelete = false;
        for (let attempt = 0; attempt < 5 && !deleteRetried; attempt += 1) {
          const retryRemainingMs = retryDeadlineMs - performance.now();
          // F-3: the budget bounds the backoff sleeps, never the first
          // persist+delete round: breaking before a persist attempt left a
          // record whose disposition became durable just before expiry
          // reported failed with a string containerId for the next boot to
          // quarantine as benign. Round 0 always attempts persist+delete;
          // later rounds stop once the shared budget is spent.
          if (attempt > 0 && retryRemainingMs <= 0) break;
          if (retryRemainingMs > 0) sleepSyncMs(Math.min(25 * 2 ** attempt, retryRemainingMs));
          let persisted: boolean;
          try { persisted = persistSecurityDisposition(entry.sessionId); } catch { persisted = false; }
          if (!persisted) continue;
          try {
            deps.store.delete(entry.sessionId);
            // F-3: a delete that lands only after the shared retry budget
            // expired is not counted deleted: the aggregate bound promised
            // across every record would otherwise be exceeded silently.
            if (performance.now() > retryDeadlineMs) { pastDeadlineDelete = true; break; }
            deleted.push({ sessionId: entry.sessionId, cause: entry.cause });
            deleteRetried = true;
          } catch { /* next round retries persist + delete */ }
        }
        if (deleteRetried) continue;
        if (pastDeadlineDelete) {
          entryFailures.push({ sessionId: entry.sessionId, code: "CLEANUP_FAILED" });
          continue;
        }
        // F-3: before reporting failed, make one final unbudgeted persist
        // attempt so a record surviving the budget never keeps a string
        // containerId that the next boot would read as benign no-container
        // (a durable containerId=null record hard-deletes there instead).
        if (!deleteRetried) { try { persistSecurityDisposition(entry.sessionId); } catch { /* reported failed below */ } }
      }
      // A throw is a failure even when the record is already gone from the live
      // store (a quarantine that moved the trace but then failed its stamp
      // throws CLEANUP_FAILED after unlinking the source): counting it as a
      // clean quarantine would swallow the store's code, and startup counts no
      // failure for it. The failed entry is neither deleted nor quarantined.
      const code = causeOf(error);
      entryFailures.push(code === undefined ? { sessionId: entry.sessionId } : { sessionId: entry.sessionId, code });
    }
  }
  return {
    adopted: plan.adopted,
    removed: plan.removed,
    deleted,
    kept: plan.kept,
    quarantined,
    ...(entryFailures.length === 0 ? {} : { failures: entryFailures }),
    counts: {
      adopted: plan.adopted.length,
      removed: plan.removed.length,
      deleted: deleted.length,
      quarantined: quarantined.length,
      ...(entryFailures.length === 0 ? {} : { failures: entryFailures.length }),
    },
  };
}

// Reads the records, lists and inspects the candidates, judges them, then removes and proves the removals. Nothing is deleted here.
async function runSelectiveSweep<Property extends string>(deps: SelectiveReapDeps<Property>, sweep: { open: boolean }): Promise<SweepPlan<Property>> {
  const records = readRecords(deps.store);
  const candidates = (await deps.listCandidates()).map(inspectedOrThrow);
  const plan = await judge(deps, records, candidates);
  const removalCodes = await removeAndProve(
    deps,
    plan.removed.map((entry) => entry.containerId),
    sweep,
  );
  return {
    ...plan,
    removed: plan.removed.map((entry) => {
      const removalCode = removalCodes.get(entry.containerId);
      return removalCode === undefined ? entry : { ...entry, removalCode };
    }),
  };
}

// Every stored record. A record that cannot be loaded names no container, so it is deleted as unreadable. Its container, if one
// is still running, is then a candidate with no record and is removed as such.
function readRecords(store: Pick<SessionStore, "list" | "load">): readonly StoredRecord[] {
  return store.list().map((sessionId): StoredRecord => {
    try {
      return { sessionId, record: store.load(sessionId) ?? undefined };
    } catch {
      return { sessionId, record: undefined };
    }
  });
}

// A candidate whose inspection failed rejects the whole reap before anything is removed. The next start retries.
function inspectedOrThrow(candidate: ReapCandidate): InspectedCandidate {
  if (!candidate.inspection.ok) {
    throw makeRealmError("REALM_STOPPING", causeOf(candidate.inspection.error));
  }
  return { containerId: candidate.containerId, labels: candidate.labels, inspect: candidate.inspection.inspect };
}

// Matches each record to the candidate that carries its container id, and decides adoption, removal and deletion. Every
// verdict is taken here, before any removal, so a verdict that throws rejects the reap with nothing removed.
async function judge<Property extends string>(
  deps: SelectiveReapDeps<Property>,
  records: readonly StoredRecord[],
  candidates: readonly InspectedCandidate[],
): Promise<SweepPlan<Property>> {
  const byContainer = new Map<string, InspectedCandidate>(
    candidates.map((candidate): [string, InspectedCandidate] => [candidate.containerId, candidate]),
  );
  const named = new Set<string>();
  const adopted: { sessionId: string; containerId: string }[] = [];
  const removed = new Map<string, Property | "no-record">();
  const deleted: { sessionId: string; cause: string; containerId?: string | null }[] = [];
  const kept: { sessionId: string; state: SessionRecord["state"] }[] = [];
  for (const { sessionId, record } of records) {
    // Cross-process binding precondition (CBIND, D-87 extended): a session with a live binder is kept.
    // The reap deletes no binding lock file of an adopted session; takeover handles the rest.
    const bound =
      record?.state !== "unbound" && deps.stateDir !== undefined && bindingIsLive(bindingLockPathOf(deps.stateDir, sessionId));
    if (bound) {
      const candidate = typeof record?.containerId === "string" ? byContainer.get(record.containerId) : undefined;
      if (candidate !== undefined) {
        named.add(candidate.containerId);
        adopted.push({ sessionId, containerId: candidate.containerId });
      } else if (record !== undefined) {
        // Kept by the precondition but with no container to adopt: the record survives, and the keep is
        // reported so the daemon can drive the session back (SPE-51270).
        kept.push({ sessionId, state: record.state });
      }
      continue;
    }
    if (record === undefined) {
      deleted.push({ sessionId, cause: "unreadable" });
      continue;
    }
    const candidate = typeof record.containerId === "string" ? byContainer.get(record.containerId) : undefined;
    if (candidate === undefined) {
      deleted.push({ sessionId, cause: "no-container", containerId: record.containerId ?? null });
      continue;
    }
    named.add(candidate.containerId);
    const verdict = await deps.verdict(record, candidate);
    if (verdict.ok) {
      adopted.push({ sessionId, containerId: candidate.containerId });
    } else {
      removed.set(candidate.containerId, verdict.property);
      deleted.push({ sessionId, cause: "verdict-failed" });
    }
  }
  for (const candidate of candidates) {
    if (!named.has(candidate.containerId)) {
      removed.set(candidate.containerId, "no-record");
    }
  }
  return {
    adopted,
    removed: [...removed].map(([containerId, cause]) => ({ containerId, cause })),
    deleted,
    kept,
  };
}

// Removes every planned container, then proves the removals with one listing taken after all of them. A removal that
// throws is still proven when the listing no longer holds the container, as the sweep's own removal is. A container the
// listing still holds, or a listing that fails, rejects the reap with REALM_STOPPING. Every removal's code is returned, proven or not.
async function removeAndProve(deps: SelectiveReapDeps, containerIds: readonly string[], sweep: { open: boolean }): Promise<ReadonlyMap<string, ErrorCode | undefined>> {
  if (containerIds.length === 0) {
    return new Map();
  }
  const failures = new Map<string, ErrorCode | undefined>();
  for (const containerId of containerIds) {
    if (!sweep.open) {
      throw makeRealmError("PODMAN_MACHINE_DOWN");
    }
    try {
      await deps.remove(containerId);
    } catch (error: unknown) {
      failures.set(containerId, causeOf(error));
    }
  }
  let survivors: ReadonlySet<string>;
  try {
    survivors = new Set(await deps.listSurvivors());
  } catch (error: unknown) {
    throw makeRealmError("REALM_STOPPING", causeOf(error));
  }
  for (const containerId of containerIds) {
    if (survivors.has(containerId)) {
      throw makeRealmError("REALM_STOPPING", failures.get(containerId));
    }
  }
  return failures;
}

// Synchronous sleep for the security-disposition retry backoff (as in
// events/spool.ts). A throwing wait (no Atomics in this runtime) degrades
// to an immediate retry rather than masking the disposition failure.
function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* retry immediately */ }
}

// The catalogue code of a RealmError, or undefined for any other error.
function causeOf(error: unknown): ErrorCode | undefined {
  return error instanceof RealmError ? error.code : undefined;
}
