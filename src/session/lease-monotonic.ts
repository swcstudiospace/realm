// The production monotonic source of the lease store (Realm 20, E5). A wall clock can step backward or forward (an NTP
// correction, a VM resume), so a lease's expiry and a heartbeat's age are measured on CLOCK_MONOTONIC, which never steps. Node's
// process.hrtime reads it, and on Linux it is shared by every process of the boot, so the daemon, the crew service and the
// doctor agree on one reading. A reading means something only within one boot, so the source carries the boot id, and a lease
// stamped under another boot is judged on the wall clock (src/core/lease-contract.ts, leaseNowMs).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isBootId } from "../core/lease-contract.js";
import type { MonotonicSource } from "./lease.js";

const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

// The id of the running boot, from the kernel; null when it cannot be read or is not a bounded label.
function kernelBootId(): string | null {
  try {
    const text = readFileSync(BOOT_ID_PATH, "utf8").trim();
    return isBootId(text) ? text : null;
  } catch {
    // No boot id (not Linux, or /proc is hidden): the caller falls back to an id of this process alone, which no other
    // process shares, so a lease stamped here is never judged on a reading of another process.
    return null;
  }
}

// The production source. readBootId is a seam for tests; production passes none.
export function productionLeaseMonotonic(readBootId: () => string | null = kernelBootId): MonotonicSource {
  const bootId = readBootId() ?? `process-${randomUUID()}`;
  return { bootId, nowMs: () => Number(process.hrtime.bigint() / 1_000_000n) };
}
