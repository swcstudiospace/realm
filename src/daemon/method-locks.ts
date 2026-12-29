// How each control method is scheduled, and the per-session reader/writer lock that goes with it. Requests of different
// sessions never wait for each other. Within one session, a method that changes or ends the sandbox is exclusive against
// the calls that use it.

import { makeRealmError } from "../core/errors.js";
import type { ControlMethod } from "./channel.js";

export type SessionAccess = "shared" | "exclusive";

export interface MethodRule {
  // An ordered method waits for the requests ahead of it on its own connection, and no later frame of that connection is
  // read until its reply is written. An unordered method runs beside them.
  readonly ordered: boolean;
  // The lock held on the selected session while the method runs; "none" for a method that neither uses nor changes the sandbox.
  readonly session: SessionAccess | "none";
}

const unordered: MethodRule = { ordered: false, session: "none" };
const ordered: MethodRule = { ordered: true, session: "none" };
const orderedShared: MethodRule = { ordered: true, session: "shared" };
const orderedExclusive: MethodRule = { ordered: true, session: "exclusive" };

export const METHOD_RULES: Readonly<Record<ControlMethod, MethodRule>> = Object.freeze({
  status: unordered,
  metrics: unordered,
  doctor: unordered,
  broker: unordered,
  lease: unordered,
  // It steers running execs, so it cannot wait behind them; its fork work takes the session locks itself.
  dataplane: unordered,
  "capability-attach": unordered,
  tool: { ordered: false, session: "shared" },
  // up is serialized by the session's admission lock (sessions.ts); on a live session it changes nothing.
  up: ordered,
  // down takes its exclusive lock itself, so the time it waits counts against its client bound (daemon.ts).
  down: orderedExclusive,
  "host-boot": ordered,
  "break-glass": ordered,
  "break-glass-approve": ordered,
  "directory-grants": ordered,
  "directory-grants-admin": ordered,
  crew: ordered,
  "session-budgets": ordered,
  "verify-clean": orderedShared,
  "rollback-plan": orderedShared,
  "confinement-proof": orderedShared,
  "desktop-attach": orderedShared,
  "egress-phase": orderedExclusive,
  "rollback-execute": orderedExclusive,
  "snapshot-boundary": orderedExclusive,
});

interface Waiter {
  readonly access: SessionAccess;
  readonly grant: () => void;
}

interface Held {
  readers: number;
  writer: boolean;
  readonly queue: Waiter[];
}

// First come, first served: a queued exclusive request holds back the shared requests that arrive after it, so it is not
// starved. A request that is not granted within its wait leaves the queue with TOOL_TIMEOUT and never runs.
export class SessionAccessLocks {
  readonly #sessions = new Map<string, Held>();

  isHeld(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  // Runs fn under the lock. A grant that needs no wait runs fn in the same tick.
  async run<T>(sessionId: string, access: SessionAccess, waitMs: number, fn: () => Promise<T>): Promise<T> {
    let held = this.#sessions.get(sessionId);
    if (held === undefined) {
      held = { readers: 0, writer: false, queue: [] };
      this.#sessions.set(sessionId, held);
    }
    if (held.queue.length === 0 && grantable(held, access)) {
      take(held, access);
    } else {
      await this.#wait(sessionId, held, access, waitMs);
    }
    try {
      return await fn();
    } finally {
      if (access === "shared") {
        held.readers -= 1;
      } else {
        held.writer = false;
      }
      this.#pump(sessionId, held);
    }
  }

  #wait(sessionId: string, held: Held, access: SessionAccess, waitMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        access,
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        held.queue.splice(held.queue.indexOf(waiter), 1);
        reject(makeRealmError("TOOL_TIMEOUT"));
        // An abandoned exclusive request may have been all that held back the shared ones behind it.
        this.#pump(sessionId, held);
      }, waitMs);
      // The listening socket keeps a serving daemon alive; a waiter left at a stop must not delay the exit.
      timer.unref();
      held.queue.push(waiter);
    });
  }

  #pump(sessionId: string, held: Held): void {
    for (let next = held.queue[0]; next !== undefined && grantable(held, next.access); next = held.queue[0]) {
      held.queue.shift();
      take(held, next.access);
      next.grant();
    }
    if (held.readers === 0 && !held.writer && held.queue.length === 0) {
      this.#sessions.delete(sessionId);
    }
  }
}

function grantable(held: Held, access: SessionAccess): boolean {
  return !held.writer && (access === "shared" || held.readers === 0);
}

function take(held: Held, access: SessionAccess): void {
  if (access === "shared") {
    held.readers += 1;
  } else {
    held.writer = true;
  }
}
