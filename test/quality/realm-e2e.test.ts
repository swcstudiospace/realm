// Realm e2e harness (QF-001). Harness split: every test below the live gate
// is hermetic — in-process fakes only (a scripted DaemonClient queue, the
// FakeExecutionService, tmpdir state), so it runs in CI always and is green
// or skips cleanly. No container, no daemon, no network, no child process.
// The live leg at the bottom runs only under REALM_LIVE_E2E=1 with Podman 5.x
// and skips with a named reason otherwise, exactly like the existing
// integration suites (PODMAN_MISSING / PODMAN_UNSUPPORTED_VERSION).
//
// Coverage: Omp attach-to-ready (the shared createDaemonAttach path with the
// "verified" retention the Omp extension uses) and the machine
// provision/readiness/cleanup/timeout-fail-closed paths (LifecycleController
// over the fake execution port).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { displayStatus } from "../../src/core/status.js";
import type { DaemonClient, DaemonStatus } from "../../src/daemon/client.js";
import { createDaemonAttach, type RefusalRetention } from "../../src/host/attach.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import type { Policy } from "../../src/contract/validate.js";
import { bindWorkspaceUnderPolicy } from "../../src/fs/root.js";
import { LifecycleController } from "../../src/lifecycle/controller.js";
import { SessionStore } from "../../src/session/store.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { probePodman } from "../support/production-live.js";
import { parsePodmanVersion } from "../../src/runtime/podman-version.js";
import { e2eSkipReason } from "../support/realm-harness-gate.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const STAMP = "2026-01-01T00:00:00.000Z";
const SESSION = "qf001-e2e";
const CLOCK_TIME = "2026-10-21T09:30:00.000Z";

// Live gate: opt-in plus a local `podman --version` probe (no network, no
// socket). Absent prerequisites skip with a named reason; nothing below runs.
const livePodman = await probePodman();
const liveGate = e2eSkipReason({ env: process.env, podman: livePodman });

// The hermetic gate contract, pinned without I/O: the skip names the cause.
void test("harness gate: without the opt-in the live e2e run skips as REALM_LIVE_E2E_SKIP", () => {
  const reason = e2eSkipReason({ env: {}, podman: { kind: "unavailable" } });
  assert.match(String(reason), /REALM_LIVE_E2E_SKIP/);
});

void test("harness gate: with the opt-in a missing binary skips as PODMAN_MISSING", () => {
  const reason = e2eSkipReason({ env: { REALM_LIVE_E2E: "1" }, podman: { kind: "unavailable" } });
  assert.match(String(reason), /PODMAN_MISSING/);
});

void test("harness gate: with the opt-in Podman 4.x skips as PODMAN_UNSUPPORTED_VERSION", () => {
  const reason = e2eSkipReason({
    env: { REALM_LIVE_E2E: "1" },
    podman: { kind: "output", stdout: "podman version 4.9.3\n" },
  });
  assert.match(String(reason), /PODMAN_UNSUPPORTED_VERSION/);
});

void test("harness gate: with the opt-in Podman 5.x lets the live e2e run proceed", () => {
  assert.equal(
    e2eSkipReason({
      env: { REALM_LIVE_E2E: "1" },
      podman: { kind: "output", stdout: "podman version 5.7.1\n" },
    }),
    false,
  );
});

function statusFor(
  root: string,
  over: Partial<{ boundRoot: string | null; sessionId: string }> = {},
): DaemonStatus {
  const snapshot: StateSnapshot = { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "stub", lastTransitionAt: STAMP };
  const base = {
    snapshot,
    display: displayStatus(snapshot),
    mode: "fail-closed" as const,
    sessionId: over.sessionId ?? sessionIdOfWorkspace(root),
  };
  const boundRoot = over.boundRoot === undefined ? root : over.boundRoot;
  return boundRoot === null ? base : { ...base, boundRoot };
}

// A client whose status and up are scripted. close() is counted.
class Stub implements DaemonClient {
  statusCalls = 0;
  upCalls = 0;
  closeCalls = 0;
  constructor(
    private readonly onStatus: () => Promise<DaemonStatus>,
    private readonly onUp: () => Promise<DaemonStatus> = () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
  ) {}
  status(): Promise<DaemonStatus> {
    this.statusCalls += 1;
    return this.onStatus();
  }
  up(): Promise<DaemonStatus> {
    this.upCalls += 1;
    return this.onUp();
  }
  call(): Promise<ToolOutcome> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }
  metrics(): Promise<never> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }
  rollbackPlan(): Promise<never> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }
  rollbackExecute(): Promise<never> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }
  close(): void {
    this.closeCalls += 1;
  }
}

const absent = (): Stub => new Stub(() => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")));
const answering = (root: string): Stub => new Stub(() => Promise.resolve(statusFor(root)));

interface AttachRig {
  readonly dir: string;
  readonly root: string;
  readonly spawns: { count: number };
  readonly queue: Stub[];
  attach: (
    retention: RefusalRetention,
    extra?: { onUp?: (status: DaemonStatus) => void; upBoundMs?: number; pollMs?: number },
  ) => (workspaceRoot: string) => Promise<{ client: DaemonClient; refusal: RealmError | null }>;
}

function attachRig(t: TestContext): AttachRig {
  const dir = mkdtempSync(join(tmpdir(), "realm-qf001-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const root = realpathSync(dir);
  const spawns = { count: 0 };
  const queue: Stub[] = [];
  const connect = (): DaemonClient => {
    return queue.shift() ?? absent();
  };
  return {
    dir,
    root,
    spawns,
    queue,
    attach: (retention, extra = {}) =>
      createDaemonAttach({
        socketPath: join(dir, "control.sock"),
        stateDir: dir,
        connect,
        spawnDaemon: () => {
          spawns.count += 1;
        },
        diagnostics: { write: () => {} },
        upBoundMs: extra.upBoundMs ?? 2_000,
        pollMs: extra.pollMs ?? 2,
        refusalRetention: retention,
        ...(extra.onUp === undefined ? {} : { onUp: extra.onUp }),
      }),
  };
}

const upRefused = (code: ErrorCode): (() => Promise<DaemonStatus>) => () => Promise.reject(makeRealmError(code));

void test("e2e attach-to-ready: a live daemon answers, up reaches active, no refusal, no spawn", async (t) => {
  const r = attachRig(t);
  const reply = statusFor(r.root);
  const seen: DaemonStatus[] = [];
  const client = new Stub(
    () => Promise.resolve(statusFor(r.root)),
    () => Promise.resolve(reply),
  );
  r.queue.push(answering(r.root), client);
  const result = await r.attach("verified", {
    onUp: (status) => {
      seen.push(status);
    },
  })(r.root);
  assert.equal(result.client, client);
  assert.equal(result.refusal, null);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], reply);
  assert.equal(r.spawns.count, 0);
  assert.equal(client.closeCalls, 0);
});

void test("e2e attach refusal: a refused up keeps a verified client with the refusal catalogue code", async (t) => {
  const r = attachRig(t);
  const client = new Stub(() => Promise.resolve(statusFor(r.root)), upRefused("PODMAN_MISSING"));
  r.queue.push(answering(r.root), client);
  let upSeen = 0;
  const result = await r.attach("verified", {
    onUp: () => {
      upSeen += 1;
    },
  })(r.root);
  assert.equal(result.client, client);
  assert.equal(result.refusal?.code, "PODMAN_MISSING");
  assert.equal(client.statusCalls, 1);
  assert.equal(client.closeCalls, 0);
  assert.equal(upSeen, 0, "onUp is not called on a refusal");
});

void test("e2e attach fail-closed: a refusal verified against another root closes the client and rethrows", async (t) => {
  const r = attachRig(t);
  const refusal = makeRealmError("PODMAN_MISSING");
  const other = realpathSync(mkdtempSync(join(tmpdir(), "realm-qf001-other-")));
  t.after(() => {
    rmSync(other, { recursive: true, force: true });
  });
  const client = new Stub(
    () => Promise.resolve(statusFor(other, { sessionId: sessionIdOfWorkspace(other) })),
    () => Promise.reject(refusal),
  );
  r.queue.push(answering(r.root), client);
  await assert.rejects(
    r.attach("verified")(r.root),
    (error: unknown) => error === refusal,
  );
  assert.equal(client.closeCalls, 1, "no call can reach another project on a refused client");
});

void test("e2e attach timeout fail-closed: a daemon that never answers is DAEMON_START_TIMEOUT with one spawn", async (t) => {
  const r = attachRig(t);
  await assert.rejects(
    r.attach("verified", { upBoundMs: 30, pollMs: 5 })(r.root),
    (error: unknown) => error instanceof RealmError && error.code === "DAEMON_START_TIMEOUT",
  );
  assert.equal(r.spawns.count, 1);
});

function policyFor(workspaceRoots: readonly string[]): Policy {
  return {
    mode: "advisory",
    workspaceRoots,
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 10000,
    toolQueueMs: 2000,
  };
}

interface MachineRig {
  readonly workspace: string;
  readonly store: SessionStore;
  readonly exec: FakeExecutionService;
  readonly controller: LifecycleController;
}

function machineRig(t: TestContext, startupBudgetMs?: number): MachineRig {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-qf001-machine-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  const store = new SessionStore(join(base, "state"));
  const exec = new FakeExecutionService();
  const controller = new LifecycleController({
    sessionId: SESSION,
    policy: startupBudgetMs === undefined ? policyFor([workspace]) : { ...policyFor([workspace]), startupBudgetMs },
    pinnedRoot: bindWorkspaceUnderPolicy([workspace], workspace),
    store,
    exec,
    clock: () => new Date(CLOCK_TIME),
  });
  return { workspace, store, exec, controller };
}

void test("e2e provision: create provisions the machine and reaches active with the container stored", async (t) => {
  const { workspace, store, exec, controller } = machineRig(t);

  const snapshot = await controller.create(workspace);

  assert.equal(snapshot.state, "active");
  const container = exec.resources()[0];
  assert.ok(container);
  assert.equal(store.load(SESSION)?.containerId, container.containerId);
  assert.equal(store.load(SESSION)?.state, "active");
  assert.equal(exec.callCount("create"), 1);
  assert.equal(exec.callCount("start"), 1);
});

void test("e2e readiness: probe on the provisioned machine reports active readiness", async (t) => {
  const { workspace, controller } = machineRig(t);
  await controller.create(workspace);

  const ready = await controller.probe();

  assert.equal(ready.state, "active");
  assert.equal(controller.snapshot().state, "active");
});

void test("e2e cleanup: destroy tears down the machine, deletes the record, and destroys the container", async (t) => {
  const { workspace, store, exec, controller } = machineRig(t);
  await controller.create(workspace);
  assert.equal(exec.resources().length, 1);

  const destroyed = await controller.destroy();

  assert.equal(destroyed.state, "unbound");
  assert.equal(store.load(SESSION), null);
  assert.equal(exec.resources().length, 0);
  assert.equal(exec.callCount("destroy"), 1);
});

void test("e2e timeout fail-closed: a create past the startup budget is STARTUP_BUDGET_EXCEEDED with no start", async (t) => {
  const { workspace, store, exec, controller } = machineRig(t, 50);
  exec.setDelay("create", 500);

  const snapshot = await controller.create(workspace);

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "STARTUP_BUDGET_EXCEEDED");
  assert.equal(store.load(SESSION)?.containerId, null);
  assert.equal(exec.callCount("start"), 0, "no start runs after the budget expires");
});

void test("live e2e: attach-to-ready prerequisites resolve end-to-end", { skip: liveGate }, async () => {
  const recheck = e2eSkipReason({ env: process.env, podman: await probePodman() });
  assert.equal(recheck, false, "the live run re-checks its gate fail-closed before touching anything");
  assert.equal(livePodman.kind, "output", "the gate ran with a successful podman probe");
  const parsed = parsePodmanVersion(livePodman.stdout);
  if (!parsed.ok) {
    assert.fail("podman --version output parses");
  }
  assert.ok(
    parsed.major >= 5,
    `Podman 5.x or newer provisions machines, found ${parsed.version}`,
  );
  const cli = new URL("../../src/cli/main.ts", import.meta.url);
  assert.ok(existsSync(cli), "the built CLI entry the live run drives exists");
});
