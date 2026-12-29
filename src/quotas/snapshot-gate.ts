// Snapshot quota gate (Phase 62). Moved verbatim from src/session/checkpoint.ts with zero
// behavior change: after the workspace scan, the new checkpoint's size is estimated from the
// scan instead of guessed, and the count and byte caps see the post-create totals. Past a cap
// the gate evicts oldest-first under the holds of selectEvictionCandidates (never under an
// active sandbox, never the only or the newest checkpoint, never a partial), and refuses with
// POLICY_DENIED when nothing evictable fits. A sandbox predicate that throws reads as active:
// an unproven sandbox never loses a checkpoint. The checkpoint library supplies the bounded
// filesystem seams; snapshotLocked keeps calling enforceSnapshotQuota.
//
// Tenancy (Phase 79, U3): an optional tenant scopes the fit to that tenant's sessions via
// the passed-in tenancy map, so a runaway tenant is capped against the tenant aggregate
// while a sibling tenant with headroom is unaffected. Eviction stays inside the creating
// session under the same holds; an exhaustion refuse carries the quota payload (scope,
// limit, used, advice) in the U2 envelope shape on the thrown RealmError, never dropped.
// Unscoped callers observe exactly the Phase 62 semantics.
import { RealmError } from "../core/errors.js";
import type { CheckpointRecord } from "./inventory.js";
import {
  checkQuotaFit,
  quotaRefusalFromBreach,
  selectEvictionCandidates,
  type QuotaBreach,
  type QuotaLimits,
  type QuotaRefusalEnvelope,
  type TenantSessionUsage,
} from "./quotas.js";

export interface SnapshotQuotaSeams {
  // The session's checkpoint records, oldest mtime first; absent directories read as none.
  readonly listRecords: () => Promise<readonly CheckpointRecord[]>;
  // The logical bytes of the whole state directory.
  readonly readStateBytes: () => Promise<number>;
  // Whether the session's sandbox is running. A throw reads as active (unproven keeps data).
  readonly probeActive: () => Promise<boolean>;
  // Removes one checkpoint directory of the session by id.
  readonly evict: (id: string) => Promise<void>;
  // The checkpoint ids that must never be evicted (boundary and pre-reset snapshots the lineage depends on). Required, so no
  // caller can evict lineage history by leaving it out. Read for a lineage-held create, and otherwise only when the caps are
  // exceeded and a checkpoint is otherwise evictable; a throw then refuses the create, since an unreadable lineage proves
  // nothing about what is safe to delete.
  readonly lineageHeld: () => ReadonlySet<string>;
  // Session-id to tenant-key identity from the session records, passed in by the caller.
  // Never read from a store; absent, the tenant fit is unavailable and the gate is unscoped.
  readonly tenantOf?: ReadonlyMap<string, string>;
  // Every session of the tenant with its checkpoint records, including the creating
  // session's; the gate counts the creating session separately with the pending create.
  readonly listTenantSessions?: (tenant: string) => Promise<readonly TenantSessionRecords[]>;
}

export interface TenantSessionRecords {
  readonly sessionId: string;
  readonly records: readonly CheckpointRecord[];
}

export interface SnapshotQuotaOptions {
  // The tenancy key (Session Record work identity) to scope this fit to. Absent, the fit
  // and the eviction are exactly the unscoped Phase 62 behavior.
  readonly tenant?: string;
  // The create is itself lineage-held once committed (a phase-boundary or pre-reset snapshot). It is admitted only while
  // the held checkpoints, itself included, leave room for EVICTABLE_RESERVE evictable ones under the per-session caps and
  // the whole-state cap.
  readonly heldByLineage?: boolean;
}

// The room a lineage-held create must leave under the per-session and whole-state caps: the newest checkpoint, which is
// never evicted, and the next create. Held checkpoints therefore never fill a cap, so a plain create always has a checkpoint
// to evict.
const EVICTABLE_RESERVE = 2;

// The breach a lineage-held create would cause by leaving less than EVICTABLE_RESERVE evictable slots, each estimated at the
// new create's size (the same workspace). The whole-state figure is the state with every evictable checkpoint of the session
// removed, plus the create and the reserve: eviction can free nothing more, so held bytes never fill the state budget.
function heldReserveBreach(
  sessionId: string,
  committed: readonly CheckpointRecord[],
  held: ReadonlySet<string>,
  newBytes: number,
  stateBytes: number,
  quota: QuotaLimits,
): QuotaBreach | undefined {
  let keptCount = 0;
  let keptBytes = 0;
  let evictableBytes = 0;
  for (const record of committed) {
    if (held.has(record.id)) {
      keptCount += 1;
      keptBytes += record.bytes;
    } else {
      evictableBytes += record.bytes;
    }
  }
  const reserveBytes = newBytes * (1 + EVICTABLE_RESERVE);
  const breach = checkQuotaFit({
    sessionId,
    checkpointCount: keptCount + 1 + EVICTABLE_RESERVE,
    checkpointBytes: keptBytes + reserveBytes,
    stateBytes: Math.max(0, stateBytes - evictableBytes) + reserveBytes,
    limits: quota,
  });
  if (breach === undefined) {
    return undefined;
  }
  const key =
    breach.scope === "checkpoints-per-session"
      ? "maxCheckpointsPerSession"
      : breach.scope === "checkpoint-bytes-per-session"
        ? "maxCheckpointBytesPerSession"
        : "maxStateBytes";
  return {
    ...breach,
    advice:
      `session ${sessionId}: boundary and pre-reset snapshots, which are never evicted, would leave no room for ` +
      `${String(EVICTABLE_RESERVE)} evictable checkpoints under ${key}: remove old boundary checkpoint directories ` +
      `or raise ${key} in config.json`,
  };
}

// A quota exhaustion refusal. The catalogue code stays POLICY_DENIED (same reason, same
// retryable) so existing callers map it unchanged; the quota payload rides along for a
// dispatcher that wants the typed envelope instead of matching the advice text.
export class QuotaRefusalError extends RealmError {
  declare readonly quota: QuotaBreach;
  declare readonly refusal: QuotaRefusalEnvelope;

  constructor(breach: QuotaBreach) {
    super("POLICY_DENIED");
    this.quota = breach;
    this.refusal = quotaRefusalFromBreach(breach);
  }
}

export async function enforceSnapshotQuota(
  sessionId: string,
  newBytes: number,
  quota: QuotaLimits,
  seams: SnapshotQuotaSeams,
  options?: SnapshotQuotaOptions,
): Promise<void> {
  const records = await seams.listRecords();
  const committed = records.filter((record) => record.complete);
  const committedBytes = committed.reduce((sum, record) => sum + record.bytes, 0);
  const stateBytes = await seams.readStateBytes();
  const tenant = options?.tenant;
  const tenantScoped =
    tenant !== undefined && seams.tenantOf !== undefined && seams.listTenantSessions !== undefined;
  const otherSessions: TenantSessionUsage[] = [];
  let tenantMap: Map<string, string> | undefined;
  if (tenantScoped) {
    tenantMap = new Map(seams.tenantOf);
    tenantMap.set(sessionId, tenant);
    const tenantSessions = await seams.listTenantSessions(tenant);
    for (const entry of tenantSessions) {
      if (entry.sessionId === sessionId) {
        continue;
      }
      const own = entry.records.filter((record) => record.complete);
      otherSessions.push({
        sessionId: entry.sessionId,
        checkpointCount: own.length,
        checkpointBytes: own.reduce((sum, record) => sum + record.bytes, 0),
      });
    }
  }
  const fit = (evictedCount: number, evictedBytes: number): QuotaBreach | undefined => {
    const creating: TenantSessionUsage = {
      sessionId,
      checkpointCount: committed.length + 1 - evictedCount,
      checkpointBytes: committedBytes + newBytes - evictedBytes,
    };
    const stateAfterCreate = Math.max(0, stateBytes - evictedBytes) + newBytes;
    if (tenantScoped && tenantMap !== undefined) {
      return checkQuotaFit({
        sessionId,
        checkpointCount: creating.checkpointCount,
        checkpointBytes: creating.checkpointBytes,
        stateBytes: stateAfterCreate,
        limits: quota,
        tenant,
        tenantSessions: [...otherSessions, creating],
        sessionTenant: tenantMap,
      });
    }
    return checkQuotaFit({
      sessionId,
      checkpointCount: creating.checkpointCount,
      checkpointBytes: creating.checkpointBytes,
      stateBytes: stateAfterCreate,
      limits: quota,
    });
  };
  const held = options?.heldByLineage === true ? seams.lineageHeld() : undefined;
  if (held !== undefined) {
    const reserve = heldReserveBreach(sessionId, committed, held, newBytes, stateBytes, quota);
    if (reserve !== undefined) {
      throw new QuotaRefusalError(reserve);
    }
  }
  if (fit(0, 0) === undefined) {
    return;
  }
  let active: boolean;
  try {
    active = await seams.probeActive();
  } catch {
    active = true;
  }
  // For a plain create the lineage holds are read only when the plan has a candidate to evict, so a lineage that cannot be
  // read refuses only a create that would otherwise delete a checkpoint.
  const unheld = selectEvictionCandidates(records, active);
  const plan =
    unheld.evict.length === 0 ? unheld : selectEvictionCandidates(records, active, held ?? seams.lineageHeld());
  let evictedCount = 0;
  let evictedBytes = 0;
  for (const candidate of plan.evict) {
    if (fit(evictedCount, evictedBytes) === undefined) {
      break;
    }
    await seams.evict(candidate.id);
    evictedCount += 1;
    evictedBytes += candidate.bytes;
  }
  const breach = fit(evictedCount, evictedBytes);
  if (breach !== undefined) {
    throw new QuotaRefusalError(breach);
  }
}
