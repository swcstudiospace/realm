// The daemon's stop of every admitted session: a bounded number at a time, each session under the teardown bound.

import { RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { codeOf, type SessionEntry } from "./sessions.js";

// How many sessions are stopped at once, so that a slow one does not add its whole bound to the others'.
const TEARDOWN_CONCURRENCY = 4;

export interface StopSessionsResult {
  readonly failure: ErrorCode | undefined;
  // The first failed session's own cause code, when its stop reported one (Phase 56, STOP-05): the catalogue code the
  // primary failure rests on, carried additively so the daemon.stopped row can name the failed step's cause. Undefined
  // when the first failure carried no cause, which is the Phase 51 gap shape.
  readonly causeCode: ErrorCode | undefined;
  readonly failedTeardowns: number;
}

// Ends a session's data plane once its sandbox is gone or stopped: the runtime's timer stops, and substrate is told the
// session ended, which releases its claims and leases. Neither close throws.
export async function closeDataplane(handle: Pick<SessionEntry["handle"], "runtime" | "dataplane">): Promise<void> {
  await handle.runtime?.close();
  await handle.dataplane?.close();
}

// Stops the entries, at most TEARDOWN_CONCURRENCY at once: each one's health loop first, then its controller under boundMs.
// The wait is bounded; expiry is REALM_STOPPING, the code the controller reports for its own teardown bound (the catalogue
// has no teardown-timeout code), and a stage that ran out of its own bound reports that stage's code. A rejection adds one to
// failedTeardowns, and the first failed entry in iteration order names the code.
export async function stopSessions(
  entries: Iterable<Pick<SessionEntry, "health" | "handle">>,
  boundMs: number,
): Promise<StopSessionsResult> {
  const all = [...entries];
  for (const entry of all) {
    entry.health.dispose();
  }
  const failures: ({ readonly error: unknown } | undefined)[] = all.map(() => undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < all.length; index = next++) {
      try {
        await withTimeout<unknown>(all[index]?.handle.controller.stop() ?? Promise.resolve(), boundMs, "REALM_STOPPING");
      } catch (error: unknown) {
        // Callers that stop the daemon without awaiting the stop discard its result; daemon.stopped carries the first failure code and the count.
        failures[index] = { error };
      }
      const handle = all[index]?.handle;
      if (handle !== undefined) {
        await closeDataplane(handle);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TEARDOWN_CONCURRENCY, all.length) }, worker));
  const failed = failures.filter((failure) => failure !== undefined);
  const first = failed[0]?.error;
  return {
    failure: failed.length === 0 ? undefined : codeOf(first),
    causeCode: first instanceof RealmError ? first.causeCode : undefined,
    failedTeardowns: failed.length,
  };
}
