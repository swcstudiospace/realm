// Phase 64 U3: the boot driver forwards the caller's correlation id to the
// daemon client unchanged. The daemon client is a stub that records the
// context; attach and the status readback run the real driver.

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRealmError } from "../../src/core/errors.js";
import type { DaemonClient, DaemonStatus } from "../../src/daemon/client.js";
import { displayStatus } from "../../src/core/status.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { createBootDriver } from "../../src/host/boot-driver.js";
import { resolveBoot } from "../../src/host/boot.js";
import { defaultManifestFor } from "../../src/host/manifest.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import type { MetricsSnapshot } from "../../src/observe/metrics.js";
import { FakeTimers, RecordingSink } from "../support/fake-host-daemon.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const ROOT = "/ws/a";

class RecordingClient implements DaemonClient {
  readonly calls: { readonly tool: unknown; readonly context?: { readonly correlationId?: string } }[] = [];

  constructor(private readonly statusValue: DaemonStatus) {}

  status(): Promise<DaemonStatus> {
    return Promise.resolve(this.statusValue);
  }

  up(): Promise<DaemonStatus> {
    return Promise.resolve(this.statusValue);
  }

  call(tool: unknown, context?: { readonly correlationId?: string }): Promise<ToolOutcome> {
    this.calls.push({ tool, ...(context === undefined ? {} : { context }) });
    return Promise.resolve({ outcome: "done", tool: "status", value: { snapshot: this.statusValue.snapshot, display: this.statusValue.display } });
  }

  metrics(): Promise<MetricsSnapshot> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }

  rollbackPlan(): Promise<never> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }

  rollbackExecute(): Promise<never> {
    return Promise.reject(makeRealmError("REALM_NOT_ACTIVE"));
  }

  close(): void {}
}

async function startedDriver(client: RecordingClient) {
  const timers = new FakeTimers();
  const sink = new RecordingSink();
  const boot = resolveBoot({
    ...defaultManifestFor("claude", "1.0.0"),
    boot: { startupBudgetMs: 25, reattach: { enabled: false } },
  });
  const driver = createBootDriver(
    {
      attachDaemon: () => Promise.resolve({ client, refusal: null }),
      now: timers.now,
      random: timers.random,
      timers,
      sink,
    },
    boot,
  );
  await driver.start(ROOT);
  assert.equal(driver.outcome().kind, "ready");
  return driver;
}

function statusOf(): DaemonStatus {
  const snapshot = { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active" as const, reason: "fake", lastTransitionAt: "2026-10-22T00:00:00.000Z" };
  return {
    snapshot,
    display: displayStatus(snapshot),
    mode: "advisory",
    sessionId: sessionIdOfWorkspace(ROOT),
    boundRoot: ROOT,
  };
}

void test("U3: the driver forwards the caller id to the daemon client", async () => {
  const client = new RecordingClient(statusOf());
  const driver = await startedDriver(client);
  const outcome = await driver.call({ status: {} }, { correlationId: "caller-7" });
  assert.equal(outcome.outcome, "done");
  assert.deepEqual(client.calls, [{ tool: { status: {} }, context: { correlationId: "caller-7" } }]);
  await driver.shutdown();
});

void test("U3: an absent caller id stays absent through the driver", async () => {
  const client = new RecordingClient(statusOf());
  const driver = await startedDriver(client);
  const outcome = await driver.call({ status: {} });
  assert.equal(outcome.outcome, "done");
  assert.deepEqual(client.calls, [{ tool: { status: {} } }]);
  await driver.shutdown();
});
