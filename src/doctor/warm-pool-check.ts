// The warm-pool doctor item (Realm 20, E7), appended last, after dev-tools. It reads the policy's warmPool key and the slot
// records under the state directory, and reports whether the pool is off, filled, empty or carrying slots it should not. A pool
// that is off while slot files remain, a corrupt or expired slot, and a pool that has not filled yet all warn, never fail:
// slots are an optimisation, and the daemon reaps what it cannot trust at its next start. Heal has no repair for this item
// (see CHECK_REPAIRS in heal.ts): the daemon fills and rotates the pool itself. Read-only; the detail names counts and the
// policy numbers only, never a path or a slot id.

import { existsSync } from "node:fs";
import { loadPolicyFileDetailed } from "../core/policy.js";
import { MAX_CONCURRENT_SESSIONS } from "../runtime/hardening.js";
import { scanWarmSlots } from "../session/warm-pool.js";
import type { CheckResult } from "./checks.js";

const ID = "warm-pool" as const;

// What the probe reports: the policy numbers and what the slot directory holds.
interface WarmPoolReading {
  readonly size: number;
  readonly maxAgeMs: number;
  readonly valid: number;
  readonly malformed: number;
  // Valid slots older than maxAgeMs at probe time.
  readonly expired: number;
}

export type WarmPoolProbe = () => WarmPoolReading;

export interface WarmPoolCheckOptions {
  readonly stateDir: string;
  readonly policyPath?: string;
  readonly now?: () => number;
  readonly probe?: WarmPoolProbe;
}

function defaultReading(options: WarmPoolCheckOptions): WarmPoolReading {
  const policy = options.policyPath !== undefined && existsSync(options.policyPath) ? loadPolicyFileDetailed(options.policyPath).policy : undefined;
  const size = policy?.warmPool?.size ?? 0;
  const maxAgeMs = policy?.warmPool?.maxAgeMs ?? 300_000;
  const nowMs = (options.now ?? Date.now)();
  const scan = scanWarmSlots(options.stateDir);
  return {
    size,
    maxAgeMs,
    valid: scan.valid.length,
    malformed: scan.malformedIds.length,
    expired: scan.valid.filter((slot) => nowMs - slot.readyAtMs > maxAgeMs).length,
  };
}

export function warmPoolCheck(options: WarmPoolCheckOptions): CheckResult {
  let reading: WarmPoolReading;
  try {
    reading = (options.probe ?? ((): WarmPoolReading => defaultReading(options)))();
  } catch {
    return {
      id: ID,
      status: "warn",
      detail: "the warm pool was not evaluated: the policy file or the slot directory cannot be read on this run (the policy-file item names a policy fault)",
      fix: "Correct the policy file or the state directory as the other items direct, then rerun doctor.",
    };
  }
  const held = reading.valid + reading.malformed;
  if (reading.size === 0) {
    return held === 0
      ? { id: ID, status: "pass", detail: "the warm pool is off (warmPool.size is 0), and no slot file remains", fix: null }
      : {
          id: ID,
          status: "warn",
          detail: `the warm pool is off (warmPool.size is 0) but ${String(held)} slot file(s) remain; each counts against the ${String(MAX_CONCURRENT_SESSIONS)}-sandbox cap until the daemon reaps it at its next start or a bound request evicts it`,
          fix: "Restart the daemon (realm down, then realm up) to reap the slots, or set warmPool.size in the policy file.",
        };
  }
  const bound = Math.min(reading.size, MAX_CONCURRENT_SESSIONS);
  if (reading.malformed > 0 || reading.expired > 0) {
    return {
      id: ID,
      status: "warn",
      detail: `the warm pool holds ${String(reading.valid)} readable slot(s) of ${String(bound)} wanted, ${String(reading.expired)} older than warmPool.maxAgeMs (${String(reading.maxAgeMs)} ms) and ${String(reading.malformed)} unreadable; the daemon rotates expired slots and reaps unreadable ones on its next replenishment or start`,
      fix: "If the counts do not clear within a minute of a running daemon, check the platform probe items above, then restart the daemon.",
    };
  }
  if (reading.valid === 0) {
    return {
      id: ID,
      status: "warn",
      detail: `the warm pool is on (warmPool.size ${String(reading.size)}) but holds no slot yet; the daemon fills it in the background once the container platform probes ready, inside the ${String(MAX_CONCURRENT_SESSIONS)}-sandbox cap`,
      fix: "Run the daemon (realm up) and check the container-platform items above if the pool stays empty.",
    };
  }
  return {
    id: ID,
    status: "pass",
    detail: `the warm pool holds ${String(reading.valid)} of ${String(bound)} wanted slot(s) inside the ${String(MAX_CONCURRENT_SESSIONS)}-sandbox cap; slots count against that cap and are evicted before a bound request is refused`,
    fix: null,
  };
}
