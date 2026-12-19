// The admission of a verify-clean call (Realm 20, E14; FF-K-3). A clean room runs an arbitrary argv in a sandbox built from a
// copy of the workspace, so the call is exec-equivalent: under capability tokens it needs a token whose host profile grants
// `exec.argv` (checked as the exec tool, with the session's verified lineage), and the call is audited like any refused tool
// call. Without that gate any same-user process, a host whose token denies exec included, could use the room as an exec
// primitive and read exit codes as a one-bit oracle over a checkpoint's contents. The call also counts against a per-caller
// concurrency limit, so one caller cannot occupy the daemon's sandbox cap with long-running rooms. The caller is the verified
// principal (host and key id) under tokens, and the bound session when tokens are off. It reads no environment and holds no
// state beyond the in-flight counts.

import type { CapabilityGate } from "../capability/gate.js";
import { makeRealmError } from "../core/errors.js";

// The most rooms one caller may have in flight at once. The daemon-wide cap on sandboxes stays the ledger's.
const CLEAN_ROOM_MAX_PER_CALLER = 2;

// Gates and counts verify-clean calls.
export interface CleanRoomGuard {
  // Runs `work` once the call is admitted: the token is verified for the exec capability and the caller is under its limit.
  // Refuses with POLICY_DENIED otherwise, before `work` starts; the in-flight count is released when `work` settles.
  readonly run: <T>(sessionId: string, params: unknown, work: () => Promise<T>) => Promise<T>;
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// Builds the guard over the daemon's capability gate (undefined when capability tokens are off).
export function createCleanRoomGuard(gate: CapabilityGate | undefined, maxPerCaller: number = CLEAN_ROOM_MAX_PER_CALLER): CleanRoomGuard {
  const inFlight = new Map<string, number>();
  return {
    run: async (sessionId, params, work) => {
      const frame = recordOf(params);
      let caller = `session:${sessionId}`;
      if (gate !== undefined) {
        const argv: unknown = frame["argv"];
        const verdict = gate.check({ tool: { exec: { argv: Array.isArray(argv) ? argv : [] } }, token: frame["token"], sessionId });
        if (!verdict.ok) {
          throw makeRealmError("POLICY_DENIED");
        }
        caller = `${verdict.principal.host}:${verdict.principal.kid}`;
      }
      const running = inFlight.get(caller) ?? 0;
      if (running >= maxPerCaller) {
        throw makeRealmError("POLICY_DENIED");
      }
      inFlight.set(caller, running + 1);
      try {
        return await work();
      } finally {
        const left = (inFlight.get(caller) ?? 1) - 1;
        if (left <= 0) {
          inFlight.delete(caller);
        } else {
          inFlight.set(caller, left);
        }
      }
    },
  };
}
