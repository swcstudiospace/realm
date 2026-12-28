// The session lease a host takes for its own session (Realm 20, E5, FF-L-5). Opt-in by policy: only when the daemon's leases policy
// says `hostAcquire` does a host acquire anything. The shared attach (src/host/attach.ts) wraps the client it adopts, so the stdio
// hosts and the Omp plugin get one behavior without a second code path:
//
//   - after the attach, the wrapper reads the policy cadence (the `lease` status op). Leases off, or `hostAcquire` absent: it does
//     nothing, and every call goes through unchanged, as before this module existed.
//   - with `hostAcquire`, it acquires the lease under a holder label unique to this host process, heartbeats it every
//     `heartbeatMs` the daemon names, and presents the fencing token on every call (the `fence` member of a tool frame and of
//     rollbackExecute), which is what the daemon's fence checks on a mutating call.
//   - A call refused LEASE_STALE_TOKEN (the lease expired, reached its `maxLifeMs`, or the session was recreated) drops the token,
//     acquires again and replays the call once: a refused call ran nothing, so the replay cannot double an effect. The daemon
//     answers a refusal as an error reply, so it reaches the wrapper as a rejected call.
//   - Clients handed one `shared` map and one session key (the Omp registrations of a process: a session and its subagents) share
//     one lease: one holder label, one token, one heartbeat. It is released when the last of them ends.
//   - Fail closed on a lease another driver holds (LEASE_HELD) or a fenced session (SESSION_FENCED): the host stays attached and
//     read-only. It presents no token, so the daemon refuses every mutating call (LEASE_HELD, retryable, or SESSION_FENCED);
//     reads, listings and status still work. It asks again at the lease ttl cadence and takes the lease as soon as it frees. It
//     never forces a lease and never retries the refusal itself.
//   - end releases the lease (bounded; an unreleased lease expires at its ttl) and closes the client.
//
// The module spawns nothing and reads no environment. Its timers are the host's (HostTimers), so a pending heartbeat never
// outlives the session, and every daemon request is bounded by the client's own control timeout.

import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { DaemonClient, DaemonStatus } from "../daemon/client.js";
import type { LeaseClientReply, LeaseClientRequest } from "../core/lease-contract.js";
import type { RollbackPlan, RollbackReceipt } from "../rollback/replay.js";
import type { ToolOutcome } from "../tools/dispatch.js";
import type { HostTimers } from "./types.js";

// The cadence of the policy read while it has not been answered yet, and the bound on a release at the end.
const PROBE_MS = 10_000;
const RELEASE_BOUND_MS = 2_000;

export interface HostLeaseOptions {
  // Makes the holder label of one attached client: a bounded label (isLeaseHolder), distinct per process and per attach, so a
  // re-attach never presents the label of a lease its predecessor failed to release. See leaseHolderOf.
  readonly holder: () => string;
  readonly timers: HostTimers;
  // Where the one line per change of lease state goes (stderr for a stdio host: never stdout).
  readonly diagnostics: { write(text: string): void };
  // The leases shared by session key between the clients of one process. Absent, every client holds its own.
  readonly shared?: SharedLeases;
}

// One session's lease as the clients of one process hold it. Every lease request goes through a member client that is still open.
export interface SessionLease {
  readonly token: () => number | undefined;
  // Adds a client and resolves once the policy has been read and, when it asks for it, an acquire has been tried.
  readonly join: (member: DaemonClient) => Promise<void>;
  // Removes a client; the last one to leave releases the lease. Never rejects.
  readonly leave: (member: DaemonClient) => Promise<void>;
  // The end of the lease once its last client has left, or undefined while it can still be joined. Never rejects.
  readonly ending: () => Promise<void> | undefined;
  // The daemon refused the presented token as stale: drop it and take a fresh one.
  readonly refresh: (presented: number) => Promise<void>;
}

export type SharedLeases = Map<string, SessionLease>;

type CallContext = { readonly correlationId?: string; readonly fence?: number };

// A client that holds a lease: end() releases it within a bound and never throws.
export interface LeasedClient extends DaemonClient {
  end(): Promise<void>;
}

// True for a client built by leasedClient.
export function isLeasedClient(client: DaemonClient): client is LeasedClient {
  return "end" in client && typeof client.end === "function";
}

// A holder label for one host process: its host id (or "stdio") and 36 bits of the injected randomness, so a host that restarts
// never presents the label of its dead predecessor (a live lease refuses a second acquire under the same label).
export function leaseHolderOf(host: string | null, random: () => number): string {
  const part = (): string => Math.floor(random() * 0x10000).toString(36).padStart(4, "0");
  return `${host ?? "stdio"}-${part()}${part()}${part()}`;
}

// One lease and its heartbeat. after is the end of the lease this one replaces: nothing is asked of the daemon before it, so this
// process never meets its own unreleased lease as another driver's. retired is called once this lease has ended.
function sessionLease(options: HostLeaseOptions, retired: () => void, after?: Promise<void>): SessionLease {
  const { timers, diagnostics } = options;
  const holder = options.holder();
  const members = new Set<DaemonClient>();
  let closed = false;
  let ending: Promise<void> | undefined;
  let token: number | undefined;
  let phase: "unknown" | "off" | "on" = "unknown";
  let retryTicks = 1;
  let idle = 0;
  let timer: unknown;
  let inflight: Promise<void> | undefined;
  let announced: string | undefined;

  // Reads the flag through a call: a check made before an await no longer holds after it, and flow analysis cannot see the change.
  const isClosed = (): boolean => closed;
  const say = (text: string): void => {
    if (text !== announced) {
      announced = text;
      diagnostics.write(`realm: ${text}\n`);
    }
  };
  const codeOf = (error: unknown): ErrorCode => (error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE");
  const stopTimer = (): void => {
    if (timer !== undefined) {
      timers.clear(timer);
      timer = undefined;
    }
  };
  const armTimer = (ms: number): void => {
    stopTimer();
    timer = timers.setInterval(() => {
      void run();
    }, ms);
  };
  const send = (request: LeaseClientRequest): Promise<LeaseClientReply> => {
    const [member] = members;
    if (member?.lease === undefined) {
      return Promise.reject(makeRealmError("POLICY_DENIED"));
    }
    return member.lease(request);
  };

  const acquire = async (): Promise<void> => {
    try {
      const reply = await send({ op: "acquire", holder });
      if (reply.op === "acquire") {
        token = reply.grant.token;
        say("session lease held by this host");
      }
    } catch (error: unknown) {
      const code = codeOf(error);
      idle = retryTicks;
      if (code === "LEASE_HELD" || code === "SESSION_FENCED") {
        say(`session lease not taken (${code}): mutating calls are refused until it frees`);
      } else {
        say(`session lease not taken (${code}); retrying`);
      }
    }
  };

  const advance = async (): Promise<void> => {
    if (isClosed()) {
      return;
    }
    if (phase === "unknown") {
      try {
        const reply = await send({ op: "status" });
        if (reply.op !== "status" || !reply.hostAcquire) {
          phase = "off";
          stopTimer();
          return;
        }
        phase = "on";
        retryTicks = Math.max(1, Math.ceil(reply.ttlMs / reply.heartbeatMs));
        armTimer(reply.heartbeatMs);
      } catch (error: unknown) {
        // Leases off in policy (POLICY_DENIED), a daemon that predates the method (SCHEMA_INVALID) or a client that cannot lease:
        // nothing to take, ever. Anything else is a daemon that did not answer: the policy is still unknown, and the probe cadence
        // asks again.
        const code = codeOf(error);
        if (code === "POLICY_DENIED" || code === "SCHEMA_INVALID") {
          phase = "off";
          stopTimer();
        }
        return;
      }
    }
    if (phase !== "on" || isClosed()) {
      return;
    }
    if (token !== undefined) {
      const held = token;
      try {
        const reply = await send({ op: "renew", holder, token: held });
        if (reply.op === "renew" && token === held) {
          token = reply.grant.token;
        }
        return;
      } catch (error: unknown) {
        const code = codeOf(error);
        if (code !== "LEASE_STALE_TOKEN" && code !== "SESSION_FENCED") {
          // The daemon did not answer: keep the token, ask again next tick.
          return;
        }
        if (token === held) {
          token = undefined;
        }
        if (code === "SESSION_FENCED") {
          say("session lease not taken (SESSION_FENCED): mutating calls are refused until it frees");
          idle = retryTicks;
          return;
        }
      }
    }
    if (idle > 0) {
      idle -= 1;
      return;
    }
    await acquire();
  };

  // One step at a time: a heartbeat tick and a call that found a stale token share the one in flight.
  const run = (): Promise<void> => {
    inflight ??= advance()
      .catch((error: unknown) => {
        say(`session lease step failed (${codeOf(error)})`);
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };

  // The release, bounded on the host's own timers. A release that fails leaves the lease to expire at its ttl.
  const release = async (): Promise<void> => {
    const held = token;
    token = undefined;
    if (held === undefined) {
      return;
    }
    const bound: unknown[] = [];
    try {
      await Promise.race([
        send({ op: "release", holder, token: held }),
        new Promise<never>((_resolve, reject) => {
          bound.push(
            timers.setTimeout(() => {
              reject(makeRealmError("TOOL_TIMEOUT"));
            }, RELEASE_BOUND_MS),
          );
        }),
      ]);
    } catch (error: unknown) {
      say(`session lease not released (${codeOf(error)}); it expires at its ttl`);
    } finally {
      for (const handle of bound) {
        timers.clear(handle);
      }
    }
  };

  // A step in flight may still be acquiring; its lease is handed back rather than held to its ttl.
  const finish = async (): Promise<void> => {
    await after;
    await inflight;
    stopTimer();
    await release();
    retired();
  };

  return {
    token: () => token,
    join: async (member) => {
      members.add(member);
      await after;
      if (token === undefined && phase !== "off") {
        await run();
      }
      // Until the policy is known the probe cadence asks again; a host whose policy says nothing never arms a timer.
      if (phase === "unknown" && timer === undefined && !isClosed()) {
        armTimer(PROBE_MS);
      }
    },
    leave: (member) => {
      if (members.size > 1) {
        members.delete(member);
        return Promise.resolve();
      }
      // The last member stays in the set: the release goes through it.
      closed = true;
      ending = finish();
      return ending;
    },
    ending: () => ending,
    refresh: async (presented) => {
      if (token === presented) {
        token = undefined;
        idle = 0;
      }
      await run();
    },
  };
}

// The lease of the session key when the options share leases, otherwise one of the client's own. A shared lease that is being
// released is not joined: the one that replaces it starts once that release is over.
function leaseFor(options: HostLeaseOptions, sessionKey: string | undefined): SessionLease {
  const { shared } = options;
  if (shared === undefined || sessionKey === undefined) {
    return sessionLease(options, () => undefined);
  }
  const current = shared.get(sessionKey);
  const ending = current?.ending();
  if (current !== undefined && ending === undefined) {
    return current;
  }
  const lease = sessionLease(
    options,
    () => {
      if (shared.get(sessionKey) === lease) {
        shared.delete(sessionKey);
      }
    },
    ending,
  );
  shared.set(sessionKey, lease);
  return lease;
}

// Wraps a client that has just been adopted. Resolves once the policy has been read and, when it asks for it, the first acquire
// has been tried, so the first tool call already carries the token the host got.
export async function leasedClient(inner: DaemonClient, options: HostLeaseOptions, sessionKey?: string): Promise<LeasedClient> {
  const lease = leaseFor(options, sessionKey);
  let closed = false;
  let left: Promise<void> | undefined;
  // This client's share ends once. From then on it presents no token, whoever else still holds the lease.
  const end = (): Promise<void> => (left ??= lease.leave(inner));
  const presentedNow = (): number | undefined => (left === undefined ? lease.token() : undefined);

  const open = (): void => {
    if (closed) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  };
  const withFence = (context: CallContext | undefined, fence: number | undefined): CallContext | undefined => (fence === undefined ? context : { ...context, fence });

  const wrapped: LeasedClient = {
    status: (): Promise<DaemonStatus> => {
      open();
      return inner.status();
    },
    up: (upOptions): Promise<DaemonStatus> => {
      open();
      return inner.up(upOptions);
    },
    call: async (tool: unknown, context?: CallContext): Promise<ToolOutcome> => {
      open();
      if (context?.fence !== undefined) {
        // The caller presents a token of its own: it is the caller's to judge.
        return inner.call(tool, context);
      }
      const presented = presentedNow();
      try {
        return await inner.call(tool, withFence(context, presented));
      } catch (error: unknown) {
        if (presented === undefined || !(error instanceof RealmError) || error.code !== "LEASE_STALE_TOKEN") {
          throw error;
        }
        // The token went stale under the call (expired, at its maximum life, or the session was recreated). The refusal ran nothing.
        await lease.refresh(presented);
        const fresh = presentedNow();
        if (fresh === undefined || fresh === presented) {
          throw error;
        }
        return inner.call(tool, withFence(context, fresh));
      }
    },
    rollbackPlan: (toSeq: number): Promise<RollbackPlan> => {
      open();
      return inner.rollbackPlan(toSeq);
    },
    rollbackExecute: (toSeq: number, planDigest: string, context?: { readonly fence?: number }): Promise<RollbackReceipt> => {
      open();
      const fence = context?.fence ?? presentedNow();
      return inner.rollbackExecute(toSeq, planDigest, fence === undefined ? undefined : { fence });
    },
    metrics: () => {
      open();
      return inner.metrics();
    },
    end,
    close: (): void => {
      if (closed) {
        return;
      }
      closed = true;
      void end().finally(() => {
        inner.close();
      });
    },
  };

  await lease.join(inner);
  return wrapped;
}
