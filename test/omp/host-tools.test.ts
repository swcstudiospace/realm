import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import type { PolicyMode } from "../../src/contract/validate.js";
import { displayStatus } from "../../src/core/status.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import type { DaemonClient, DaemonStatus } from "../../src/daemon/client.js";
import { HOST_TOOL_SET_BUDGET_MS, hostToolSetOf, setHostMode } from "../../src/omp/host-tools.js";
import {
  registerRealmPlugin,
  type OmpExtensionApi,
  type OmpSessionContext,
  type OmpStatusUi,
} from "../../src/omp/plugin.js";
import type { HostToolDefinition } from "../../src/omp/tools.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

// Regression proofs for the host tool set (OMPX-03, OMPX-04) and the plugin paths that drive it. The first test bounds a host
// setter that never settles; the second routes a status write that throws to the notice surface.

const CLOCK_ISO = "2026-10-21T09:30:00.000Z";
// No gated Realm tool is listed: these tests drive the setter, not the gating.
const REGISTERED: readonly string[] = ["bash", "glob", "kb_search", "list", "read", "status", "web_search", "write"];
// The fail-closed set: bash, the read-only built-ins that are registered, and the Realm tools.
const FAIL_CLOSED_TOOLS: readonly string[] = ["bash", "glob", "kb_search", "list", "read", "status", "write"];
const ACTIVE_SNAPSHOT: StateSnapshot = { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "container running", lastTransitionAt: CLOCK_ISO };
const UNBOUND_SNAPSHOT: StateSnapshot = { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "unbound", reason: "no workspace", lastTransitionAt: CLOCK_ISO };
const STATUS_WRITE_FAILED = "realm status update failed: unexpected error";

// Yields one turn of the event loop. No wall-clock wait: every chain under test settles on promises.
function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

void test("a host tool setter that never settles fails its change at the budget and does not poison the next change", { timeout: 10_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let active: string[] = [...REGISTERED];
  let setterCalls = 0;
  const pi = {
    getAllTools: (): { name: string }[] => REGISTERED.map((name) => ({ name })),
    getActiveTools: (): string[] => [...active],
    setActiveTools: (names: string[]): Promise<void> => {
      setterCalls += 1;
      if (setterCalls === 1) {
        return new Promise<void>(() => undefined);
      }
      active = [...names];
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);

  let settled = false;
  const first = setHostMode(tools, "fail-closed", () => true).finally(() => {
    settled = true;
  });
  await yieldTurn();
  assert.equal(setterCalls, 1);

  t.mock.timers.tick(HOST_TOOL_SET_BUDGET_MS - 1);
  await yieldTurn();
  assert.equal(settled, false);

  t.mock.timers.tick(1);
  await assert.rejects(first, (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT");
  assert.equal(tools.inFlight, 0);

  await setHostMode(tools, "fail-closed", () => true);
  assert.equal(setterCalls, 2);
  assert.deepEqual([...active].sort(), [...FAIL_CLOSED_TOOLS].sort());
});

void test("a host tool setter that applies after its budget keeps the removal record in step with the host", { timeout: 10_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let active: string[] = [...REGISTERED];
  let setterCalls = 0;
  const late: { release: (() => void) | undefined } = { release: undefined };
  const pi = {
    getAllTools: (): { name: string }[] => REGISTERED.map((name) => ({ name })),
    getActiveTools: (): string[] => [...active],
    setActiveTools: (names: string[]): Promise<void> => {
      setterCalls += 1;
      if (setterCalls === 1) {
        return new Promise<void>((resolve) => {
          late.release = () => {
            active = [...names];
            resolve();
          };
        });
      }
      active = [...names];
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);

  const first = setHostMode(tools, "fail-closed", () => true);
  await yieldTurn();
  t.mock.timers.tick(HOST_TOOL_SET_BUDGET_MS);
  await assert.rejects(first, (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT");

  // The host applies the fail-closed set after the budget has already expired.
  late.release?.();
  await yieldTurn();
  assert.deepEqual([...tools.removed].sort(), ["web_search"]);

  await setHostMode(tools, "advisory", () => true);
  assert.ok(active.includes("web_search"), "the advisory change restores the tool the late setter removed");
});

// A status UI whose writes can be made to throw. A refused write is still recorded as an attempt.
class StatusWriteUi implements OmpStatusUi {
  failing = false;
  readonly attempts: string[] = [];
  readonly notifications: string[] = [];
  noticesFail = false;

  setWidget(_key: string, text: string | string[]): void {
    this.attempts.push(Array.isArray(text) ? text.join("\n") : text);
    if (this.failing) {
      throw new Error("status write refused");
    }
  }

  notify(message: string): void {
    if (this.noticesFail) {
      throw new Error("notice surface unavailable");
    }
    this.notifications.push(message);
  }
}

// A session context whose interval is recorded, so a test fires one repaint tick by hand.
class PollingCtx implements OmpSessionContext {
  readonly intervals: Array<() => void> = [];
  private sequence = 0;

  constructor(
    readonly ui: OmpStatusUi,
    readonly cwd: string,
  ) {}

  setTimeout(): unknown {
    this.sequence += 1;
    return this.sequence;
  }

  setInterval(callback: () => void): unknown {
    this.intervals.push(callback);
    return this.intervals.length;
  }

  clearTimer(): void {
    // Nothing runs on a timer here, so clearing has no effect.
  }
}

// A daemon that reports whatever snapshot and mode the test sets.
class StatusDaemon implements DaemonClient {
  snapshot: StateSnapshot = ACTIVE_SNAPSHOT;
  mode: PolicyMode = "fail-closed";

  status(): Promise<DaemonStatus> {
    return Promise.resolve(this.value());
  }

  up(): Promise<DaemonStatus> {
    return this.status();
  }

  call(): Promise<never> {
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
    // Nothing is held open.
  }

  private value(): DaemonStatus {
    return { snapshot: this.snapshot, display: displayStatus(this.snapshot), mode: this.mode, sessionId: "p0123456789ab" };
  }
}

// A host whose tool set is the registered names, with a working setter.
class HostPi implements OmpExtensionApi {
  startHandler: ((event: unknown, ctx: OmpSessionContext) => void) | null = null;
  active: string[] = [...REGISTERED];
  private readonly registered = new Set<string>(REGISTERED);

  on(event: string, handler: unknown): void {
    if (event === "session_start") {
      this.startHandler = handler as (event: unknown, ctx: OmpSessionContext) => void;
    }
  }

  registerCommand(): void {
    // The retry command is not exercised here.
  }

  registerTool(tool: HostToolDefinition): void {
    this.registered.add(tool.name);
  }

  getAllTools(): { name: string }[] {
    return [...this.registered].map((name) => ({ name }));
  }

  getActiveTools(): string[] {
    return [...this.active];
  }

  setActiveTools(names: string[]): Promise<void> {
    this.active = [...names];
    return Promise.resolve();
  }
}

function startSession(pi: HostPi, ctx: OmpSessionContext): void {
  const start = pi.startHandler;
  if (start === null) {
    throw new Error("the plugin registered no session_start handler");
  }
  start(null, ctx);
}

void test("a status write that throws during attach is surfaced as a notice, not an unhandled rejection", async () => {
  const ui = new StatusWriteUi();
  ui.failing = true;
  const pi = new HostPi();
  registerRealmPlugin(pi, { attachDaemon: () => Promise.resolve({ client: new StatusDaemon(), refusal: null }) });

  startSession(pi, new PollingCtx(ui, "/ws"));
  await yieldTurn();

  assert.equal(ui.attempts.length, 1);
  assert.deepEqual(ui.notifications, [STATUS_WRITE_FAILED]);
});

void test("a status write that throws during a repaint tick is surfaced as a notice, not an unhandled rejection", async () => {
  const ui = new StatusWriteUi();
  const daemon = new StatusDaemon();
  const ctx = new PollingCtx(ui, "/ws");
  const pi = new HostPi();
  registerRealmPlugin(pi, { attachDaemon: () => Promise.resolve({ client: daemon, refusal: null }) });

  startSession(pi, ctx);
  await yieldTurn();
  assert.deepEqual(ui.notifications, []);

  // The daemon now reports a different state, so the repaint must write the status item, and that write throws.
  daemon.snapshot = UNBOUND_SNAPSHOT;
  ui.failing = true;
  const before = ui.attempts.length;
  const [poll] = ctx.intervals;
  if (poll === undefined) {
    throw new Error("the plugin armed no repaint poll");
  }
  poll();
  await yieldTurn();

  assert.equal(ui.attempts.length, before + 1);
  assert.deepEqual(ui.notifications, [STATUS_WRITE_FAILED]);
});

void test("a notice that itself throws is written to stderr, not an unhandled rejection", async (t: TestContext) => {
  const ui = new StatusWriteUi();
  ui.failing = true;
  ui.noticesFail = true;
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => {
    written.push(chunk);
    return true;
  });
  const pi = new HostPi();
  registerRealmPlugin(pi, { attachDaemon: () => Promise.resolve({ client: new StatusDaemon(), refusal: null }) });

  startSession(pi, new PollingCtx(ui, "/ws"));
  await yieldTurn();

  assert.deepEqual(written, ["realm status update failed and its notice could not be shown: unexpected error\n"]);
});

void test("a late setter that rejects does not erase a newer removal record", { timeout: 10_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let active: string[] = [...REGISTERED];
  let registered: string[] = [...REGISTERED];
  let setterCalls = 0;
  const late: { reject: ((reason: unknown) => void) | undefined } = { reject: undefined };
  const pi = {
    getAllTools: (): { name: string }[] => registered.map((name) => ({ name })),
    getActiveTools: (): string[] => [...active],
    setActiveTools: (names: string[]): Promise<void> => {
      setterCalls += 1;
      if (setterCalls === 1) {
        return new Promise<void>((_resolve, reject) => {
          late.reject = reject;
        });
      }
      active = [...names];
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);

  const first = setHostMode(tools, "fail-closed", () => true);
  await yieldTurn();
  t.mock.timers.tick(HOST_TOOL_SET_BUDGET_MS);
  await assert.rejects(first, (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT");

  // An MCP tool appears while the first setter is still pending; a second change removes it.
  registered = [...REGISTERED, "mcp_tool"];
  active = [...active, "mcp_tool"];
  await setHostMode(tools, "fail-closed", () => true);
  assert.ok(tools.removed.includes("mcp_tool"));

  // The first setter now fails. Its read-back must not drop the newer removal.
  late.reject?.(new Error("late failure"));
  await yieldTurn();
  assert.ok(tools.removed.includes("mcp_tool"), "the older setter must not erase the newer removal");

  await setHostMode(tools, "advisory", () => true);
  assert.ok(active.includes("mcp_tool"), "the advisory change restores the tool the newer change removed");
});
// ---- O1 (revised) + O2: cause discipline and bounded settle ----------------------
// Only a setter timeout carries a catalogue code (TOOL_TIMEOUT); queue-full and pure
// readback mismatches stay bare POLICY_DENIED with no causeCode.
void test("queue-full refusals stay bare POLICY_DENIED with no cause", async () => {
  const pi = {
    getAllTools: (): { name: string }[] => REGISTERED.map((name) => ({ name })),
    getActiveTools: (): string[] => [...FAIL_CLOSED_TOOLS],
    setActiveTools: (): Promise<void> => Promise.resolve(),
  };
  const tools = hostToolSetOf(pi);
  const first = setHostMode(tools, "fail-closed", () => true);
  const second = setHostMode(tools, "fail-closed", () => true);
  await assert.rejects(
    setHostMode(tools, "fail-closed", () => true),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED" && error.causeCode === undefined,
  );
  await Promise.all([first, second]);
});

void test("a pure readback mismatch stays bare POLICY_DENIED with no cause", async () => {
  const applied: string[][] = [];
  const pi = {
    getAllTools: (): { name: string }[] => REGISTERED.map((name) => ({ name })),
    getActiveTools: (): string[] => [...REGISTERED],
    setActiveTools: (names: string[]): Promise<void> => {
      applied.push([...names]);
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);
  await assert.rejects(
    setHostMode(tools, "fail-closed", () => true),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED" && error.causeCode === undefined,
  );
  assert.equal(applied.length, 1, "the setter ran once, then the settle re-read and still failed closed");
});

void test("settle absorbs a host that shows the set one read late, and a persistent mismatch still fails closed", async () => {
  let reads = 0;
  let active: string[] = [...REGISTERED];
  let apply = true;
  const pi = {
    getAllTools: (): { name: string }[] => REGISTERED.map((name) => ({ name })),
    getActiveTools: (): string[] => {
      reads += 1;
      // The host applies the setter at once, but its listing lags: the plan, the pre-check,
      // the first read-back and the first mismatch check still show the old set.
      return reads <= 4 ? [...REGISTERED] : [...active];
    },
    setActiveTools: (names: string[]): Promise<void> => {
      if (apply) {
        active = [...names];
      }
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);
  await setHostMode(tools, "fail-closed", () => true);
  assert.deepEqual([...active].sort(), [...FAIL_CLOSED_TOOLS].sort(), "the settle re-read sees the applied set");

  apply = false;
  active = [...REGISTERED];
  await assert.rejects(
    setHostMode(tools, "fail-closed", () => true),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED" && error.causeCode === undefined,
  );
});

void test("a tool Omp adds or withholds on its own account is not a difference, while any other extra still fails closed", async () => {
  let extra = "report_issue";
  let active: string[] = [...REGISTERED];
  const pi = {
    getAllTools: (): { name: string }[] => [...REGISTERED, "report_issue", "eval"].map((name) => ({ name })),
    getActiveTools: (): string[] => [...active],
    setActiveTools: (names: string[]): Promise<void> => {
      active = [...names, extra];
      return Promise.resolve();
    },
  };
  const tools = hostToolSetOf(pi);

  await setHostMode(tools, "fail-closed", () => true);
  assert.deepEqual([...active].sort(), [...FAIL_CLOSED_TOOLS, "report_issue"].sort());

  extra = "eval";
  active = [...REGISTERED];
  await assert.rejects(
    setHostMode(tools, "fail-closed", () => true),
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
  );
});
