import assert from "node:assert/strict";
import { test } from "node:test";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import { isLeaseHolder, type LeaseClientReply, type LeaseClientRequest } from "../../src/core/lease-contract.js";
import type { DaemonClient, DaemonStatus } from "../../src/daemon/client.js";
import { isLeasedClient, leaseHolderOf, leasedClient, type HostLeaseOptions } from "../../src/host/host-lease.js";
import type { HostTimers } from "../../src/host/types.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";

// A daemon's lease store as one host sees it: the policy it advertises, the lease another driver may hold, and the token the
// session's lease currently honours.
interface World {
  policy: "off" | "silent" | "hostAcquire";
  // Another driver's live lease: an acquire is LEASE_HELD while set.
  otherHolds: boolean;
  counter: number;
  // The holder and token of the lease in force, or null.
  lease: { holder: string; token: number } | null;
  requests: LeaseClientRequest[];
  calls: { tool: unknown; context: { correlationId?: string; fence?: number } | undefined }[];
  closed: number;
}

const world = (policy: World["policy"]): World => ({ policy, otherHolds: false, counter: 0, lease: null, requests: [], calls: [], closed: 0 });

const grantFor = (holder: string, token: number) => ({
  sessionId: "s",
  holder,
  token,
  ttlMs: 30_000,
  heartbeatMs: 10_000,
  acquiredAt: "2026-01-01T00:00:00.000Z",
  lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:00:30.000Z",
});

const doneOutcome = (): ToolOutcome => ({
  outcome: "done",
  tool: "retry",
  value: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "stub", lastTransitionAt: "2026-01-01T00:00:00.000Z" },
});

// The fake daemon end of the lease protocol, with the daemon's fence rule for a tool call: a call that presents a token other than
// the lease's current one is refused LEASE_STALE_TOKEN; with another driver's lease live and no token it is LEASE_HELD. A refusal
// rejects the call, as the real client does with the daemon's error reply.
function clientOver(w: World): DaemonClient {
  return {
    status: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    up: (): Promise<DaemonStatus> => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    call: (tool, context) => {
      w.calls.push({ tool, context });
      const fence = context?.fence;
      if (fence !== undefined && (w.lease === null || w.lease.token !== fence)) {
        return Promise.reject(makeRealmError("LEASE_STALE_TOKEN"));
      }
      if (fence === undefined && w.otherHolds) {
        return Promise.reject(makeRealmError("LEASE_HELD"));
      }
      return Promise.resolve(doneOutcome());
    },
    rollbackPlan: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    rollbackExecute: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    metrics: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    lease: (request): Promise<LeaseClientReply> => {
      w.requests.push(request);
      switch (request.op) {
        case "status":
          return w.policy === "off"
            ? Promise.reject(makeRealmError("POLICY_DENIED"))
            : Promise.resolve<LeaseClientReply>({ op: "status", hostAcquire: w.policy === "hostAcquire", ttlMs: 30_000, heartbeatMs: 10_000 });
        case "acquire":
          if (w.otherHolds) {
            return Promise.reject(makeRealmError("LEASE_HELD"));
          }
          w.counter += 1;
          w.lease = { holder: request.holder, token: w.counter };
          return Promise.resolve<LeaseClientReply>({ op: "acquire", grant: grantFor(request.holder, w.counter) });
        case "renew":
          if (w.lease === null || w.lease.token !== request.token) {
            return Promise.reject(makeRealmError("LEASE_STALE_TOKEN"));
          }
          return Promise.resolve<LeaseClientReply>({ op: "renew", grant: grantFor(request.holder, request.token) });
        case "release":
          w.lease = null;
          return Promise.resolve<LeaseClientReply>({ op: "release", released: true });
      }
    },
    close: () => {
      w.closed += 1;
    },
  };
}

function settle(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

// Timers the test fires by hand.
function manualTimers(): { timers: HostTimers; intervals: Map<unknown, () => void>; fire: () => Promise<void> } {
  const intervals = new Map<unknown, () => void>();
  let next = 0;
  const timers: HostTimers = {
    setTimeout: () => {
      next += 1;
      return next;
    },
    setInterval: (callback) => {
      next += 1;
      intervals.set(next, callback);
      return next;
    },
    clear: (handle) => {
      intervals.delete(handle);
    },
  };
  // Fires every armed interval once, then lets the promises it started settle.
  const fire = async (): Promise<void> => {
    for (const callback of [...intervals.values()]) {
      callback();
    }
    await settle();
  };
  return { timers, intervals, fire };
}

const lines: string[] = [];
const options = (timers: HostTimers): HostLeaseOptions => ({
  holder: () => "omp-test",
  timers,
  diagnostics: {
    write: (text: string): void => {
      lines.push(text);
    },
  },
});


void test("FF-L-5: a policy that does not ask for it leaves a host with no lease, no timer and no fence", async () => {
  for (const policy of ["silent", "off"] as const) {
    const w = world(policy);
    const rig = manualTimers();
    const client = await leasedClient(clientOver(w), options(rig.timers));
    await client.call({ write: {} });
    await rig.fire();
    assert.equal(w.requests.filter((r) => r.op !== "status").length, 0, policy);
    assert.equal(rig.intervals.size, 0, `${policy}: no heartbeat armed`);
    assert.equal(w.calls.at(0)?.context?.fence, undefined, policy);
  }
});

void test("FF-L-5: with hostAcquire the host takes the lease, presents its token, heartbeats it and releases it at the end", async () => {
  const w = world("hostAcquire");
  const rig = manualTimers();
  const client = await leasedClient(clientOver(w), options(rig.timers));
  assert.equal(w.lease?.holder, "omp-test");
  assert.equal(rig.intervals.size, 1);
  await client.call({ write: {} }, { correlationId: "c-1" });
  assert.deepEqual(w.calls.at(0)?.context, { correlationId: "c-1", fence: 1 }, "the token rides every call, beside the caller's own context");
  await rig.fire();
  assert.deepEqual(w.requests.at(-1), { op: "renew", holder: "omp-test", token: 1 });
  assert.ok(isLeasedClient(client));
  await client.end();
  assert.equal(w.lease, null, "released");
  assert.equal(rig.intervals.size, 0);
  client.close();
  await settle();
  assert.equal(w.closed, 1, "close closes the underlying client once");
  await assert.rejects(client.call({ write: {} }), (error: unknown) => error instanceof RealmError && error.code === "REALM_NOT_ACTIVE");
});

void test("FF-L-5: a call refused LEASE_STALE_TOKEN drops the token, acquires again and replays once under the new token", async () => {
  const w = world("hostAcquire");
  const rig = manualTimers();
  const client = await leasedClient(clientOver(w), options(rig.timers));
  // The session was recreated: its lease is gone and the counter moved on.
  w.lease = null;
  const outcome = await client.call({ write: {} });
  assert.equal(outcome.outcome, "done");
  assert.deepEqual(
    w.calls.map((c) => c.context?.fence),
    [1, 2],
    "the stale token was refused, then the replay carried the fresh one",
  );
});

void test("FF-L-5: clients that share a session key hold one lease, and it is released when the last of them ends", async () => {
  const w = world("hostAcquire");
  const rig = manualTimers();
  let labels = 0;
  const shared: HostLeaseOptions = {
    ...options(rig.timers),
    holder: () => {
      labels += 1;
      return `omp-${String(labels)}`;
    },
    shared: new Map(),
  };
  const parent = await leasedClient(clientOver(w), shared, "session-a");
  const child = await leasedClient(clientOver(w), shared, "session-a");
  assert.equal(w.requests.filter((r) => r.op === "acquire").length, 1, "the second client takes no lease of its own");
  assert.equal(rig.intervals.size, 1, "one heartbeat for the shared lease");
  // The lease went stale: the child's replay takes a fresh token, and the parent presents it too.
  w.lease = null;
  await child.call({ write: {} });
  await parent.call({ write: {} });
  assert.deepEqual(w.calls.map((c) => c.context?.fence), [1, 2, 2]);
  child.close();
  await settle();
  assert.deepEqual(w.lease, { holder: "omp-1", token: 2 }, "a member that ends leaves the lease held");
  await rig.fire();
  assert.deepEqual(w.requests.at(-1), { op: "renew", holder: "omp-1", token: 2 });
  parent.close();
  await settle();
  assert.equal(w.lease, null, "the last member releases it");
  assert.equal(rig.intervals.size, 0);
  assert.equal(w.closed, 2);
  const next = await leasedClient(clientOver(w), shared, "session-a");
  assert.deepEqual(w.lease, { holder: "omp-2", token: 3 }, "a later client starts a lease under a new label");
  next.close();
});

void test("FF-L-5: a client that starts while the shared lease is being released waits for the release and then takes the lease", async () => {
  const w = world("hostAcquire");
  const rig = manualTimers();
  let labels = 0;
  const shared: HostLeaseOptions = {
    ...options(rig.timers),
    holder: () => {
      labels += 1;
      return `omp-${String(labels)}`;
    },
    shared: new Map(),
  };
  // A daemon that holds the release back until the test lets it through, and refuses an acquire while a lease is in force.
  const freed: (() => void)[] = [];
  const daemon = (): DaemonClient => {
    const inner = clientOver(w);
    const lease = (request: LeaseClientRequest): Promise<LeaseClientReply> => inner.lease?.(request) ?? Promise.reject(makeRealmError("POLICY_DENIED"));
    return {
      ...inner,
      lease: async (request) => {
        if (request.op === "release") {
          await new Promise<void>((resolve) => {
            freed.push(resolve);
          });
        }
        if (request.op === "acquire" && w.lease !== null) {
          throw makeRealmError("LEASE_HELD");
        }
        return lease(request);
      },
    };
  };
  const first = await leasedClient(daemon(), shared, "session-a");
  first.close();
  const starting = [leasedClient(daemon(), shared, "session-a"), leasedClient(daemon(), shared, "session-a")] as const;
  await settle();
  assert.equal(freed.length, 1, "the release is in flight");
  assert.equal(w.requests.filter((r) => r.op === "acquire").length, 1, "nothing is asked for while it is");
  freed.at(0)?.();
  const [next, sibling] = await Promise.all(starting);
  assert.deepEqual(w.lease, { holder: "omp-2", token: 2 });
  await next.call({ write: {} });
  await sibling.call({ write: {} });
  assert.deepEqual(w.calls.map((c) => c.context?.fence), [2, 2], "both share the lease that replaced it");
  next.close();
  sibling.close();
  await settle();
  freed.at(1)?.();
  await settle();
  assert.deepEqual(w.requests.at(-1), { op: "release", holder: "omp-2", token: 2 });
  assert.equal(shared.shared?.size, 0, "an ended lease is forgotten");
});

void test("FF-L-5: a lease another driver holds leaves the host attached read-only, saying so once, until it frees", async () => {
  const w = world("hostAcquire");
  w.otherHolds = true;
  lines.length = 0;
  const rig = manualTimers();
  const leased = (): boolean => w.lease !== null;
  const client = await leasedClient(clientOver(w), options(rig.timers));
  assert.equal(leased(), false);
  await assert.rejects(
    client.call({ write: {} }),
    (error: unknown) => error instanceof RealmError && error.code === "LEASE_HELD",
    "no token is presented, so the daemon refuses the mutation",
  );
  assert.equal(w.calls.at(0)?.context?.fence, undefined);
  const acquiresBefore = w.requests.filter((r) => r.op === "acquire").length;
  await rig.fire();
  await rig.fire();
  assert.equal(w.requests.filter((r) => r.op === "acquire").length, acquiresBefore, "it asks again about once per ttl, not at every heartbeat");
  assert.equal(lines.filter((l) => l.includes("LEASE_HELD")).length, 1, "one line per change of lease state");
  w.otherHolds = false;
  for (let i = 0; i < 4 && !leased(); i += 1) {
    await rig.fire();
  }
  assert.equal(w.lease?.holder, "omp-test", "it takes the lease as soon as it frees");
  assert.equal((await client.call({ write: {} })).outcome, "done");
});

void test("FF-L-5: a lease the client cannot reach is not read as required, and a daemon that did not answer is asked again", async () => {
  const w = world("hostAcquire");
  const inner = clientOver(w);
  let answers = false;
  const flaky: DaemonClient = {
    ...inner,
    lease: (request) => (!answers && request.op === "status" ? Promise.reject(makeRealmError("REALM_NOT_ACTIVE")) : inner.lease?.(request) ?? Promise.reject(makeRealmError("POLICY_DENIED"))),
  };
  const rig = manualTimers();
  const client = await leasedClient(flaky, options(rig.timers));
  assert.equal(w.lease === null, true);
  assert.equal(rig.intervals.size, 1, "the probe cadence is armed while the policy is unknown");
  answers = true;
  await rig.fire();
  assert.equal(w.lease?.holder, "omp-test");
  await client.call({ write: {} });
  assert.equal(w.calls.at(0)?.context?.fence, 1);
});

void test("FF-L-5: holder labels are valid and differ between attaches", () => {
  let n = 0;
  const random = (): number => {
    n += 1;
    return (n * 0.137) % 1;
  };
  const first = leaseHolderOf("claude", random);
  const second = leaseHolderOf("claude", random);
  assert.ok(isLeaseHolder(first) && isLeaseHolder(second));
  assert.notEqual(first, second);
  assert.ok(isLeaseHolder(leaseHolderOf(null, random)));
});
