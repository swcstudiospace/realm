import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { withTimeout } from "../../src/core/timeout.js";
import { LibpodClient, type LibpodContainerSummary } from "../../src/runtime/libpod-client.js";
import {
  isRealmSandboxName,
  OPENSHELL_MANAGED_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_VALUE,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
} from "../../src/runtime/openshell.js";
import { removeAllRealmContainers, SWEEP_CALL_TIMEOUT_MS, type SweepClient } from "../../src/runtime/sweep.js";
import {
  REAP_SWEEP_TIMEOUT_MS,
  reapStartupSelective,
  type ReapCandidate,
  type ReapVerdict,
  type SelectiveReapDeps,
} from "../../src/session/reap.js";
import { FakeContainerStore, FakeLibpod } from "../support/fake-libpod.js";

const REALM_LABELS = { "openshell.managed": "true" };

// A promise that never settles: the stand-in for a libpod call that hangs. The executor form is used
// because tsconfig's ES2023 lib has no Promise.withResolvers.
function neverSettles<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

// A record store whose deletions are logged into the shared event log, so ordering against
// container removal is observable. The fixture records carry no stored body: load finds none, so each
// record is deleted as unreadable and no verdict is needed for it.
function recordStore(ids: readonly string[], log: string[] = []): {
  readonly store: SelectiveReapDeps["store"];
  readonly log: string[];
  readonly live: string[];
} {
  const live = [...ids];
  return {
    log,
    live,
    store: {
      list: (): string[] => [...live],
      load: (): null => null,
      delete: (id: string): void => {
        log.push(`delete:${id}`);
        live.splice(live.indexOf(id), 1);
      },
    },
  };
}

// Records whether a promise has settled, without awaiting it.
function observe(work: Promise<unknown>): { readonly settled: () => boolean } {
  let done = false;
  const mark = (): void => {
    done = true;
  };
  void work.then(mark, mark);
  return { settled: () => done };
}

// Lets every pending microtask run before the mocked clock moves, so timers created by a
// chain of resolved awaits are registered at the current mocked time.
async function flush(): Promise<void> {
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function assertCode(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

function enableMockedTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });
}

// The realm's containers as the daemon lists them: the OpenShell managed label, then the realm name prefix. The listing is
// bounded by SWEEP_CALL_TIMEOUT_MS, as the daemon bounds it.
async function listRealm(client: SweepClient): Promise<readonly LibpodContainerSummary[]> {
  const listed = await withTimeout(
    client.listContainersByLabel(OPENSHELL_MANAGED_LABEL_KEY, OPENSHELL_MANAGED_LABEL_VALUE),
    SWEEP_CALL_TIMEOUT_MS,
    "PODMAN_MACHINE_DOWN",
  );
  return listed.filter((container) => isRealmSandboxName(container.labels?.[OPENSHELL_SANDBOX_NAME_LABEL_KEY]));
}

// The verdict these tests use: every container is refused, so every container is removed and every record is deleted, the
// destroy-all behaviour they cover.
const REFUSAL: ReapVerdict = { ok: false, property: "test", causeCode: "OPENSHELL_START_FAILED" };

// The selective reap's dependencies over one libpod client. Every listing and removal is bounded by SWEEP_CALL_TIMEOUT_MS, as the
// daemon bounds its own calls. The verdict never reads the inspect, and SweepClient has no inspect call, so the inspect is empty.
function destroyAllDeps(client: SweepClient, store: SelectiveReapDeps["store"]): SelectiveReapDeps {
  return {
    store,
    listCandidates: async (): Promise<readonly ReapCandidate[]> =>
      (await listRealm(client)).map(
        (container): ReapCandidate => ({
          containerId: container.id,
          labels: container.labels ?? {},
          inspection: { ok: true, inspect: {} },
        }),
      ),
    verdict: () => REFUSAL,
    remove: (containerId: string): Promise<void> =>
      withTimeout(client.removeContainer(containerId, { force: true }), SWEEP_CALL_TIMEOUT_MS, "PODMAN_MACHINE_DOWN"),
    listSurvivors: async (): Promise<readonly string[]> => (await listRealm(client)).map((container) => container.id),
  };
}

void test("RT-08: a hung container list ends with PODMAN_MACHINE_DOWN within SWEEP_CALL_TIMEOUT_MS and removes no record", async (t) => {
  enableMockedTimers(t);
  const removals: string[] = [];
  const hungClient: SweepClient = {
    listContainersByLabel: () => neverSettles(),
    removeContainer: (id: string) => {
      removals.push(id);
      return Promise.resolve();
    },
  };
  const records = recordStore(["session-a", "session-b"]);

  const reaped = reapStartupSelective(destroyAllDeps(hungClient, records.store));
  const outcome = observe(reaped);
  await flush();
  t.mock.timers.tick(SWEEP_CALL_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome.settled(), false, "the hung listing must not end before the bound");

  t.mock.timers.tick(1);
  await assertCode(reaped, "PODMAN_MACHINE_DOWN");
  assert.deepEqual(removals, []);
  assert.deepEqual(records.log, [], "no record may be deleted after a timed-out sweep");
  assert.deepEqual(records.live, ["session-a", "session-b"]);
});

void test("RT-08: a hung proving listing after a removal ends with REALM_STOPPING within the bound, and deletes no record", async (t) => {
  enableMockedTimers(t);
  const removals: string[] = [];
  let listings = 0;
  const client: SweepClient = {
    listContainersByLabel: () => {
      listings += 1;
      return listings === 1 ? Promise.resolve([{ id: "realm-1", labels: { "openshell.ai/sandbox-name": "realm-1" } }]) : neverSettles();
    },
    removeContainer: (id: string) => {
      removals.push(id);
      return Promise.resolve();
    },
  };
  const records = recordStore(["session-a"]);

  const reaped = reapStartupSelective(destroyAllDeps(client, records.store));
  const outcome = observe(reaped);
  await flush();
  t.mock.timers.tick(SWEEP_CALL_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome.settled(), false, "the proving listing must not end before the bound");

  // A failed proving listing reaches the caller as REALM_STOPPING, not as the listing's own code.
  t.mock.timers.tick(1);
  await assertCode(reaped, "REALM_STOPPING");
  assert.deepEqual(removals, ["realm-1"]);
  assert.deepEqual(records.log, [], "no record may be deleted when the proving listing times out");
  assert.deepEqual(records.live, ["session-a"]);
});

void test("RT-08: a hung removal is bounded, and the proving listing that still finds the container gives REALM_STOPPING with no record deleted", async (t) => {
  enableMockedTimers(t);
  const client: SweepClient = {
    listContainersByLabel: () => Promise.resolve([{ id: "realm-stuck", labels: { "openshell.ai/sandbox-name": "realm-stuck" } }]),
    removeContainer: () => neverSettles(),
  };
  const records = recordStore(["session-a"]);

  const reaped = reapStartupSelective(destroyAllDeps(client, records.store));
  const outcome = observe(reaped);
  await flush();
  t.mock.timers.tick(SWEEP_CALL_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome.settled(), false, "the hung removal must not end before the bound");

  t.mock.timers.tick(1);
  await assertCode(reaped, "REALM_STOPPING");
  assert.deepEqual(records.log, [], "no record may be deleted while a container survives");
  assert.deepEqual(records.live, ["session-a"]);
});

void test("RT-08: a reap that never finishes rejects with PODMAN_MACHINE_DOWN within REAP_SWEEP_TIMEOUT_MS and deletes no record", async (t) => {
  enableMockedTimers(t);
  const records = recordStore(["session-a", "session-b"]);

  const reaped = reapStartupSelective({
    store: records.store,
    listCandidates: () => neverSettles<readonly ReapCandidate[]>(),
    verdict: () => REFUSAL,
    remove: () => Promise.resolve(),
    listSurvivors: () => Promise.resolve([]),
  });
  const outcome = observe(reaped);
  await flush();
  t.mock.timers.tick(REAP_SWEEP_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome.settled(), false, "the reap must not end before its bound");

  t.mock.timers.tick(1);
  await assertCode(reaped, "PODMAN_MACHINE_DOWN");
  assert.deepEqual(records.log, [], "no record may be deleted after a timed-out reap");
  assert.deepEqual(records.live, ["session-a", "session-b"]);
});

void test("RT-08: a hung container list on the real libpod client ends with PODMAN_MACHINE_DOWN and removes no record", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-timeout-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "podman.sock");
  const containers = new FakeContainerStore();
  containers.add({ id: "realm-1", labels: { ...REALM_LABELS, "openshell.ai/sandbox-name": "realm-1" }, running: true });
  const libpod = new FakeLibpod({ store: containers });
  await libpod.start(socketPath);
  t.after(() => libpod.stop());
  libpod.hangNext("listContainers");
  // 1000 ms keeps the version ping clear of scheduling stalls; the hung listing then times out at the request bound.
  const client = new LibpodClient(socketPath, { requestTimeoutMs: 1000 });
  const records = recordStore(["session-a"]);

  const started = Date.now();
  await assertCode(reapStartupSelective(destroyAllDeps(client, records.store)), "PODMAN_MACHINE_DOWN");
  assert.ok(Date.now() - started < SWEEP_CALL_TIMEOUT_MS, "the hung listing must end within the sweep bound");
  assert.deepEqual(records.log, []);
  assert.deepEqual(records.live, ["session-a"]);
  assert.notEqual(containers.get("realm-1"), undefined, "a timed-out sweep removes no container");
});

void test("RT-08: a successful reap removes and proves every container before any record is deleted", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-order-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const socketPath = join(dir, "podman.sock");
  const containers = new FakeContainerStore();
  containers.add({ id: "realm-1", labels: { ...REALM_LABELS, "openshell.ai/sandbox-name": "realm-1" }, running: true });
  containers.add({ id: "realm-2", labels: { ...REALM_LABELS, "openshell.ai/sandbox-name": "realm-2" }, running: false });
  containers.add({ id: "foreign-1", labels: { owner: "someone-else" }, running: true });
  const libpod = new FakeLibpod({ store: containers });
  await libpod.start(socketPath);
  t.after(() => libpod.stop());
  const client = new LibpodClient(socketPath);

  const events: string[] = [];
  const recording: SweepClient = {
    listContainersByLabel: async (key: string, value: string) => {
      events.push("list");
      return client.listContainersByLabel(key, value);
    },
    removeContainer: async (id: string, options: { readonly force: boolean }) => {
      events.push(`remove:${id}`);
      await client.removeContainer(id, options);
    },
  };
  const records = recordStore(["session-a", "session-b"], events);

  const result = await reapStartupSelective(destroyAllDeps(recording, records.store));

  assert.deepEqual(result.counts, { adopted: 0, removed: 2, deleted: 2, quarantined: 0 });
  const firstDelete = events.findIndex((event) => event.startsWith("delete:"));
  assert.ok(firstDelete > 0, "the records must be deleted after the removals");
  const beforeDeletes = events.slice(0, firstDelete);
  assert.deepEqual(
    beforeDeletes.filter((event) => event.startsWith("remove:")).sort(),
    ["remove:realm-1", "remove:realm-2"],
  );
  assert.equal(beforeDeletes.at(-1), "list", "the removal proof is the last event before any record is deleted");
  assert.deepEqual(events.slice(firstDelete), ["delete:session-a", "delete:session-b"]);
  assert.notEqual(containers.get("foreign-1"), undefined, "a foreign container is never removed");
});

// A client whose removal takes removalMs on the (mocked) clock and removes the container only when it finishes, as Podman
// does when it waits for a running container to stop. The listing shows what is still present.
function slowRemovalClient(removalMs: number): { readonly client: SweepClient; readonly present: Set<string> } {
  const present = new Set(["realm-slow"]);
  const client: SweepClient = {
    listContainersByLabel: () =>
      Promise.resolve([...present].map((id) => ({ id, labels: { "openshell.ai/sandbox-name": id } }))),
    removeContainer: (id: string) =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          present.delete(id);
          resolve();
        }, removalMs);
      }),
  };
  return { client, present };
}

void test("RT-08: the sweep bound is 30 s, so a removal that outlasts the old 10 s bound is waited for and counted", async (t) => {
  enableMockedTimers(t);
  assert.equal(SWEEP_CALL_TIMEOUT_MS, 30_000);
  const { client, present } = slowRemovalClient(12_000);

  const sweep = removeAllRealmContainers(client);
  const outcome = observe(sweep);
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(outcome.settled(), false, "the sweep must still be waiting for the removal at the old 10 s bound");
  assert.equal(present.size, 1);

  t.mock.timers.tick(2_000);
  assert.equal((await sweep).removed, 1, "the removal finished and the container is counted");
  assert.equal(present.size, 0);
});

void test("RT-08: a removal that outlasts the sweep bound leaves its container listed, and the sweep refuses with REALM_STOPPING", async (t) => {
  enableMockedTimers(t);
  const { client, present } = slowRemovalClient(SWEEP_CALL_TIMEOUT_MS + 1_000);

  const sweep = removeAllRealmContainers(client);
  const outcome = observe(sweep);
  await flush();
  t.mock.timers.tick(SWEEP_CALL_TIMEOUT_MS - 1);
  await flush();
  assert.equal(outcome.settled(), false, "the sweep must not end before the bound");

  t.mock.timers.tick(1);
  await assertCode(sweep, "REALM_STOPPING");
  assert.equal(present.size, 1, "the container survived the bound");
});

void test("temp-sweep maxDepth: files at POLICY_SWEEP_MAX_DEPTH are removed, beyond are kept, walk not truncated", async (t) => {
  const fs = await import("node:fs");
  const { sweepOrphanTempFiles } = await import("../../src/fs/temp-sweep.js");
  const { POLICY_SWEEP_MAX_DEPTH } = await import("../../src/daemon/startup.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-depth-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const aged = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, ".x.realm-tmp-0123456789abcdef");
    fs.writeFileSync(file, "partial");
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, hourAgo, hourAgo);
    return file;
  };
  const atBound = aged(join(root, "a", "b"));
  const beyond = aged(join(root, "a", "b", "c"));
  const result = sweepOrphanTempFiles([root], {
    now: Date.now(), minAgeMs: 60_000, ownerUid: process.getuid?.() ?? 0, audit: () => {},
    maxDepth: POLICY_SWEEP_MAX_DEPTH,
  });
  assert.equal(fs.existsSync(atBound), false);
  assert.equal(fs.existsSync(beyond), true);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.unfinishedRoots, []);
});

void test("temp-sweep excludeDirs: an excluded subtree is not entered, siblings still sweep (F-33)", async (t) => {
  const fs = await import("node:fs");
  const { sweepOrphanTempFiles } = await import("../../src/fs/temp-sweep.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-exclude-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const aged = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, ".x.realm-tmp-0123456789abcdef");
    fs.writeFileSync(file, "partial");
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, hourAgo, hourAgo);
    return file;
  };
  const excluded = join(root, "recorded");
  const inExcluded = aged(excluded);
  const inSibling = aged(join(root, "other"));
  const result = sweepOrphanTempFiles([root], {
    now: Date.now(), minAgeMs: 60_000, ownerUid: process.getuid?.() ?? 0, audit: () => {},
    maxDepth: 2, excludeDirs: [excluded],
  });
  assert.equal(fs.existsSync(inExcluded), true, "the excluded subtree is left to the covering scope");
  assert.equal(fs.existsSync(inSibling), false);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.errors, []);
});

void test("temp-sweep: an excluded directory at maxDepth does not set depthTruncated (F-1)", async (t) => {
  const fs = await import("node:fs");
  const { sweepOrphanTempFiles } = await import("../../src/fs/temp-sweep.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-depth-excluded-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const excluded = join(root, "a", "b", "c");
  fs.mkdirSync(join(excluded, "d"), { recursive: true });
  const result = sweepOrphanTempFiles([root], {
    now: Date.now(), minAgeMs: 60_000, ownerUid: process.getuid?.() ?? 0, audit: () => {},
    maxDepth: 2, excludeDirs: [excluded],
  });
  assert.equal(result.depthTruncated, false, "the excluded subtree is walked by the covering full scope, so it is no depth-truncated residue");
  assert.equal(result.truncated, false);
});

void test("startup maintenanceComplete: bounded ceiling walk reaching its depth bound names the root unfinished (F-2)", async (t) => {
  const fs = await import("node:fs");
  const { performance } = await import("node:perf_hooks");
  const { runStartupMaintenance } = await import("../../src/daemon/startup.js");
  type StartupReport = import("../../src/daemon/startup.js").StartupReport;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-startup-depth-")));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const stateDir = join(base, "state");
  const ceiling = join(base, "ceiling");
  for (const dir of [join(stateDir, "sessions"), join(stateDir, "runtime"), join(stateDir, "audit"), ceiling]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const aged = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, ".x.realm-tmp-0123456789abcdef");
    fs.writeFileSync(file, "partial");
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, hourAgo, hourAgo);
    return file;
  };
  const atBound = aged(join(ceiling, "a", "b"));
  const beyond = aged(join(ceiling, "a", "b", "c", "d"));
  let report: StartupReport | undefined;
  const deps = {
    store: { list: () => [], load: () => null, delete: () => {}, quarantine: () => {} },
    reap: { listCandidates: () => Promise.resolve([]), verdict: () => Promise.resolve({}), remove: () => Promise.resolve(), listSurvivors: () => Promise.resolve([]) },
    hydrate: () => Promise.reject(new Error("no adopted sessions")),
    serve: () => {},
    pending: new Set<string>(),
    policy: { workspaceRoots: [ceiling], startupBudgetMs: 1_000 },
    stateDir,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    budgetMs: 10_000,
    onReport: (value: StartupReport) => { report = value; },
  } as unknown as Parameters<typeof runStartupMaintenance>[0];
  await runStartupMaintenance(deps);
  assert.ok(report);
  assert.equal(report.maintenanceComplete, false, "residue deeper than POLICY_SWEEP_MAX_DEPTH is never walked by any scope without a recorded session, so it must not read as complete (F-2)");
  assert.equal(report.truncated, false);
  assert.deepEqual(report.unfinishedSweepRoots, [ceiling]);
  assert.equal(fs.existsSync(atBound), false);
  assert.equal(fs.existsSync(beyond), true);
});

void test("temp-sweep deadlineAt without monotonicNow still enforces deadlineMs wall budget (F-1)", async (t) => {
  const fs = await import("node:fs");
  const { sweepOrphanTempFiles } = await import("../../src/fs/temp-sweep.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-deadlineat-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const file = join(root, ".x.realm-tmp-0123456789abcdef");
  fs.writeFileSync(file, "partial");
  const hourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, hourAgo, hourAgo);
  const result = sweepOrphanTempFiles([root], {
    now: Date.now(), minAgeMs: 60_000, ownerUid: process.getuid?.() ?? 0, audit: () => {},
    deadlineMs: 0, deadlineAt: Date.now() + 3_600_000,
  });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.unfinishedRoots, [root]);
  assert.equal(fs.existsSync(file), true);
});

void test("temp-sweep F-1: deadlineMs is measured on the caller's monotonic clock, not performance.now", async (t) => {
  const fs = await import("node:fs");
  const { sweepOrphanTempFiles } = await import("../../src/fs/temp-sweep.js");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-sweep-f1-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const file = join(root, ".x.realm-tmp-0123456789abcdef");
  fs.writeFileSync(file, "partial");
  const hourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, hourAgo, hourAgo);
  // Date.now-epoch fake clock advancing 6s per read: deadlineAt is an hour
  // ahead on that epoch, but the 5s deadlineMs budget is spent on it at once.
  let fakeNow = 1_700_000_000_000;
  const result = sweepOrphanTempFiles([root], {
    now: Date.now(), minAgeMs: 60_000, ownerUid: process.getuid?.() ?? 0, audit: () => {},
    deadlineMs: 5_000, deadlineAt: fakeNow + 3_600_000,
    monotonicNow: () => { fakeNow += 6_000; return fakeNow; },
  });
  assert.equal(result.truncated, true);
  assert.equal(fs.existsSync(file), true);
});

void test("startup maintenanceComplete: an unrelated unreadable record does not force completed bounded roots unfinished (F-3)", async (t) => {
  const fs = await import("node:fs");
  const { performance } = await import("node:perf_hooks");
  const { runStartupMaintenance } = await import("../../src/daemon/startup.js");
  type StartupReport = import("../../src/daemon/startup.js").StartupReport;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-startup-unreadable-")));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const stateDir = join(base, "state");
  const ceiling = join(base, "ceiling");
  for (const dir of [join(stateDir, "sessions"), join(stateDir, "runtime"), join(stateDir, "audit"), ceiling]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  let report: StartupReport | undefined;
  const deps = {
    store: { list: () => ["session-bad"], load: () => null, delete: () => {}, quarantine: () => {} },
    reap: { listCandidates: () => Promise.resolve([]), verdict: () => Promise.resolve({}), remove: () => Promise.resolve(), listSurvivors: () => Promise.resolve([]) },
    hydrate: () => Promise.reject(new Error("no adopted sessions")),
    serve: () => {},
    pending: new Set<string>(),
    policy: { workspaceRoots: [ceiling], startupBudgetMs: 1_000 },
    stateDir,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    budgetMs: 10_000,
    onReport: (value: StartupReport) => { report = value; },
  } as unknown as Parameters<typeof runStartupMaintenance>[0];
  await runStartupMaintenance(deps);
  assert.ok(report);
  assert.equal(report.unattributedRecords, 1);
  assert.equal(report.maintenanceComplete, true);
  assert.equal(report.truncated, false);
  assert.deepEqual(report.unfinishedSweepRoots, []);
});
