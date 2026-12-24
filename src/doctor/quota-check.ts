// The disk-quotas doctor item (Phase 62). Reports per-project checkpoint usage against the
// resolved quota caps with projected exhaustion, plus the whole-state total against its cap, and
// the events spool finding when the spool is failing (src/doctor/event-spool-check.ts).
// Details name session ids, counts and sizes, never paths: doctor output stays path-free.

import { withTimeout } from "../core/timeout.js";
import { eventSpoolFinding, withEventSpoolFinding } from "./event-spool-check.js";
import type { RuntimeConfig } from "../runtime/config.js";
import { collectStateInventory, type StateInventory } from "../quotas/inventory.js";
import {
  checkQuotaFit,
  formatBytes,
  projectCheckpointExhaustion,
  resolveQuotaLimits,
} from "../quotas/quotas.js";
import type { CheckResult } from "./checks.js";

export interface QuotaCheckOptions {
  // The state directory (D-37), resolved by the caller.
  readonly stateDir: string;
  // Loaded runtime config. Absent, the measured defaults in src/quotas/quotas.ts apply.
  readonly runtimeConfig?: RuntimeConfig;
  // Test seam. Reads the whole state inventory for the state directory.
  readonly inventory?: (stateDir: string) => Promise<StateInventory>;
  // Test seam for the projection clock.
  readonly nowMs?: number;
  // The bound on the inventory read, in milliseconds. Defaults to 10000.
  readonly timeoutMs?: number;
}

const QUOTA_CHECK_TIMEOUT_MS = 10_000;
// A project or the state at or above this fraction of a cap warns before it refuses.
const WARN_FRACTION = 0.8;
// A projected exhaustion at or under this many days warns.
const WARN_PROJECTION_DAYS = 30;

// The disk-quotas item: the checkpoint and state quotas, and the finding of the events spool (E19) when it is failing.
export async function quotaCheck(options: QuotaCheckOptions): Promise<CheckResult> {
  return withEventSpoolFinding(await quotaUsageCheck(options), eventSpoolFinding(options.stateDir));
}

async function quotaUsageCheck(options: QuotaCheckOptions): Promise<CheckResult> {
  const id = "disk-quotas" as const;
  const limits = resolveQuotaLimits(options.runtimeConfig ?? {});
  const nowMs = options.nowMs ?? Date.now();
  let inventory: StateInventory;
  try {
    const read = options.inventory ?? ((dir: string): Promise<StateInventory> => collectStateInventory(dir));
    inventory = await withTimeout(
      read(options.stateDir),
      options.timeoutMs ?? QUOTA_CHECK_TIMEOUT_MS,
      "TOOL_TIMEOUT",
    );
  } catch {
    return {
      id,
      status: "warn",
      detail: "disk usage inventory is unavailable; quotas cannot be checked on this run",
      fix: "re-run realm doctor; if the state directory is unreadable, repair its permissions",
    };
  }
  const lines: string[] = [];
  let failed: string | undefined;
  let warned: string | undefined;
  for (const session of inventory.sessions) {
    const committed = session.checkpoints.filter((checkpoint) => checkpoint.complete);
    const used = committed.reduce((sum, checkpoint) => sum + checkpoint.bytes, 0);
    const breach = checkQuotaFit({
      sessionId: session.sessionId,
      checkpointCount: committed.length,
      checkpointBytes: used,
      stateBytes: inventory.totalBytes,
      limits,
    });
    const projection = projectCheckpointExhaustion(
      committed,
      limits.maxCheckpointBytesPerSession,
      nowMs,
    );
    const projected =
      projection.kind === "projected" ? `, ~${String(projection.daysUntilExhaustion)} days at current growth` : "";
    lines.push(
      `${session.sessionId}: ${String(committed.length)} checkpoints, ` +
        `${formatBytes(used)} of ${formatBytes(limits.maxCheckpointBytesPerSession)} ` +
        `(${percent(used, limits.maxCheckpointBytesPerSession)}%)${projected}`,
    );
    if (breach !== undefined && failed === undefined) {
      failed = breach.advice;
    }
    if (
      warned === undefined &&
      (used >= limits.maxCheckpointBytesPerSession * WARN_FRACTION ||
        committed.length >= limits.maxCheckpointsPerSession * WARN_FRACTION ||
        (projection.kind === "projected" && projection.daysUntilExhaustion <= WARN_PROJECTION_DAYS))
    ) {
      warned =
        `session ${session.sessionId} is near a quota cap: ` +
        `remove old checkpoints or raise the quota keys in config.json`;
    }
  }
  if (inventory.totalBytes >= limits.maxStateBytes && failed === undefined) {
    failed =
      `state uses ${formatBytes(inventory.totalBytes)} against maxStateBytes ` +
      `${formatBytes(limits.maxStateBytes)}: ` +
      `remove old checkpoints or raise maxStateBytes in config.json`;
  }
  if (failed === undefined && warned === undefined && inventory.totalBytes >= limits.maxStateBytes * WARN_FRACTION) {
    warned = "state usage is near maxStateBytes: remove old checkpoints or raise maxStateBytes in config.json";
  }
  lines.push(
    `state total: ${formatBytes(inventory.totalBytes)} of ${formatBytes(limits.maxStateBytes)} ` +
      `(${percent(inventory.totalBytes, limits.maxStateBytes)}%)`,
  );
  if (failed !== undefined) {
    return { id, status: "fail", detail: lines.join("; "), fix: failed };
  }
  if (warned !== undefined) {
    return { id, status: "warn", detail: lines.join("; "), fix: warned };
  }
  return { id, status: "pass", detail: lines.join("; "), fix: null };
}

function percent(used: number, cap: number): string {
  if (!(cap > 0)) {
    return "0";
  }
  return String(Math.floor((used / cap) * 100));
}
