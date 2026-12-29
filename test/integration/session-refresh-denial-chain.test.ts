// U6 hermetic denial chain, extended by the probe link: the gateway-delete
// path now reaches the refresh verdict. Two induction shapes at the exec
// layer: a gateway identity-denial stderr (the exact literals the gateway
// emits when it no longer holds a sandbox identity), and a container libpod
// no longer reports (inspect null), where the production probe asks the
// gateway's own sandbox list on the failure path only. A listing that answers
// absent — or that cannot be read at all — throws the denial class; a listing
// that still names the sandbox keeps today's unhealthy result. Every boundary
// past the scripting is the production module: probe,
// controller.enterError/denialCause, refreshInputOfSnapshot, classify.
// No Podman, no gateway, no daemon runs.
//
// What this proves (and nothing more):
//   denial stderr -> isIdentityDenial -> REALM_NOT_ACTIVE with the shared
//   IDENTITY_DENIED cause -> controller.enterError keeps the code as the
//   reason and records the cause epoch-keyed -> denialCause ->
//   refreshInputOfSnapshot -> classify == "refresh";
//   and, for the gateway-delete shape,
//   inspect null -> gateway list absent/unknown -> the same denial throw ->
//   the same refresh verdict, while inspect null -> gateway list present ->
//   "unhealthy" -> "probe failed" -> transient.
//   That pins the shared-literal contract across the modules that carry it
//   (it is not in the error catalogue, so a rename in any one of them would
//   silently break the chain).
// What this does NOT prove: a live swap. The swap itself (generation+1,
// container replacement) is covered by the controller refresh tests; these
// pins cover the dispatch inputs that admit or refuse it. A causeless probe
// failure still resolves to "transient" (pinned below: unknown signals never
// destroy). A bare "unhealthy" probe result with no gateway signal still
// records "probe failed" with no denial and routes transient (pinned below as
// the result-level fail-safe); the production probe no longer returns that
// shape for a deleted sandbox — it asks the gateway and throws the denial
// class instead (pinned below).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../../src/contract/validate.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import type { CreateRequest, ExecutionService, ProbeResult } from "../../src/core/ports.js";
import {
  refreshInputOfSnapshot,
  refreshInputOfThrown,
} from "../../src/daemon/sessions.js";
import { bindWorkspaceUnderPolicy } from "../../src/fs/root.js";
import { LifecycleController } from "../../src/lifecycle/controller.js";
import {
  classifyProbeFailure,
  IDENTITY_DENIED,
} from "../../src/lifecycle/refresh-classify.js";
import { AgentOsSupervisor } from "../../src/runtime/agentos.js";
import { LibpodClient } from "../../src/runtime/libpod-client.js";
import {
  realmSandboxName,
  type OpenShellRunner,
  type OpenShellRunOutcome,
  writePolicyDocument,
} from "../../src/runtime/openshell.js";
import {
  IDENTITY_DENIED_CAUSE,
  SessionExecution,
  isIdentityDenial,
} from "../../src/runtime/session-execution.js";
import { SessionStore } from "../../src/session/store.js";
import { FakeAgentOsDriver } from "../support/fake-agentos.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { FakeContainerStore, FakeLibpod } from "../support/fake-libpod.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const AT = "2026-12-06T12:00:00.000Z";

function errorSnapshot(reason: string): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "error", reason, lastTransitionAt: AT };
}

void test("hermetic denial chain: gateway unknown_identity stderr reaches the refresh verdict", () => {
  // The gateway's own refusal shape, as session-execution matches it.
  assert.equal(isIdentityDenial("sandbox exec failed: unknown_identity"), true);
  assert.equal(isIdentityDenial("sandbox-removed: identity not held"), true);
  assert.equal(isIdentityDenial("workload mentioned identity but ran fine"), false);
  assert.equal(isIdentityDenial(undefined), false);

  // The exec layer maps the class to the not-run bucket with the denial cause.
  const thrown = makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE);
  assert.equal(thrown.causeCode, IDENTITY_DENIED);

  // The dispatch builder reads the cause (not the code) and the classifier
  // admits the swap. This is the whole chain the live path must one day feed.
  const input = refreshInputOfThrown(thrown);
  assert.equal(input.denialCode, IDENTITY_DENIED);
  assert.equal(input.gatewayAnswers, true);
  assert.equal(classifyProbeFailure(input), "refresh");
});

void test("hermetic fail-safe: production-shaped probe snapshots never resolve to refresh", () => {
  // Every reason the production probe emits without a recorded denial cause:
  // a dead runner, a lost gateway, a refused exec, an unhealthy container.
  // Each must route to reattach-or-nothing, never to a container swap: only
  // a denial arriving alongside the snapshot admits a refresh.
  for (const reason of ["probe failed", "AGENTOS_CRASH_LOOP", "OPENSHELL_GATEWAY_LOST", "REALM_NOT_ACTIVE"]) {
    const verdict = classifyProbeFailure(refreshInputOfSnapshot(errorSnapshot(reason)));
    assert.notEqual(verdict, "refresh", `production reason ${reason} must never swap`);
  }
});

void test("hermetic routing: a listed sandbox with a dead runner stays hydrate", () => {
  assert.equal(
    classifyProbeFailure({ probeOutcome: "unhealthy", gatewayAnswers: true, sandboxListed: true }),
    "hydrate",
  );
});

function arrangeController(t: TestContext): {
  readonly controller: LifecycleController;
  readonly exec: FakeExecutionService;
  readonly store: SessionStore;
  readonly workspace: string;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-denial-chain-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  const policy: Policy = {
    mode: "advisory",
    workspaceRoots: [workspace],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 10000,
    toolQueueMs: 2000,
  };
  const exec = new FakeExecutionService();
  const store = new SessionStore(join(base, "state"));
  const controller = new LifecycleController({
    sessionId: "denial-chain",
    policy,
    store,
    exec,
    clock: () => new Date(AT),
    pinnedRoot: bindWorkspaceUnderPolicy([workspace], workspace),
  });
  return { controller, exec, store, workspace };
}

void test("cause through dispatch: a denial-carrying probe failure reaches the refresh verdict", async (t) => {
  const { controller, exec, workspace } = arrangeController(t);
  await controller.create(workspace);
  exec.failNext("probe", makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE));

  const snapshot = await controller.probe();

  // The production shape: the reason stays the error code while the recorded
  // cause travels alongside it into the dispatch input.
  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "REALM_NOT_ACTIVE");
  assert.equal(controller.denialCause(), IDENTITY_DENIED);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: true, denialCode: IDENTITY_DENIED });
  assert.equal(classifyProbeFailure(input), "refresh");
});

void test("dispatch regression: a causeless probe failure still routes transient, never refresh", async (t) => {
  const { controller, exec, workspace } = arrangeController(t);
  await controller.create(workspace);
  exec.failNext("probe", makeRealmError("AGENTOS_CRASH_LOOP"));

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "AGENTOS_CRASH_LOOP");
  assert.equal(controller.denialCause(), null);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: null, denialCode: "AGENTOS_CRASH_LOOP" });
  assert.equal(classifyProbeFailure(input), "transient");
  assert.equal(classifyProbeFailure(refreshInputOfThrown(makeRealmError("AGENTOS_CRASH_LOOP"))), "transient");
});

void test("live induction shape: a bare unhealthy probe result with no denial still routes transient, never refresh", async (t) => {
  // The result-level fail-safe: whatever a probe result carries, a bare
  // "unhealthy" with no gateway signal never admits a swap. The production
  // probe no longer returns this shape for a deleted sandbox — it asks the
  // gateway and throws the denial class instead (pinned by the probe-link
  // tests below) — but a result that carries no denial must still resolve
  // transient here, exactly as the 2026-12-06 live induction observed.
  const { controller, exec, store, workspace } = arrangeController(t);
  await controller.create(workspace);
  const containerId = store.load("denial-chain")?.containerId;
  assert.ok(containerId);
  exec.setHealth(containerId, "unhealthy");

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "probe failed");
  assert.equal(controller.denialCause(), null);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: "unhealthy", gatewayAnswers: null, denialCode: null });
  assert.equal(classifyProbeFailure(input), "transient");
});

// The probe link: setup legs (create/start) behave exactly as the reference
// fake, while probe runs the production SessionExecution over a containerless
// libpod server with a scripted gateway list. Only the probe leg is
// production; the fake legs merely establish active state, as in every other
// controller test here.
class ProbeLinkExec implements ExecutionService {
  constructor(
    private readonly fake: FakeExecutionService,
    private readonly real: SessionExecution,
  ) {}
  create(request: CreateRequest): Promise<{ readonly containerId: string }> {
    return this.fake.create(request);
  }
  start(containerId: string, sandbox: string): Promise<void> {
    return this.fake.start(containerId, sandbox);
  }
  probe(containerId: string, sandbox: string): Promise<ProbeResult> {
    return this.real.probe(containerId, sandbox);
  }
  stop(containerId: string, sandbox: string): Promise<void> {
    return this.fake.stop(containerId, sandbox);
  }
  destroy(containerId: string, sandbox: string): Promise<void> {
    return this.fake.destroy(containerId, sandbox);
  }
}

// A controller at active whose probe is the production SessionExecution over
// a containerless libpod server (every inspect answers absent, the
// gateway-delete shape at the engine layer) with the gateway list leg
// scripted by listAnswer. listCalls records every gateway list run.
async function arrangeProbeLink(
  t: TestContext,
  listAnswer: () => Promise<OpenShellRunOutcome>,
): Promise<{
  readonly controller: LifecycleController;
  readonly sandbox: string;
  readonly listCalls: readonly (readonly string[])[];
}> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-probe-link-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  const policy: Policy = {
    mode: "advisory",
    workspaceRoots: [workspace],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 10000,
    toolQueueMs: 2000,
  };
  const sessionId = "probe-link";
  const sandbox = realmSandboxName(sessionId);
  const server = new FakeLibpod({ store: new FakeContainerStore(), rootless: true });
  const socketPath = join(base, "podman.sock");
  await server.start(socketPath);
  t.after(() => server.stop());
  const listCalls: (readonly string[])[] = [];
  const runner: OpenShellRunner = (argv) => {
    if (argv[2] === "list") {
      listCalls.push([...argv]);
      return listAnswer();
    }
    throw new Error(`probe-link runner saw a non-list run: ${argv.join(" ")}`);
  };
  const real = new SessionExecution({
    libpod: new LibpodClient(socketPath),
    runner,
    agentosFor: (id) =>
      new AgentOsSupervisor({
        driver: new FakeAgentOsDriver(runner),
        sessionId: id,
        callTimeoutMs: 1000,
        random: () => 0,
        sleep: () => Promise.resolve(),
        now: () => 0,
      }),
    config: { image: "probe-link-image", stateDir: join(base, "exec-state") },
    secretRoot: join(base, "secrets"),
    sandboxStateRoot: join(base, "sandboxes"),
    egressAllow: [],
  });
  const controller = new LifecycleController({
    sessionId,
    policy,
    store: new SessionStore(join(base, "state")),
    exec: new ProbeLinkExec(new FakeExecutionService(), real),
    clock: () => new Date(AT),
    pinnedRoot: bindWorkspaceUnderPolicy([workspace], workspace),
  });
  await controller.create(workspace);
  return { controller, sandbox, listCalls };
}

void test("probe link: a gone container the gateway no longer lists throws the denial and reaches refresh", async (t) => {
  const { controller, listCalls } = await arrangeProbeLink(t, () =>
    Promise.resolve({ exitCode: 0, stdout: "realm-some-other-sandbox\n", stderr: "" }),
  );

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "REALM_NOT_ACTIVE");
  assert.equal(controller.denialCause(), IDENTITY_DENIED);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: true, denialCode: IDENTITY_DENIED });
  assert.equal(classifyProbeFailure(input), "refresh");
  assert.deepEqual(listCalls, [["openshell", "sandbox", "list", "--names"]]);
});

void test("probe link: an unreadable gateway listing reads as a denied identity and reaches refresh", async (t) => {
  const { controller } = await arrangeProbeLink(t, () => Promise.reject(new Error("spawn openshell ENOENT")));

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "REALM_NOT_ACTIVE");
  assert.equal(controller.denialCause(), IDENTITY_DENIED);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: true, denialCode: IDENTITY_DENIED });
  assert.equal(classifyProbeFailure(input), "refresh");
});

void test("probe link: a gone container the gateway still lists stays unhealthy and routes transient, never refresh", async (t) => {
  const { controller, sandbox } = await arrangeProbeLink(t, () =>
    Promise.resolve({ exitCode: 0, stdout: `${sandbox}\n`, stderr: "" }),
  );

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "probe failed");
  assert.equal(controller.denialCause(), null);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: "unhealthy", gatewayAnswers: null, denialCode: null });
  assert.equal(classifyProbeFailure(input), "transient");
});

// The supervisor link: like the probe link, but libpod reports the session's container running, so the production
// probe reaches the AgentOS supervisor check — the layer above the landed probe link. The supervisor's driver answers
// liveness from a flag and the sandbox identity from a script, so the classification a live gateway-delete shape feeds
// it is pinned end to end: the throw through enterError into the refresh dispatch input.
class SupervisorIdentityDriver extends FakeAgentOsDriver {
  identityChecks = 0;
  readonly seenSandbox: string[] = [];
  constructor(private identity: boolean | null) {
    super();
  }
  gatewayHoldsSandbox(sandbox: string): Promise<boolean | null> {
    this.identityChecks += 1;
    this.seenSandbox.push(sandbox);
    return Promise.resolve(this.identity);
  }
}

// A probe exec that reports the created container as running in the libpod server, so the production probe reaches the
// supervisor check instead of the containerless gateway-list path. Create runs through the reference fake (and reports
// the container running first); start and probe are the production SessionExecution, so the supervisor the probe checks
// is the one the production start started.
class SupervisorLinkExec extends ProbeLinkExec {
  constructor(
    fake: FakeExecutionService,
    private readonly session: SessionExecution,
    private readonly serverStore: FakeContainerStore,
  ) {
    super(fake, session);
  }
  override async create(request: CreateRequest): Promise<{ readonly containerId: string }> {
    const created = await super.create(request);
    this.serverStore.add({ id: created.containerId, labels: {}, running: true });
    return created;
  }
  override async start(containerId: string, sandbox: string): Promise<void> {
    return this.session.start(containerId, sandbox);
  }
}

// A controller at active whose probe is the production SessionExecution over a libpod server that reports the session's
// container running, with the supervisor's driver scripted for liveness and identity. The create leg establishes active
// state (and starts the supervisor through the production start); each test then crashes the driver or probes healthy.
async function arrangeSupervisorLink(
  t: TestContext,
  identity: boolean | null,
): Promise<{
  readonly controller: LifecycleController;
  readonly driver: SupervisorIdentityDriver;
  readonly sandbox: string;
}> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-supervisor-link-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  mkdirSync(workspace);
  const policy: Policy = {
    mode: "advisory",
    workspaceRoots: [workspace],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 10000,
    toolQueueMs: 2000,
  };
  const sessionId = "supervisor-link";
  const sandbox = realmSandboxName(sessionId);
  const serverStore = new FakeContainerStore();
  const server = new FakeLibpod({ store: serverStore, rootless: true });
  const socketPath = join(base, "podman.sock");
  await server.start(socketPath);
  t.after(() => server.stop());
  const driver = new SupervisorIdentityDriver(identity);
  let supervisor: AgentOsSupervisor | null = null;
  const real = new SessionExecution({
    libpod: new LibpodClient(socketPath),
    runner: () => {
      throw new Error("supervisor-link runner saw a run while the supervisor check owns the verdict");
    },
    agentosFor: (id) =>
      (supervisor ??= new AgentOsSupervisor({
        driver,
        sessionId: id,
        callTimeoutMs: 1000,
        random: () => 0,
        sleep: () => Promise.resolve(),
        now: () => 0,
      })),
    config: { image: "supervisor-link-image", stateDir: join(base, "exec-state") },
    secretRoot: join(base, "secrets"),
    sandboxStateRoot: join(base, "sandboxes"),
    egressAllow: [],
  });
  const controller = new LifecycleController({
    sessionId,
    policy,
    store: new SessionStore(join(base, "state")),
    exec: new SupervisorLinkExec(new FakeExecutionService(), real, serverStore),
    clock: () => new Date(AT),
    pinnedRoot: bindWorkspaceUnderPolicy([workspace], workspace),
  });
  // The faked create writes no policy document, which the production start and probe require.
  writePolicyDocument(join(base, "exec-state"), sessionId, [], "/usr/bin/agent");
  await controller.create(workspace);
  return { controller, driver, sandbox };
}

void test("supervisor link: a check failure the gateway no longer lists carries the denial into the refresh verdict", async (t) => {
  const { controller, driver, sandbox } = await arrangeSupervisorLink(t, false);
  driver.crash();

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "AGENTOS_CRASH_LOOP");
  assert.equal(controller.denialCause(), IDENTITY_DENIED);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: true, denialCode: IDENTITY_DENIED });
  assert.equal(classifyProbeFailure(input), "refresh");
  assert.deepEqual(driver.seenSandbox, [sandbox], "the consult names the session's sandbox");
  assert.equal(driver.identityChecks, 1, "the failure path consults the sandbox identity once");
});

void test("supervisor link: a check failure the gateway still lists stays causeless and routes transient", async (t) => {
  const { controller, driver } = await arrangeSupervisorLink(t, true);
  driver.crash();

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.reason, "AGENTOS_CRASH_LOOP");
  assert.equal(controller.denialCause(), null);
  const input = refreshInputOfSnapshot(snapshot, controller.denialCause());
  assert.deepEqual(input, { probeOutcome: null, gatewayAnswers: null, denialCode: "AGENTOS_CRASH_LOOP" });
  assert.equal(classifyProbeFailure(input), "transient");
  assert.equal(driver.identityChecks, 1, "the failure path still consults, and the listing keeps today's shape");
});

void test("supervisor link: a healthy supervisor check performs no identity consult", async (t) => {
  // The consult would answer dead, and the check still passes without asking: the signal is failure-path only.
  const { controller, driver } = await arrangeSupervisorLink(t, false);

  const snapshot = await controller.probe();

  assert.equal(snapshot.state, "active");
  assert.equal(controller.denialCause(), null);
  assert.equal(driver.identityChecks, 0, "a healthy check never consults the sandbox identity");
});
