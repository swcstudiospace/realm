import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import type { LeasePolicy } from "../../src/contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import { verifyReapReceipt, type LeaseView, type ReapReceipt } from "../../src/core/lease-contract.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import type { State } from "../../src/core/states.js";
import { createLeaseService, type LeaseServiceOptions } from "../../src/daemon/lease-service.js";
import { createLogger } from "../../src/observe/logger.js";
import { createMetrics } from "../../src/observe/metrics.js";
import { LeaseStore, type MonotonicSource } from "../../src/session/lease.js";

const SESSION = "p0123456789ab";
const OTHER_SESSION = "pba9876543210";
const POLICY: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };
const WRITE = { write: { path: "doc.txt", content: "changed" } };

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A controller whose runner answers as the test scripts it. It carries only the two reads the detector uses.
class FakeController {
  state: State = "active";
  probes = 0;
  mode: "healthy" | "unhealthy" | "throws" | "hangs" = "healthy";

  snapshot(): StateSnapshot {
    return { state: this.state, reason: "test", lastTransitionAt: "2026-12-01T00:00:00.000Z", contractVersion: LIFECYCLE_CONTRACT_VERSION };
  }

  probe(): Promise<StateSnapshot> {
    this.probes += 1;
    switch (this.mode) {
      case "healthy":
        return Promise.resolve(this.snapshot());
      case "unhealthy":
        this.state = "error";
        return Promise.resolve(this.snapshot());
      case "throws":
        return Promise.reject(makeRealmError("AGENTOS_CRASH_LOOP"));
      case "hangs":
        return new Promise<StateSnapshot>(() => undefined);
    }
  }
}

interface LoggedLine {
  readonly event: string;
  readonly code?: string;
  readonly [key: string]: unknown;
}

type LeaseService = ReturnType<typeof createLeaseService>;
type WedgeOutcome = Awaited<ReturnType<LeaseService["tick"]>>[number];

interface Rig {
  readonly stateDir: string;
  now: number;
  readonly service: LeaseService;
  readonly controller: FakeController;
  readonly store: LeaseStore;
  readonly metrics: ReturnType<typeof createMetrics>;
  readonly reaped: string[];
  readonly lines: LoggedLine[];
  // The lease status the reap seam found when it ran: the fence must precede the destroy.
  readonly statusAtReap: (string | undefined)[];
  auditLines(sessionId: string): Record<string, unknown>[];
}

interface RigOptions {
  readonly policy?: LeasePolicy;
  readonly reap?: (sessionId: string) => Promise<void>;
  readonly audit?: LeaseServiceOptions["audit"];
  readonly maxReapAttempts?: number;
  readonly probeTimeoutMs?: number;
  readonly stopping?: () => boolean;
  readonly retainsLease?: (sessionId: string) => boolean;
  readonly monotonic?: MonotonicSource;
  readonly onWedge?: (sessionId: string) => void;
  readonly events?: LeaseServiceOptions["events"];
}

function rig(options: RigOptions = {}): Rig {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-svc-")));
  scratch.push(stateDir);
  const controller = new FakeController();
  const live = new Map<string, FakeController>([[SESSION, controller]]);
  const lines: LoggedLine[] = [];
  const state = { now: Date.parse("2026-12-01T00:00:00.000Z") };
  const clock = (): Date => new Date(state.now);
  const logger = createLogger({
    sink: {
      write: (line) => {
        lines.push(JSON.parse(line) as LoggedLine);
        return true;
      },
    },
    level: "debug",
    now: clock,
  });
  const metrics = createMetrics({ now: clock, monotonicMs: () => 0 });
  const store = new LeaseStore(stateDir, clock, options.monotonic);
  const reaped: string[] = [];
  const statusAtReap: (string | undefined)[] = [];
  const service: LeaseService = createLeaseService({
    stateDir,
    policy: options.policy ?? POLICY,
    clock,
    logger,
    metrics,
    sessions: () => [...live].map(([sessionId, held]) => ({ sessionId, handle: { controller: held } })),
    reap:
      options.reap ??
      ((sessionId) => {
        statusAtReap.push(store.read(sessionId)?.lease?.status);
        reaped.push(sessionId);
        live.delete(sessionId);
        service.sessionEnded(sessionId);
        return Promise.resolve();
      }),
    isStopping: options.stopping ?? (() => false),
    ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
    ...(options.retainsLease === undefined ? {} : { retainsLease: options.retainsLease }),
    ...(options.onWedge === undefined ? {} : { onWedge: options.onWedge }),
    ...(options.events === undefined ? {} : { events: options.events }),
    // An acquire arms the detector's timer; an hour keeps it from firing between the explicit tick() calls of a case.
    tickMs: 3_600_000,
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.maxReapAttempts === undefined ? {} : { maxReapAttempts: options.maxReapAttempts }),
    ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
  });
  return {
    stateDir,
    get now() {
      return state.now;
    },
    set now(value: number) {
      state.now = value;
    },
    service,
    controller,
    store,
    metrics,
    reaped,
    lines,
    statusAtReap,
    auditLines: (sessionId) =>
      readFileSync(join(stateDir, "audit", `${sessionId}.jsonl`), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function acquire(r: Rig, holder: string, sessionId = SESSION): { readonly token: number } {
  const result = r.service.control({ sessionId, live: true, params: { op: "acquire", holder } });
  assert.equal(result.op, "acquire");
  return { token: result.grant.token };
}

function codeOf(work: () => unknown): ErrorCode | undefined {
  try {
    work();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a typed catalogue error");
    return error.code;
  }
  return undefined;
}

function actionsOf(outcomes: readonly WedgeOutcome[]): string[] {
  return outcomes.map((outcome) => `${outcome.sessionId}:${outcome.action}`);
}

function receiptOf(outcomes: readonly WedgeOutcome[]): ReapReceipt {
  const receipt = outcomes[0]?.receipt;
  assert.ok(receipt !== undefined, "the reap issued a receipt");
  return receipt;
}

function eventsOf(r: Rig): string[] {
  return r.lines.map((line) => line.event);
}

void test("E5: a session whose heartbeat is overdue and whose runner is unresponsive is fenced, then reaped through the reap seam", async () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  const outcomes = await r.service.tick();
  assert.deepEqual(actionsOf(outcomes), [`${SESSION}:reaped`]);
  assert.deepEqual(r.reaped, [SESSION]);
  assert.deepEqual(r.statusAtReap, ["fenced"], "the old driver was fenced before its session was destroyed");
  assert.equal(r.controller.probes, 1, "the runner was probed once");
  const receipt = receiptOf(outcomes);
  assert.equal(receipt.holder, "driver-a");
  assert.equal(receipt.previousToken, driver.token);
  assert.equal(receipt.fencedToken, driver.token + 1, "the fence advanced the counter");
  assert.equal(receipt.overdueMs, 61_000);
  assert.equal(receipt.stateBefore, "error", "the probe moved the session to error before the reap judged it");
  assert.equal(receipt.lifecycleContractVersion, LIFECYCLE_CONTRACT_VERSION);
  assert.deepEqual(r.metrics.snapshot().leases, { acquired: 1, renewed: 0, released: 0, rejected: 0, fenced: 1, reaped: 1, reapFailures: 0 });
  assert.deepEqual(eventsOf(r).filter((event) => event.startsWith("lease.") && event !== "lease.acquired"), ["lease.fenced", "lease.reaped"]);
});

void test("E5: each wedge fence is reported once to the health monitor, and a responsive runner is not a wedge", async () => {
  const wedges: string[] = [];
  let failReap = true;
  const r = rig({ onWedge: (sessionId) => { wedges.push(sessionId); }, reap: () => (failReap ? Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")) : Promise.resolve()) });
  acquire(r, "driver-a");
  r.now += 61_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:responsive`], "a late heartbeat over a healthy runner is no wedge");
  assert.equal(wedges.length, 0);
  r.controller.mode = "unhealthy";
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  assert.deepEqual(wedges, [SESSION], "the fence is the wedge");
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  failReap = false;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reaped`]);
  assert.deepEqual(wedges, [SESSION], "the retries of one wedge are not new wedges");
});

void test("FF-R-8: a fence and a wedge reap are emitted as events under the session, with the reap receipt digest and no fencing token", async () => {
  const emitted: { readonly name: string; readonly sessionId: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];
  const r = rig({
    events: {
      emit: (input) => {
        emitted.push(input);
      },
    },
  });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  const receipt = receiptOf(await r.service.tick());
  assert.deepEqual(
    emitted.map((event) => `${event.sessionId}:${event.name}`),
    [`${SESSION}:realm.lease.fenced`, `${SESSION}:realm.lease.reaped`],
  );
  const [fenced, reaped] = emitted;
  assert.ok(fenced !== undefined && reaped !== undefined);
  assert.equal(fenced.payload["holder"], "driver-a");
  assert.equal(reaped.payload["digest"], receipt.digest);
  assert.equal(reaped.payload["stateBefore"], "error");
  assert.equal(JSON.stringify(emitted).includes("Token"), false, "no fencing token enters an event");
});

void test("E5: the stale driver's write is rejected with LEASE_STALE_TOKEN while the reap is pending, and a tokenless write is refused as fenced", async () => {
  let failReap = true;
  const r = rig({
    reap: () => (failReap ? Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")) : Promise.resolve()),
  });
  const driver = acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token, correlationId: "call-1" }); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), "SESSION_FENCED");
  const rejects = r.auditLines(SESSION).filter((line) => line["tool"] === "lease.reject");
  assert.deepEqual(rejects.map((line) => line["outcome"]), ["LEASE_STALE_TOKEN", "SESSION_FENCED"]);
  assert.equal(rejects[0]?.["path"], "tool:write");
  assert.equal(rejects[0]["correlationId"], "call-1");
  assert.equal(r.metrics.snapshot().leases?.rejected, 2);
  failReap = false;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reaped`], "the next tick retries the reap and completes it");
});

void test("E5: the reap receipt lands in the audit chain by its digest and the status reply returns it; a tampered receipt is refused", async () => {
  const r = rig();
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  const receipt = receiptOf(await r.service.tick());
  const line = r.auditLines(SESSION).find((entry) => entry["tool"] === "session.reap");
  assert.ok(line !== undefined, "the reap wrote an audit line");
  assert.equal(line["outcome"], "ok");
  assert.equal(line["sha256"], receipt.digest, "the chain line carries the receipt digest");
  const view = r.service.statusFragment(SESSION).lease;
  assert.equal(view?.state, "free", "the reaped session's lease is cleared");
  const reported = view.lastReap;
  assert.deepEqual(reported, receipt, "status returns the receipt");
  assert.equal(verifyReapReceipt(reported, { sessionId: SESSION, auditDigest: line["sha256"] }).accepted, true);
  const tampered = { ...receipt, holder: "someone-else" };
  assert.equal(verifyReapReceipt(tampered, { sessionId: SESSION, auditDigest: line["sha256"] }).accepted, false);
});

void test("E5: a heartbeat within the wedge bound keeps the session out of the detector; an overdue lease on a responsive runner is left alone", async () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  r.now += 25_000;
  r.service.control({ sessionId: SESSION, live: true, params: { op: "renew", holder: "driver-a", token: driver.token } });
  r.now += 50_000;
  assert.deepEqual(await r.service.tick(), [], "50 s since the last heartbeat is inside the 60 s bound");
  assert.equal(r.controller.probes, 0, "a healthy driver costs no probe");
  r.now += 20_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:responsive`]);
  assert.equal(r.controller.probes, 1);
  assert.deepEqual(r.reaped, [], "an answering runner is never reaped for a missed heartbeat");
  assert.equal(r.store.read(SESSION)?.lease?.status, "held", "and its lease is not fenced");
  assert.equal(acquire(r, "driver-b").token, driver.token + 1, "the lapsed lease is free for a new driver");
});

void test("E5: an error session, a throwing probe and a hanging probe all count as an unresponsive runner", async () => {
  const errored = rig();
  acquire(errored, "driver-a");
  errored.controller.state = "error";
  errored.now += 61_000;
  assert.deepEqual(actionsOf(await errored.service.tick()), [`${SESSION}:reaped`]);
  assert.equal(errored.controller.probes, 0, "an error session needs no probe");

  const throwing = rig();
  acquire(throwing, "driver-a");
  throwing.controller.mode = "throws";
  throwing.now += 61_000;
  assert.deepEqual(actionsOf(await throwing.service.tick()), [`${SESSION}:reaped`]);
  assert.ok(throwing.lines.some((line) => line.event === "lease.probe_failed" && line.code === "AGENTOS_CRASH_LOOP"));

  const hanging = rig({ probeTimeoutMs: 20 });
  acquire(hanging, "driver-a");
  hanging.controller.mode = "hangs";
  hanging.now += 61_000;
  assert.deepEqual(actionsOf(await hanging.service.tick()), [`${SESSION}:reaped`], "the probe is bounded, so a wedged runner stalls no tick");
  assert.ok(hanging.lines.some((line) => line.event === "lease.probe_failed" && line.code === "TOOL_TIMEOUT"));
});

void test("E5: a session that is still connecting or stopping is not the detector's to judge", async () => {
  for (const state of ["connecting", "stopping", "unbound"] as const) {
    const r = rig();
    acquire(r, "driver-a");
    r.controller.state = state;
    r.now += 61_000;
    assert.deepEqual(await r.service.tick(), state === "connecting" ? [{ sessionId: SESSION, action: "responsive" }] : [], state);
    assert.deepEqual(r.reaped, [], state);
  }
});

void test("E5: reap retries are bounded per session: three failed attempts, then the session stays fenced for an operator", async () => {
  const r = rig({ reap: () => Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")), maxReapAttempts: 3 });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  const seen: string[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    seen.push(...actionsOf(await r.service.tick()));
  }
  assert.deepEqual(seen, Array<string>(3).fill(`${SESSION}:reap-failed`).concat(Array<string>(2).fill(`${SESSION}:abandoned`)));
  assert.equal(r.metrics.snapshot().leases?.reapFailures, 3);
  assert.equal(r.metrics.snapshot().leases?.fenced, 1, "the fence is counted once");
  assert.equal(eventsOf(r).filter((event) => event === "lease.reap_abandoned").length, 1, "abandonment is logged once");
  assert.equal(r.store.read(SESSION)?.lease?.status, "fenced", "the session stays fenced");
});

void test("E5: a failed audit write does not undo the reap, and is logged with the receipt digest", async () => {
  // Only the result line fails: the intent line is the fail-closed journal (FF-L-9) and a reap whose intent cannot be
  // recorded destroys nothing, which the test below pins.
  const r = rig({
    audit: (dir, entry) => {
      if (entry.tool === "session.reap") {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      appendAudit(dir, entry);
    },
  });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  const receipt = receiptOf(await r.service.tick());
  assert.deepEqual(r.reaped, [SESSION]);
  const failure = r.lines.find((line) => line.event === "lease.reap_audit_failed");
  assert.equal(failure?.["digest"], receipt.digest);
});

void test("E5: only mutating calls are fenced; reads, listings and status pass without a token while a driver holds the lease", () => {
  const r = rig();
  acquire(r, "driver-a");
  for (const tool of [{ read: { path: "a", maxBytes: 1 } }, { list: { path: ".", depth: 1 } }, { status: {} }, { git: { op: "status" } }, { skills_list: {} }, { bogus: {} }, "not a tool", null]) {
    assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool, fence: undefined }); }), undefined, JSON.stringify(tool));
  }
  for (const tool of [WRITE, { edit: { path: "a", find: "x", replace: "y" } }, { exec: { argv: ["true"] } }, { run_code: { language: "python", code: "1" } }, { git: { op: "commit" } }, { git: { op: "push" } }, { checkpoint_restore: { id: "c1" } }, { rollback: {} }]) {
    assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool, fence: undefined }); }), "LEASE_HELD", JSON.stringify(tool));
  }
});

void test("E5: the holder's current token passes the fence, and a session that was never leased passes tokenless", () => {
  const r = rig();
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), undefined, "no lease, no fence");
  const driver = acquire(r, "driver-a");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token }); }), undefined);
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token + 1 }); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: OTHER_SESSION, tool: WRITE, fence: undefined }); }), undefined, "leases are per session");
});

void test("E5: fail closed: with an unreadable lease store a mutating call is refused, a read passes, and the detector reaps nothing", async () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  writeFileSync(join(r.stateDir, "leases", `${SESSION}.lease.json`), "{ corrupt");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token }); }), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: { read: { path: "a", maxBytes: 1 } }, fence: undefined }); }), undefined);
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "acquire", holder: "driver-b" } })), "LEASE_STORE_FAILED");
  assert.equal(r.service.statusFragment(SESSION).lease?.state, "unreadable");
  r.now += 61_000;
  assert.deepEqual(await r.service.tick(), []);
  assert.deepEqual(r.reaped, []);
  assert.ok(eventsOf(r).includes("lease.store_unreadable"));
  assert.equal(codeOf(() => { r.service.sessionEnded(SESSION); }), undefined, "a failed lease clean-up never blocks a teardown");
  assert.ok(eventsOf(r).includes("lease.end_failed"));
});

void test("FF-L-5: the lease status a host reads tells it to take the lease only under hostAcquire", () => {
  const hostAcquireOf = (policy: LeasePolicy): boolean | undefined => {
    const result = rig({ policy }).service.control({ sessionId: SESSION, live: false, params: { op: "status" } });
    if (result.op !== "status") {
      throw new Error("expected a status result");
    }
    return result.lease.hostAcquire;
  };
  assert.equal(hostAcquireOf(POLICY), undefined);
  assert.equal(hostAcquireOf({ ...POLICY, hostAcquire: true }), true);
});

void test("E5: the lease control method acquires, renews, releases and reports status, and refuses what it cannot do", () => {
  const r = rig();
  const status = (): LeaseView => {
    const result = r.service.control({ sessionId: SESSION, live: false, params: { op: "status" } });
    if (result.op !== "status") {
      throw new Error("expected a status result");
    }
    return result.lease;
  };
  assert.equal(status().state, "free", "status needs no running session");
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: false, params: { op: "acquire", holder: "driver-a" } })), "REALM_NOT_ACTIVE");
  const driver = acquire(r, "driver-a");
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "acquire", holder: "driver-b" } })), "LEASE_HELD");
  r.now += 5_000;
  const renewed = r.service.control({ sessionId: SESSION, live: true, params: { op: "renew", holder: "driver-a", token: driver.token } });
  assert.equal(renewed.op === "renew" && renewed.grant.expiresAt, new Date(r.now + 30_000).toISOString());
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "renew", holder: "driver-a", token: driver.token + 5 } })), "LEASE_STALE_TOKEN");
  assert.equal(JSON.stringify(status()).includes('"token"'), false, "status never carries a fencing token");
  const released = r.service.control({ sessionId: SESSION, live: true, params: { op: "release", holder: "driver-a", token: driver.token } });
  assert.deepEqual(released, { op: "release", released: true });
  assert.equal(r.service.statusFragment(SESSION).lease?.state, "free");
  for (const params of [{ op: "acquire" }, { op: "acquire", holder: "bad holder" }, { op: "renew", holder: "driver-a" }, { op: "renew", holder: "driver-a", token: 0 }, { op: "teleport" }, null, "acquire"]) {
    assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params })), "SCHEMA_INVALID", JSON.stringify(params));
  }
  assert.deepEqual(r.metrics.snapshot().leases, { acquired: 1, renewed: 1, released: 1, rejected: 2, fenced: 0, reaped: 0, reapFailures: 0 });
});

void test("E5: with the mode off nothing is fenced, nothing is reaped, no status member is added and the control method is refused", async () => {
  const r = rig({ policy: { ...POLICY, mode: "off" } });
  r.store.acquire(SESSION, "driver-a", POLICY);
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), undefined);
  assert.deepEqual(await r.service.tick(), []);
  assert.deepEqual(r.service.statusFragment(SESSION), {});
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "status" } })), "POLICY_DENIED");
  assert.equal(r.controller.probes, 0);
});

void test("E5: a stopping daemon runs no detector pass", async () => {
  const r = rig({ stopping: () => true });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.deepEqual(await r.service.tick(), []);
  assert.equal(r.controller.probes, 0);
});

void test("E13: a session whose lease is retained keeps it when its life ends, and one that is not retained loses it", () => {
  const r = rig({ retainsLease: (sessionId) => sessionId === SESSION });
  const kept = acquire(r, "crew:crew-0123456789ab:build");
  r.service.sessionEnded(SESSION);
  assert.equal(r.store.read(SESSION)?.lease?.token, kept.token, "a retained lease outlives the session's stop and start");

  const plain = rig({ retainsLease: () => false });
  acquire(plain, "driver-a");
  plain.service.sessionEnded(SESSION);
  assert.equal(plain.store.read(SESSION)?.lease, null, "a lease that is not retained ends with the session");
});

void test("E13: a retention check that cannot be answered keeps the lease and never blocks the teardown", () => {
  const r = rig({
    retainsLease: () => {
      throw makeRealmError("SCHEMA_INVALID");
    },
  });
  const held = acquire(r, "driver-a");
  assert.equal(codeOf(() => { r.service.sessionEnded(SESSION); }), undefined);
  assert.equal(r.store.read(SESSION)?.lease?.token, held.token, "an unanswerable retention check fails towards keeping the lease");
});

void test("FF-L-6: a backward wall-clock step does not hide a wedged driver: the detector measures the heartbeat age on the monotonic clock", async () => {
  const mono = { ms: 5_000_000 };
  const r = rig({ monotonic: { bootId: "boot-1", nowMs: () => mono.ms } });
  const driver = acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now -= 3_600_000;
  mono.ms += 61_000;
  assert.equal(r.service.statusFragment(SESSION).lease?.state, "expired", "status judges the lease on the same clock");
  const outcomes = await r.service.tick();
  assert.deepEqual(actionsOf(outcomes), [`${SESSION}:reaped`], "61 s of monotonic silence is a wedge although the wall clock reads an hour earlier");
  assert.equal(receiptOf(outcomes).overdueMs, 61_000);
  assert.equal(receiptOf(outcomes).previousToken, driver.token);
});

void test("FF-L-6: a forward wall-clock step does not make a heartbeating driver look wedged", async () => {
  const mono = { ms: 5_000_000 };
  const r = rig({ monotonic: { bootId: "boot-1", nowMs: () => mono.ms } });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 86_400_000;
  mono.ms += 5_000;
  assert.deepEqual(await r.service.tick(), [], "5 s of monotonic time since the heartbeat is inside the wedge bound");
  assert.deepEqual(r.reaped, []);
});

void test("FF-L-1: the lease control method refuses an acquire while the session is fenced, so the pending reap keeps its fence and is retried", async () => {
  let failReap = true;
  const r = rig({ reap: () => (failReap ? Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")) : Promise.resolve()) });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  assert.equal(codeOf(() => acquire(r, "driver-a")), "SESSION_FENCED");
  assert.equal(codeOf(() => acquire(r, "driver-b")), "SESSION_FENCED");
  assert.equal(r.store.read(SESSION)?.lease?.status, "fenced", "the fence survived both attempts");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), "SESSION_FENCED");
  failReap = false;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reaped`], "the retry still reaps the session");
});

void test("FF-L-8: an admitted call carries its lease: the recheck refuses once the lease is taken over, and the remaining life bounds an exec", () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  const lease = r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token });
  assert.ok(lease !== undefined, "a mutating call is admitted under a lease");
  lease.recheck();
  assert.equal(lease.remainingMs(), 30_000);
  r.now += 10_000;
  assert.equal(lease.remainingMs(), 20_000, "the bound shrinks with the lease");
  r.now += 25_000;
  assert.equal(lease.remainingMs(), 1_000, "an expired lease still leaves a deadline the watchdog can meet");
  acquire(r, "driver-b");
  assert.equal(codeOf(() => { lease.recheck(); }), "LEASE_STALE_TOKEN", "the takeover refuses the call that was admitted under the old token");
  const rejects = r.auditLines(SESSION).filter((line) => line["tool"] === "lease.reject");
  assert.deepEqual(rejects.map((line) => line["outcome"]), ["LEASE_STALE_TOKEN"]);
  assert.equal(r.service.guard({ sessionId: SESSION, tool: { read: { path: "doc.txt" } }, fence: undefined }), undefined, "a read is not fenced and carries no lease");
});

void test("FF-L-8: a call admitted on an unleased session is refused at the recheck once another driver holds the lease", () => {
  const r = rig();
  const lease = r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined });
  assert.ok(lease !== undefined);
  assert.equal(lease.remainingMs(), undefined, "no lease to bound the exec by");
  acquire(r, "driver-a");
  assert.equal(codeOf(() => { lease.recheck(); }), "LEASE_HELD");
});

void test("FF-L-7: a reject line carries the verified principal of the call, and none when the call had no token", () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  assert.equal(codeOf(() => r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token + 5, principal: { host: "omp", kid: "k1abc" } })), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => r.service.guard({ sessionId: SESSION, tool: WRITE, fence: driver.token + 5 })), "LEASE_STALE_TOKEN");
  const rejects = r.auditLines(SESSION).filter((line) => line["tool"] === "lease.reject");
  assert.equal(rejects[0]?.["host"], "omp");
  assert.equal(rejects[0]["kid"], "k1abc");
  assert.equal(rejects[1]?.["host"], undefined);
});

void test("FF-L-7: acquire, renew, release and every refusal are audited with the declared holder; recover is audited as the owner's", () => {
  const r = rig();
  const driver = acquire(r, "driver-a");
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "acquire", holder: "driver-a" } })), "LEASE_HELD", "the holder's own label is refused too");
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: true, params: { op: "renew", holder: "driver-a", token: driver.token + 1 } })), "LEASE_STALE_TOKEN");
  r.service.control({ sessionId: SESSION, live: true, params: { op: "renew", holder: "driver-a", token: driver.token } });
  r.service.control({ sessionId: SESSION, live: true, params: { op: "release", holder: "driver-a", token: driver.token } });
  const lines = r.auditLines(SESSION).filter((line) => String(line["tool"]).startsWith("lease."));
  assert.deepEqual(
    lines.map((line) => `${String(line["tool"])}:${String(line["outcome"])}`),
    ["lease.acquire:ok", "lease.acquire:LEASE_HELD", "lease.renew:LEASE_STALE_TOKEN", "lease.renew:ok", "lease.release:ok"],
  );
  assert.equal(lines.every((line) => line["path"] === "holder:driver-a"), true);
  const recovered = r.service.control({ sessionId: SESSION, live: false, params: { op: "recover" } });
  assert.deepEqual(recovered, { op: "recover", recovered: false });
  assert.equal(r.auditLines(SESSION).at(-1)?.["tool"], "lease.recover");
});

void test("FF-L-10: the recover op quarantines an unreadable record without needing a live session", () => {
  const r = rig();
  acquire(r, "driver-a");
  writeFileSync(join(r.stateDir, "leases", `${SESSION}.lease.json`), "{ corrupt");
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), "LEASE_STORE_FAILED");
  const result = r.service.control({ sessionId: SESSION, live: false, params: { op: "recover" } });
  assert.equal(result.op === "recover" && result.recovered, true);
  assert.equal(codeOf(() => { r.service.guard({ sessionId: SESSION, tool: WRITE, fence: undefined }); }), undefined, "the session is unfenced again");
  assert.equal(codeOf(() => r.service.control({ sessionId: SESSION, live: false, params: { op: "acquire", holder: "driver-b" } })), "REALM_NOT_ACTIVE", "recover is the one op that needs no live session");
});

void test("FF-L-9: the reap is journalled before the destroy: the intent line and the receipt exist when the destroy runs and stay when it fails", async () => {
  const seen: string[] = [];
  const ref: { rig?: Rig } = {};
  let failReap = true;
  const r = rig({
    reap: () => {
      const tools = (ref.rig?.auditLines(SESSION) ?? []).flatMap((line) => (typeof line["tool"] === "string" ? [line["tool"]] : []));
      seen.push(...tools);
      return failReap ? Promise.reject(makeRealmError("AGENTOS_STOP_FAILED")) : Promise.resolve();
    },
  });
  ref.rig = r;
  const driver = acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  assert.equal(seen.includes("session.reap.intent"), true, "the intent line was in the chain when the destroy ran");
  const journals = readdirSync(join(r.stateDir, "leases")).filter((name) => name.startsWith(`${SESSION}.reap-${String(driver.token + 1)}-`));
  assert.equal(journals.length, 1);
  const journal = readFileSync(join(r.stateDir, "leases", journals[0] ?? ""), "utf8");
  const journalled = JSON.parse(journal) as ReapReceipt;
  assert.equal(r.store.readReap(SESSION), null, "the latest receipt is written only when the reap completes");
  const failed = r.auditLines(SESSION).filter((line) => line["tool"] === "session.reap");
  assert.deepEqual(failed.map((line) => line["outcome"]), ["AGENTOS_STOP_FAILED"], "a failed destroy writes a result line that anchors nothing");
  failReap = false;
  const outcomes = await r.service.tick();
  const receipt = receiptOf(outcomes);
  assert.equal(receipt.fencedToken, journalled.fencedToken);
  const done = r.auditLines(SESSION).filter((line) => line["tool"] === "session.reap" && line["outcome"] === "ok");
  assert.equal(done.length, 1);
  assert.equal(done[0]?.["sha256"], receipt.digest);
  assert.equal(r.store.readReap(SESSION)?.digest, receipt.digest);
});

void test("FF-L-9: a reap whose journal cannot be written destroys nothing", async () => {
  const r = rig({
    audit: (dir, entry) => {
      if (entry.tool === "session.reap.intent") {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      appendAudit(dir, entry);
    },
  });
  acquire(r, "driver-a");
  r.controller.mode = "unhealthy";
  r.now += 61_000;
  assert.deepEqual(actionsOf(await r.service.tick()), [`${SESSION}:reap-failed`]);
  assert.deepEqual(r.reaped, [], "the session was not destroyed without its intent on record");
  assert.equal(r.metrics.snapshot().leases?.reapFailures, 1);
});
