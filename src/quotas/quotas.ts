// Disk and state quotas (Phase 62). Measured defaults, refuse-plus-advise fit decisions,
// hold-protected eviction selection, and projected-exhaustion estimates. Pure: no filesystem,
// no clock, no environment. The inventory walker (inventory.ts) supplies the inputs; the
// checkpoint library, the CLI, the daemon status path and the doctor check consume the outputs.

export interface QuotaLimits {
  readonly maxCheckpointsPerSession: number;
  readonly maxCheckpointBytesPerSession: number;
  readonly maxStateBytes: number;
}

// The operator's quota keys in config.json (src/runtime/config.ts). Every key is optional;
// resolveQuotaLimits fills the measured default for an absent one.
export interface QuotaInput {
  readonly maxCheckpointsPerSession?: number;
  readonly maxCheckpointBytesPerSession?: number;
  readonly maxStateBytes?: number;
}

// Measured 2026-11-29 on the VPS live realms (realm, realmdev, realmlive):
// state totals ~39.4 MB, dominated by bin/ (a 37.5 MB supervisor install, not growth);
// mutable state per stack 42-227 KB with zero checkpoints anywhere; project workspaces
// 56.8 MB (realm) and 1.08 GB (realmdev), so one checkpoint of the largest live project
// costs ~1.1 GB. The per-session byte cap sits ~7x above that largest measured single
// checkpoint, the count cap keeps a generous restore history, and the state cap sits
// ~400x above the largest measured state total: normal use never trips them, only
// runaway growth refuses.
export const DEFAULT_MAX_CHECKPOINTS_PER_SESSION = 10;
export const DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION = 8 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024 * 1024;

export function resolveQuotaLimits(input: QuotaInput): QuotaLimits {
  return {
    maxCheckpointsPerSession: input.maxCheckpointsPerSession ?? DEFAULT_MAX_CHECKPOINTS_PER_SESSION,
    maxCheckpointBytesPerSession:
      input.maxCheckpointBytesPerSession ?? DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION,
    maxStateBytes: input.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES,
  };
}

// One committed checkpoint as the inventory reports it. mtimeMs orders oldest-first;
// incomplete partials never appear here (recovery owns those, never eviction).
export interface CheckpointDescriptor {
  readonly id: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export type QuotaScope = "checkpoints-per-session" | "checkpoint-bytes-per-session" | "state-bytes";

// A cap that does not fit, with the operator-facing remedy. Numbers are sizes and counts,
// never secrets or paths, so the advice is safe for stderr and doctor output.
export interface QuotaBreach {
  readonly scope: QuotaScope;
  readonly limit: number;
  readonly used: number;
  readonly advice: string;
}

// One session's post-create usage as the tenant aggregation sums it. Counts include the
// pending create for the creating session; bytes are committed checkpoint bytes plus the
// estimated new checkpoint for the creating session.
export interface TenantSessionUsage {
  readonly sessionId: string;
  readonly checkpointCount: number;
  readonly checkpointBytes: number;
}

export interface QuotaFitInput {
  readonly sessionId: string;
  // Committed checkpoints after the pending create (count includes the one being created).
  readonly checkpointCount: number;
  // Bytes of the session's checkpoint directory plus the estimated new checkpoint, when known.
  readonly checkpointBytes: number;
  readonly stateBytes: number;
  readonly limits: QuotaLimits;
  // The tenancy key (Session Record work identity) when this fit is scoped to one tenant.
  // Absent, the fit is the unscoped per-session fit exactly as before.
  readonly tenant?: string;
  // The tenant's sessions with post-create usage. When present with sessionTenant, the fit
  // sums checkpoint count and bytes over the tenant's sessions instead of the single
  // session's figures: a runaway tenant reaches the cap while a sibling tenant with
  // headroom is unaffected. The whole-state byte cap is never tenancy-scoped.
  readonly tenantSessions?: readonly TenantSessionUsage[];
  // Session-id to tenant-key identity, supplied by the caller from the session records.
  // Passed in as a map; quota code never reads a store to resolve it.
  readonly sessionTenant?: ReadonlyMap<string, string>;
}

// Refuse-plus-advise: undefined when everything fits, otherwise the first breached cap with
// the remedy. The count cap is checked first because it is the cheapest to fix (eviction),
// then the per-session bytes, then the whole-state bytes.
export function checkQuotaFit(input: QuotaFitInput): QuotaBreach | undefined {
  let checkpointCount = input.checkpointCount;
  let checkpointBytes = input.checkpointBytes;
  if (
    input.tenant !== undefined &&
    input.tenantSessions !== undefined &&
    input.sessionTenant !== undefined
  ) {
    checkpointCount = 0;
    checkpointBytes = 0;
    for (const session of input.tenantSessions) {
      if (input.sessionTenant.get(session.sessionId) === input.tenant) {
        checkpointCount += session.checkpointCount;
        checkpointBytes += session.checkpointBytes;
      }
    }
  }
  const subject = input.tenant !== undefined ? `tenant ${input.tenant}` : `session ${input.sessionId}`;
  const holder = input.tenant !== undefined ? "of this tenant" : "of this session";
  if (checkpointCount > input.limits.maxCheckpointsPerSession) {
    return {
      scope: "checkpoints-per-session",
      limit: input.limits.maxCheckpointsPerSession,
      used: checkpointCount,
      advice:
        `${subject} holds ${String(checkpointCount)} checkpoints against ` +
        `maxCheckpointsPerSession ${String(input.limits.maxCheckpointsPerSession)}: ` +
        `remove the oldest checkpoint directories ${holder} or raise ` +
        `maxCheckpointsPerSession in config.json`,
    };
  }
  if (checkpointBytes > input.limits.maxCheckpointBytesPerSession) {
    return {
      scope: "checkpoint-bytes-per-session",
      limit: input.limits.maxCheckpointBytesPerSession,
      used: checkpointBytes,
      advice:
        `${subject} checkpoints use ${formatBytes(checkpointBytes)} against ` +
        `maxCheckpointBytesPerSession ${formatBytes(input.limits.maxCheckpointBytesPerSession)}: ` +
        `remove the oldest checkpoint directories ${holder} or raise ` +
        `maxCheckpointBytesPerSession in config.json`,
    };
  }
  if (input.stateBytes > input.limits.maxStateBytes) {
    return {
      scope: "state-bytes",
      limit: input.limits.maxStateBytes,
      used: input.stateBytes,
      advice:
        `state uses ${formatBytes(input.stateBytes)} against maxStateBytes ` +
        `${formatBytes(input.limits.maxStateBytes)}: ` +
        `remove old checkpoints or raise maxStateBytes in config.json`,
    };
  }
  return undefined;
}

export type EvictionHold = "active-session" | "only-checkpoint" | "most-recent" | "partial" | "lineage";

export interface HeldCheckpoint {
  readonly checkpoint: CheckpointDescriptor;
  readonly hold: EvictionHold;
}

export interface EvictionPlan {
  // Oldest-first: evict from the front until the caps fit.
  readonly evict: readonly CheckpointDescriptor[];
  // Every checkpoint the holds protect, each with its reason, so a test can prove each hold.
  readonly held: readonly HeldCheckpoint[];
}

// Hold-protected eviction selection over the session's committed checkpoints:
//   - active-session: while the session's sandbox is active nothing is evictable;
//   - only-checkpoint: the last remaining checkpoint is never evicted;
//   - most-recent: the newest checkpoint is never evicted;
//   - partial: incomplete entries are never evictable (recovery owns them);
//   - lineage: a checkpoint whose id is in `lineageHeld` (a phase-boundary or pre-reset snapshot that the lineage graph or a
//     reset rollback depends on) is never evictable.
// The input mixes committed and partial entries; only committed ones with complete: true
// are candidates. Everything else is reported held.
export function selectEvictionCandidates(
  checkpoints: readonly (CheckpointDescriptor & { readonly complete: boolean })[],
  isActiveSession: boolean,
  lineageHeld: ReadonlySet<string> = new Set<string>(),
): EvictionPlan {
  if (isActiveSession) {
    return {
      evict: [],
      held: checkpoints.map((checkpoint) => ({ checkpoint, hold: "active-session" as const })),
    };
  }
  const committed = checkpoints.filter((checkpoint) => checkpoint.complete);
  const partials: readonly HeldCheckpoint[] = checkpoints
    .filter((checkpoint) => !checkpoint.complete)
    .map((checkpoint) => ({ checkpoint, hold: "partial" as const }));
  if (committed.length <= 1) {
    return {
      evict: [],
      held: [
        ...committed.map((checkpoint) => ({ checkpoint, hold: "only-checkpoint" as const })),
        ...partials,
      ],
    };
  }
  const oldestFirst = [...committed].sort(
    (a, b) => a.mtimeMs - b.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const newest = oldestFirst[oldestFirst.length - 1];
  if (newest === undefined) {
    return { evict: [], held: [...partials] };
  }
  const others = oldestFirst.filter((checkpoint) => checkpoint.id !== newest.id);
  return {
    evict: others.filter((checkpoint) => !lineageHeld.has(checkpoint.id)),
    held: [
      { checkpoint: newest, hold: "most-recent" as const },
      ...others
        .filter((checkpoint) => lineageHeld.has(checkpoint.id))
        .map((checkpoint) => ({ checkpoint, hold: "lineage" as const })),
      ...partials,
    ],
  };
}

export type ExhaustionProjection =
  | { readonly kind: "within-quota" }
  | { readonly kind: "insufficient-history" }
  | {
      readonly kind: "projected";
      readonly daysUntilExhaustion: number;
      readonly dailyGrowthBytes: number;
    };

// Projected exhaustion of the per-session byte cap from checkpoint history: the growth rate
// is total committed bytes over the oldest-to-newest span, and the projection divides the
// remaining headroom by that rate. Fewer than two distinct timestamps, no growth, or no
// headroom pressure reports honestly instead of inventing a date.
export function projectCheckpointExhaustion(
  checkpoints: readonly CheckpointDescriptor[],
  bytesCap: number,
  nowMs: number,
): ExhaustionProjection {
  const total = checkpoints.reduce((sum, checkpoint) => sum + checkpoint.bytes, 0);
  const remaining = bytesCap - total;
  if (checkpoints.length < 2 || total <= 0) {
    return { kind: "insufficient-history" };
  }
  const oldest = Math.min(...checkpoints.map((checkpoint) => checkpoint.mtimeMs));
  const newest = Math.max(...checkpoints.map((checkpoint) => checkpoint.mtimeMs));
  const end = Math.max(nowMs, newest);
  const spanDays = (end - oldest) / 86_400_000;
  if (!(spanDays > 0)) {
    return { kind: "insufficient-history" };
  }
  const dailyGrowthBytes = total / spanDays;
  if (!(dailyGrowthBytes > 0)) {
    return { kind: "within-quota" };
  }
  if (remaining <= 0) {
    return { kind: "projected", daysUntilExhaustion: 0, dailyGrowthBytes };
  }
  return {
    kind: "projected",
    daysUntilExhaustion: Math.floor(remaining / dailyGrowthBytes),
    dailyGrowthBytes,
  };
}

// The per-project quota line of the status reply and the doctor report (Phase 62). JSON-safe:
// counts, bytes, the resolved caps, and the projected exhaustion. Counts are committed
// checkpoints; bytes are the session checkpoint directory on disk. The session identity
// rides on the outer status reply, so the line itself carries no session id: two sessions
// with the same checkpoint state report the same line on every surface.
export interface SessionQuotaUsage {
  readonly checkpoints: number;
  readonly checkpointBytes: number;
  readonly limits: QuotaLimits;
  readonly projection: ExhaustionProjection;
}

// Fixed-unit byte rendering for advice and reports. One decimal, no path, no secret.
export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = units[0];
  for (const next of units.slice(1)) {
    if (value < 1024) {
      break;
    }
    value /= 1024;
    unit = next;
  }
  return `${value.toFixed(1)} ${unit ?? "B"}`;
}

// The structured refusal a quota exhaustion surfaces beside the human message (the U2
// envelope shape: state, reason and retryable next to the message). The quota payload
// (scope, limit, used, advice) rides along so a dispatcher can map the refusal without
// string-matching the advice. reason is the breached scope token; message is the advice.
export interface QuotaRefusalEnvelope {
  readonly state: "quota-exhausted";
  readonly reason: string;
  readonly retryable: boolean;
  readonly message: string;
  readonly scope: QuotaScope;
  readonly limit: number;
  readonly used: number;
  readonly advice: string;
}

export function quotaRefusalFromBreach(breach: QuotaBreach): QuotaRefusalEnvelope {
  return {
    state: "quota-exhausted",
    reason: breach.scope,
    retryable: false,
    message: breach.advice,
    scope: breach.scope,
    limit: breach.limit,
    used: breach.used,
    advice: breach.advice,
  };
}
