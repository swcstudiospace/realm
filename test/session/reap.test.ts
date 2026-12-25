import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionRecord } from "../../src/contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import {
  REAP_SWEEP_TIMEOUT_MS,
  reapStartupSelective,
  type InspectedCandidate,
  type ReapCandidate,
  type ReapVerdict,
  type SelectiveReapDeps,
} from "../../src/session/reap.js";
import { bindingLockPathOf, recordFileName } from "../../src/session/paths.js";
import { currentBootId, startTicksOf } from "../../src/session/proc-identity.js";
import { SessionStore } from "../../src/session/store.js";

const REALM_ID = "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601";
const REALM_LABELS = { "openshell.managed": "true" };

interface Fixture {
  readonly stateDir: string;
  readonly store: SessionStore;
}

function startFixture(t: TestContext): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-reap-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  return Promise.resolve({ stateDir, store: new SessionStore(stateDir) });
}

function recordFor(stateDir: string, sessionId: string, containerId: string | null): SessionRecord {
  return {
    realmId: REALM_ID,
    sessionId,
    workspaceRoot: "/srv/workspace",
    state: "connecting",
    controlSocketPath: join(stateDir, "run", "control.sock"),
    containerId,
  };
}

async function assertCode(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

// ---- Selective reap (Phase 19, D19-1) -----------------------------------------------------------------------------------

// A candidate whose inspection succeeded. The default inspect carries nothing the tests judge; the verdict is injected.
function candidate(containerId: string): ReapCandidate {
  return { containerId, labels: REALM_LABELS, inspection: { ok: true, inspect: {} } };
}

// A candidate whose inspection failed. The reap must reject before it removes anything.
function uninspectable(containerId: string): ReapCandidate {
  return { containerId, labels: REALM_LABELS, inspection: { ok: false, error: makeRealmError("PODMAN_MACHINE_DOWN") } };
}

// The store with each delete logged, so a test can order deletions against removals and the proof.
function loggedStore(store: SessionStore, events: string[]): Pick<SessionStore, "list" | "load" | "delete" | "save" | "loadWithHash"> {
  return {
    list: () => store.list(),
    load: (sessionId) => store.load(sessionId),
    save: (record, expectedPriorSha256) => { store.save(record, expectedPriorSha256); },
    loadWithHash: (sessionId) => store.loadWithHash(sessionId),
    delete: (sessionId) => {
      events.push(`delete:${sessionId}`);
      store.delete(sessionId);
    },
  };
}

interface SelectiveOptions {
  readonly store: SessionStore;
  readonly events: string[];
  readonly candidates: readonly ReapCandidate[];
  // Container id to the property its verdict refuses it for. Every other candidate is adopted.
  readonly refuse?: Readonly<Record<string, string>>;
  // Removals that succeed but leave the container listed, so the proof does not confirm them.
  readonly stubborn?: readonly string[];
  // Removals that reject and leave the container listed.
  readonly failRemoval?: readonly string[];
  // Removals that reject after the engine has removed the container, so the proof no longer lists it.
  readonly failButGone?: readonly string[];
}

// Selective dependencies over a container set the fake engine keeps: a removal drops the id from the listing unless it is
// stubborn, and the proof is the listing after every removal.
function selectiveDeps(options: SelectiveOptions): SelectiveReapDeps {
  const present = new Set(options.candidates.map((entry) => entry.containerId));
  const refuse = options.refuse ?? {};
  const stubborn = options.stubborn ?? [];
  const failRemoval = options.failRemoval ?? [];
  const failButGone = options.failButGone ?? [];
  return {
    store: loggedStore(options.store, options.events),
    listCandidates: () => Promise.resolve(options.candidates),
    verdict: (_record, entry: InspectedCandidate): ReapVerdict => {
      const property = refuse[entry.containerId];
      return property === undefined ? { ok: true } : { ok: false, property, causeCode: "OPENSHELL_START_FAILED" };
    },
    remove: (containerId) => {
      options.events.push(`remove:${containerId}`);
      if (failRemoval.includes(containerId)) {
        return Promise.reject(makeRealmError("PODMAN_MACHINE_DOWN"));
      }
      if (failButGone.includes(containerId)) {
        present.delete(containerId);
        return Promise.reject(makeRealmError("PODMAN_MACHINE_DOWN"));
      }
      if (!stubborn.includes(containerId)) {
        present.delete(containerId);
      }
      return Promise.resolve();
    },
    listSurvivors: () => {
      options.events.push("proof");
      return Promise.resolve([...present]);
    },
  };
}

// Lets every pending promise continue. Only setTimeout is mocked in these tests, so setImmediate runs for real.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

void test("D19-1: a conforming container named by its record is adopted, its record is kept, and nothing is removed", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-alpha", "c-adopt"), null);
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-adopt")] }));
  assert.deepEqual(result, {
    adopted: [{ sessionId: "session-alpha", containerId: "c-adopt" }],
    removed: [],
    deleted: [],
    kept: [],
    quarantined: [],
    counts: { adopted: 1, removed: 0, deleted: 0, quarantined: 0 },
  });
  assert.deepEqual(store.list(), ["session-alpha"]);
  assert.deepEqual(events, []);
});

void test("D19-1: a container that fails its verdict is removed with the failing property, after its removal is proven, and its record is deleted", async (t) => {
  for (const property of ["container-id", "running", "cap-drop"]) {
    const { stateDir, store } = await startFixture(t);
    store.save(recordFor(stateDir, "session-alpha", "c-bad"), null);
    const events: string[] = [];
    const result = await reapStartupSelective(
      selectiveDeps({ store, events, candidates: [candidate("c-bad")], refuse: { "c-bad": property } }),
    );
    assert.deepEqual(result.adopted, []);
    assert.deepEqual(result.removed, [{ containerId: "c-bad", cause: property }]);
    assert.deepEqual(result.deleted, [{ sessionId: "session-alpha", cause: "verdict-failed" }]);
    assert.deepEqual(events, ["remove:c-bad", "proof", "delete:session-alpha"]);
    assert.deepEqual(store.list(), []);
  }
});

void test("D19-1: a removal the proof still lists rejects REALM_STOPPING and deletes no record", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-alpha", "c-stuck"), null);
  const events: string[] = [];
  await assertCode(
    reapStartupSelective(
      selectiveDeps({ store, events, candidates: [candidate("c-stuck")], refuse: { "c-stuck": "running" }, stubborn: ["c-stuck"] }),
    ),
    "REALM_STOPPING",
  );
  assert.deepEqual(store.list(), ["session-alpha"]);
  assert.ok(!events.some((event) => event.startsWith("delete:")), "no record is deleted when the reap rejects");
});

void test("D19-1: a removal that rejects and leaves its container listed rejects REALM_STOPPING, and an adopted record is kept", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-kept", "c-kept"), null);
  const events: string[] = [];
  await assertCode(
    reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-kept"), candidate("c-broken")], failRemoval: ["c-broken"] })),
    "REALM_STOPPING",
  );
  assert.deepEqual(store.list(), ["session-kept"]);
  assert.ok(!events.some((event) => event.startsWith("delete:")), "no record is deleted when the reap rejects");
});

void test("D19-1: an inspection failure rejects the reap before any container is removed or any record deleted", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-alpha", "c-named"), null);
  const events: string[] = [];
  await assertCode(
    reapStartupSelective(
      selectiveDeps({
        store,
        events,
        candidates: [candidate("c-named"), uninspectable("c-unknown")],
        refuse: { "c-named": "running" },
      }),
    ),
    "REALM_STOPPING",
  );
  assert.deepEqual(events, [], "nothing is removed, proven or deleted");
  assert.deepEqual(store.list(), ["session-alpha"]);
});

void test("D19-1: a container with no record is removed with cause no-record, and its removal is proven", async (t) => {
  const { store } = await startFixture(t);
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-orphan")] }));
  assert.deepEqual(result.removed, [{ containerId: "c-orphan", cause: "no-record" }]);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(events, ["remove:c-orphan", "proof"]);
});

void test("Phase 28 D-28-07: a stored record whose state is degraded is deleted as unreadable and its container is removed as no-record", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-old", "c-old"), null);
  // A 0.3 daemon that died while degraded left this state in the record, which a 0.4 daemon cannot read.
  const recordPath = join(stateDir, "sessions", recordFileName("session-old"));
  const stored = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
  writeFileSync(recordPath, JSON.stringify({ ...stored, state: "degraded" }));
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-old")] }));
  assert.deepEqual(result.adopted, []);
  assert.deepEqual(result.removed, [{ containerId: "c-old", cause: "no-record" }]);
  assert.deepEqual(result.deleted, [{ sessionId: "session-old", cause: "unreadable" }]);
  assert.deepEqual(events, ["remove:c-old", "proof", "delete:session-old"]);
  assert.deepEqual(store.list(), []);
});

void test("D19-1: a removal that throws but is proven gone keeps its code on the removed entry", async (t) => {
  const { store } = await startFixture(t);
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-gone")], failButGone: ["c-gone"] }));
  assert.deepEqual(result.removed, [{ containerId: "c-gone", cause: "no-record", removalCode: "PODMAN_MACHINE_DOWN" }]);
  assert.deepEqual(events, ["remove:c-gone", "proof"]);
});

void test("D19-1: a record whose container is not adopted is deleted only after every removal is proven", async (t) => {
  const { stateDir, store } = await startFixture(t);
  // The record names c-old, which no candidate carries. The live container c-new has no record, so the reap removes it.
  store.save(recordFor(stateDir, "session-moved", "c-old"), null);
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [candidate("c-new")] }));
  assert.deepEqual(result.removed, [{ containerId: "c-new", cause: "no-record" }]);
  assert.deepEqual(result.deleted, [{ sessionId: "session-moved", cause: "no-container" }]);
  assert.deepEqual(events, ["remove:c-new", "proof", "delete:session-moved"]);
  assert.deepEqual(store.list(), []);
});

// A crash inside `realm up` leaves a session record whose containerId is still null (D-86). The reap has no container to
// name for it: it is never matched to a candidate, never reaches the verdict, and is deleted with cause no-container. The
// reap returns counts and ids only; it writes no audit or log line itself (the daemon reports the result).
void test("D19-1 D-86: a record with a null containerId and no live container is deleted with cause no-container, with no removal and no proof listing", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-crashed-up", null), null);
  const events: string[] = [];
  const result = await reapStartupSelective(selectiveDeps({ store, events, candidates: [] }));
  assert.deepEqual(result, {
    adopted: [],
    removed: [],
    deleted: [{ sessionId: "session-crashed-up", cause: "no-container" }],
    kept: [],
    quarantined: [],
    counts: { adopted: 0, removed: 0, deleted: 1, quarantined: 0 },
  });
  assert.deepEqual(events, ["delete:session-crashed-up"], "no container removal and no proof listing; only the record delete");
  assert.deepEqual(store.list(), []);
});

void test("D19-1 D-86: a null-containerId record never reaches the verdict, and the live labelled container left by the crash is removed as no-record before the record is deleted", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-crashed-up", null), null);
  store.save(recordFor(stateDir, "session-healthy", "c-healthy"), null);
  const events: string[] = [];
  const judged: string[] = [];
  const deps = selectiveDeps({ store, events, candidates: [candidate("c-healthy"), candidate("c-leftover")] });
  const result = await reapStartupSelective({
    ...deps,
    verdict: (record, entry) => {
      judged.push(`${record.sessionId}:${entry.containerId}`);
      return deps.verdict(record, entry);
    },
  });
  assert.deepEqual(judged, ["session-healthy:c-healthy"], "only the record that names a container is judged");
  assert.deepEqual(result.adopted, [{ sessionId: "session-healthy", containerId: "c-healthy" }]);
  assert.deepEqual(result.removed, [{ containerId: "c-leftover", cause: "no-record" }]);
  assert.deepEqual(result.deleted, [{ sessionId: "session-crashed-up", cause: "no-container" }]);
  assert.deepEqual(events, ["remove:c-leftover", "proof", "delete:session-crashed-up"]);
  assert.deepEqual(store.list(), ["session-healthy"]);
});

void test("D19-1: a sweep that misses its bound rejects with PODMAN_MACHINE_DOWN, and its late result starts no removal and deletes no record", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-late", "c-late"), null);
  const events: string[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });
  let releaseListing: () => void = () => undefined;
  const listing = new Promise<void>((resolve) => {
    releaseListing = resolve;
  });
  const deps: SelectiveReapDeps = {
    ...selectiveDeps({ store, events, candidates: [candidate("c-late")], refuse: { "c-late": "running" } }),
    listCandidates: async () => {
      await listing;
      return [candidate("c-late")];
    },
  };
  const reaping = reapStartupSelective(deps);
  const rejected = assert.rejects(reaping, (error: unknown) => error instanceof RealmError && error.code === "PODMAN_MACHINE_DOWN");
  t.mock.timers.tick(REAP_SWEEP_TIMEOUT_MS);
  await rejected;
  releaseListing();
  await flush();
  assert.deepEqual(events, [], "the late sweep starts no removal, proof or deletion");
  assert.deepEqual(store.list(), ["session-late"]);
});

void test("D19-1: the reap settles only after every removal and the removal proof have finished", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-slow", "c-slow"), null);
  const events: string[] = [];
  let finishRemoval: () => void = () => undefined;
  const removalDone = new Promise<void>((resolve) => {
    finishRemoval = resolve;
  });
  let settled = false;
  const outcome = reapStartupSelective({
    store: loggedStore(store, events),
    listCandidates: () => Promise.resolve([candidate("c-slow")]),
    verdict: (): ReapVerdict => ({ ok: false, property: "running", causeCode: "OPENSHELL_START_FAILED" }),
    remove: async (containerId) => {
      events.push(`remove:${containerId}`);
      await removalDone;
    },
    listSurvivors: () => {
      events.push("proof");
      return Promise.resolve([]);
    },
  }).then((result) => {
    settled = true;
    return result;
  });
  await flush();
  assert.equal(settled, false, "the reap does not settle while the removal is pending");
  assert.deepEqual(events, ["remove:c-slow"]);
  finishRemoval();
  const result = await outcome;
  assert.deepEqual(result.removed, [{ containerId: "c-slow", cause: "running" }]);
  assert.deepEqual(events, ["remove:c-slow", "proof", "delete:session-slow"]);
  assert.deepEqual(store.list(), []);
});

void test("a session with a live workspace binding is kept, never deleted or removed (CBIND)", async (t) => {
  const { stateDir, store } = await startFixture(t);
  const sessionId = "p0123456789ab";
  store.save(recordFor(stateDir, sessionId, "c-bound"), null);
  const events: string[] = [];
  const lockPath = bindingLockPathOf(stateDir, sessionId);
  mkdirSync(dirname(lockPath), { recursive: true });
  const liveOwner = `${JSON.stringify({
    schema: 1,
    pid: process.pid,
    startTicks: String(startTicksOf(process.pid) ?? 0),
    bootId: currentBootId() ?? "",
    sessionId,
    dev: 1,
    ino: 2,
  })}\n`;
  writeFileSync(lockPath, liveOwner);
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [candidate("c-bound")], refuse: { "c-bound": "running" } }),
    stateDir,
  });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(store.list(), [sessionId]);
});

void test("SPE-51270: a bound session whose container no candidate names is reported in kept, neither adopted nor deleted", async (t) => {
  const { stateDir, store } = await startFixture(t);
  const sessionId = "p0123456789cd";
  store.save({ ...recordFor(stateDir, sessionId, "c-gone"), state: "error" }, null);
  const events: string[] = [];
  const lockPath = bindingLockPathOf(stateDir, sessionId);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(
    lockPath,
    `${JSON.stringify({
      schema: 1,
      pid: process.pid,
      startTicks: String(startTicksOf(process.pid) ?? 0),
      bootId: currentBootId() ?? "",
      sessionId,
      dev: 1,
      ino: 2,
    })}\n`,
  );
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [] }),
    stateDir,
  });
  assert.deepEqual(result.kept, [{ sessionId, state: "error" }], "the kept list names the session and the state it was kept in");
  assert.deepEqual(result.adopted, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(store.list(), [sessionId], "the record survives for the startup reconcile to drive back");
});

void test("SPE-51270: a bound session a candidate names is adopted, not kept", async (t) => {
  const { stateDir, store } = await startFixture(t);
  const sessionId = "p0123456789ef";
  store.save(recordFor(stateDir, sessionId, "c-bound"), null);
  const events: string[] = [];
  const lockPath = bindingLockPathOf(stateDir, sessionId);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(
    lockPath,
    `${JSON.stringify({
      schema: 1,
      pid: process.pid,
      startTicks: String(startTicksOf(process.pid) ?? 0),
      bootId: currentBootId() ?? "",
      sessionId,
      dev: 1,
      ino: 2,
    })}\n`,
  );
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [candidate("c-bound")] }),
    stateDir,
  });
  assert.deepEqual(result.adopted, [{ sessionId, containerId: "c-bound" }]);
  assert.deepEqual(result.kept, [], "a session with a container to adopt is not a reconcile seed");
});

void test("F2: with the quarantine seam, a record whose container is gone is quarantined, not deleted", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-orphaned", "c-gone"), null);
  const events: string[] = [];
  const quarantinedIds: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [] }),
    quarantine: (sessionId) => {
      quarantinedIds.push(sessionId);
    },
  });
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.quarantined, [{ sessionId: "session-orphaned", cause: "no-container" }]);
  assert.deepEqual(result.counts, { adopted: 0, removed: 0, deleted: 0, quarantined: 1 });
  assert.deepEqual(quarantinedIds, ["session-orphaned"]);
  assert.deepEqual(events, [], "the record is not deleted when it is quarantined");
});

void test("F-2: with the quarantine seam, a null-containerId record is hard-deleted, not quarantined", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-never-up", null), null);
  const events: string[] = [];
  const quarantinedIds: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [] }),
    quarantine: (sessionId) => { quarantinedIds.push(sessionId); },
  });
  assert.deepEqual(result.deleted, [{ sessionId: "session-never-up", cause: "no-container" }]);
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(quarantinedIds, [], "a record that never named a container is hard-deleted (F-2)");
  assert.deepEqual(store.list(), []);
});

void test("F-9: with the quarantine seam, a verdict-failed (security) record is hard-deleted, not quarantined", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-refused", "c-refused"), null);
  const events: string[] = [];
  const quarantinedIds: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [candidate("c-refused")], refuse: { "c-refused": "privileged" } }),
    quarantine: (sessionId) => { quarantinedIds.push(sessionId); },
  });
  assert.deepEqual(result.deleted, [{ sessionId: "session-refused", cause: "verdict-failed" }]);
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(quarantinedIds, [], "a security-cause record must not remain restorable from quarantine/");
  assert.deepEqual(store.list(), []);
});

void test("F-2: a quarantine that throws after moving the record is a failure carrying its code, not a clean quarantine", async (t) => {
  const { stateDir, store } = await startFixture(t);
  // A string containerId takes the quarantine path (F-2): a null-containerId
  // record is hard-deleted and the throwing quarantine seam would never run.
  store.save(recordFor(stateDir, "session-stamp-failed", "c-gone"), null);
  const events: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [] }),
    quarantine: (sessionId) => {
      store.delete(sessionId);
      throw makeRealmError("CLEANUP_FAILED");
    },
  });
  assert.deepEqual(result.quarantined, []);
  assert.deepEqual(result.failures, [{ sessionId: "session-stamp-failed", code: "CLEANUP_FAILED" }]);
  assert.deepEqual(result.counts, { adopted: 0, removed: 0, deleted: 0, quarantined: 0, failures: 1 });
});

void test("F-2: a verdict-failed record whose persist and delete transiently fail is hard-deleted after backoff, not left for benign quarantine", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-transient", "c-refused"), null);
  const clearsAt = Date.now() + 120;
  const transientStore: Pick<SessionStore, "list" | "load" | "delete" | "save" | "loadWithHash"> = {
    list: () => store.list(),
    load: (sessionId) => store.load(sessionId),
    loadWithHash: (sessionId) => store.loadWithHash(sessionId),
    save: (record, expectedPriorSha256) => {
      if (Date.now() < clearsAt) throw makeRealmError("CLEANUP_FAILED");
      store.save(record, expectedPriorSha256);
    },
    delete: (sessionId) => {
      if (Date.now() < clearsAt) throw makeRealmError("CLEANUP_FAILED");
      store.delete(sessionId);
    },
  };
  const events: string[] = [];
  const quarantinedIds: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [candidate("c-refused")], refuse: { "c-refused": "privileged" } }),
    store: transientStore,
    quarantine: (sessionId) => { quarantinedIds.push(sessionId); },
  });
  assert.deepEqual(result.deleted, [{ sessionId: "session-transient", cause: "verdict-failed" }]);
  assert.deepEqual(result.failures, undefined);
  assert.deepEqual(quarantinedIds, []);
  assert.deepEqual(store.list(), []);
});

void test("F-5: a verdict-failed record whose disposition never persists is kept and counted failed once, never hard-deleted", async (t) => {
  const { stateDir, store } = await startFixture(t);
  store.save(recordFor(stateDir, "session-unpersisted", "c-refused"), null);
  const unpersistingStore: Pick<SessionStore, "list" | "load" | "delete" | "save" | "loadWithHash"> = {
    list: () => store.list(),
    load: (sessionId) => store.load(sessionId),
    loadWithHash: (sessionId) => store.loadWithHash(sessionId),
    save: () => { throw makeRealmError("CLEANUP_FAILED"); },
    delete: (sessionId) => { store.delete(sessionId); },
  };
  const events: string[] = [];
  const quarantinedIds: string[] = [];
  const result = await reapStartupSelective({
    ...selectiveDeps({ store, events, candidates: [candidate("c-refused")], refuse: { "c-refused": "privileged" } }),
    store: unpersistingStore,
    quarantine: (sessionId) => { quarantinedIds.push(sessionId); },
  });
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.failures, [{ sessionId: "session-unpersisted", code: "CLEANUP_FAILED" }]);
  assert.deepEqual(result.counts, { adopted: 0, removed: 1, deleted: 0, quarantined: 0, failures: 1 });
  assert.deepEqual(quarantinedIds, []);
  assert.deepEqual(store.list(), ["session-unpersisted"]);
});

