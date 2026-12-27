// Quota live proof (Phase 62): inventory, refuse-plus-advise, eviction holds and
// status/doctor visibility against a real daemon, the real CLI and real on-disk state.
// Podman-gated like the containment suite: without Podman 5.x the scenario skips naming
// PODMAN_MISSING or PODMAN_UNSUPPORTED_VERSION. The daemon itself runs in-process over the
// fixture's fakes; only the version probe touches the host Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliDeps } from "../../src/cli/main.js";
import { podmanSkipReason } from "../../src/runtime/podman-version.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { collectStateInventory } from "../../src/quotas/inventory.js";
import { startRealmDaemon, type RealmDaemonFixture } from "../support/realm-daemon-fixture.js";
import { FakeLibpod } from "../support/fake-libpod.js";
import { boundedWait, pollUntil, testTimeout } from "../support/timing.js";
import { probePodman } from "../support/production-live.js";

const probe = await probePodman();
const gate = podmanSkipReason(probe);

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const SCENARIO_BOUND_MS = 120_000;
const DONE_BOUND_MS = 15_000;

interface Layout {
  readonly base: string;
  readonly workspace: string;
  readonly stateDir: string;
  readonly configHome: string;
  readonly runtime: string;
  readonly daemons: RealmDaemonFixture[];
}

function layoutOf(t: TestContext): Layout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-quota-live-")));
  const daemons: RealmDaemonFixture[] = [];
  t.after(async () => {
    for (const running of daemons) {
      try {
        await running.down();
      } catch {
        // Already stopped by the scenario: its socket is gone, so the release is refused.
      }
    }
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "ws");
  const stateDir = join(base, "realm");
  const configHome = join(base, "config");
  const runtime = join(base, "runtime");
  mkdirSync(join(runtime, "podman"), { recursive: true });
  mkdirSync(workspace);
  mkdirSync(join(configHome, "realm"), { recursive: true });
  writeFileSync(join(workspace, "a.txt"), "alpha\n");
  writeFileSync(join(workspace, "b.txt"), "beta\n");
  // The operator quota surface: config.json carries the caps, so the CLI enforces them.
  writeFileSync(
    join(configHome, "realm", "config.json"),
    JSON.stringify({ image: IMAGE, stateDir, workspaceRoot: workspace, maxCheckpointsPerSession: 2 }),
  );
  return { base, workspace, stateDir, configHome, runtime, daemons };
}

function statusUsage(stdout: string): Record<string, unknown> {
  const result = JSON.parse(stdout) as Record<string, unknown>;
  const usage = result["usage"] as Record<string, unknown> | undefined;
  assert.ok(usage !== undefined, `status must carry usage: ${stdout}`);
  return usage;
}

void test(
  "quotas live: inventory recorded, refuse-plus-advise past the cap, holds keep restore points, usage visible",
  { skip: gate, ...testTimeout(SCENARIO_BOUND_MS) },
  async (t) => {
    const fx = layoutOf(t);
    const deps: CliDeps = {
      env: { HOME: join(fx.base, "home"), XDG_CONFIG_HOME: fx.configHome, XDG_RUNTIME_DIR: fx.runtime },
    };
    const podman = new FakeLibpod();
    await podman.start(join(fx.runtime, "podman", "podman.sock"));
    t.after(() => podman.stop());
    const sessionId = sessionIdOfWorkspace(realpathSync(fx.workspace));
    const sessionCheckpoints = join(fx.stateDir, "checkpoints", sessionId);

    // The daemon comes up over the scenario state directory.
    const first = await startRealmDaemon({
      stateDir: fx.stateDir,
      workspace: fx.workspace,
      mode: "fail-closed",
      capabilityTokens: "off",
    });
    fx.daemons.push(first);
    const client = first.connectFor(fx.workspace);
    const up = await client.up();
    assert.equal(up.snapshot.state, "active", "up: the session must be active");

    // Status while active carries per-project usage against the quota.
    const activeStatus = await runCli(["status", "--workspace", fx.workspace], deps);
    assert.equal(activeStatus.exitCode, 0, `status: ${activeStatus.stderr}`);
    const activeUsage = statusUsage(activeStatus.stdout);
    assert.equal(activeUsage["checkpoints"], 0);
    const activeLimits = activeUsage["limits"] as Record<string, unknown>;
    assert.equal(activeLimits["maxCheckpointsPerSession"], 10, "the daemon resolves the measured defaults");

    // A create under the active session refuses and evicts nothing. The live session holds
    // the workspace binding, so the refusal is LOCK_CONFLICT (REALM_NOT_ACTIVE would misreport
    // a live session as absent).
    const whileActive = await runCli(["checkpoint", "create", "--workspace", fx.workspace, "--id", "nope"], deps);
    assert.equal(whileActive.exitCode, 1);
    assert.match(whileActive.stdout, /LOCK_CONFLICT/);
    assert.equal(existsSync(join(sessionCheckpoints, "nope")), false, "the refused create evicts nothing");

    // Down stops the daemon; the checkpoint path below pins the project in memory and proves
    // the sandbox stopped through the absent socket plus the faked Podman.
    const released = await first.release(fx.workspace);
    assert.equal(released.error, undefined, `down: ${JSON.stringify(released.error)}`);
    await boundedWait(first.done, "daemon done", DONE_BOUND_MS);
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(
      join(fx.stateDir, "policy.json"),
      JSON.stringify({ mode: "fail-closed", workspaceRoots: [fx.workspace] }),
    );
    for (const id of ["c1", "c2"]) {
      const created = await runCli(["checkpoint", "create", "--workspace", fx.workspace, "--id", id], deps);
      assert.equal(created.exitCode, 0, `create ${id}: ${created.stdout} ${created.stderr}`);
    }

    // Past the count cap the oldest checkpoint is evicted, the newest is kept, and the create holds.
    const third = await runCli(["checkpoint", "create", "--workspace", fx.workspace, "--id", "c3"], deps);
    assert.equal(third.exitCode, 0, `create c3: ${third.stdout} ${third.stderr}`);
    assert.equal(existsSync(join(sessionCheckpoints, "c1")), false, "c1 is evicted oldest-first");
    assert.equal(existsSync(join(sessionCheckpoints, "c2")), true, "c2, the most recent, is kept");
    assert.equal(existsSync(join(sessionCheckpoints, "c3")), true, "c3 is created");

    // Doctor names per-project usage against quota with projected exhaustion. At 2 of a
    // cap of 2 the item warns (near-cap rule), which is the honest steady-state signal:
    // the next create evicts the oldest.
    const doctor = await runCli(["doctor", "--workspace", fx.workspace], deps);
    assert.equal(doctor.exitCode, 0, `doctor: ${doctor.stderr}`);
    const items = JSON.parse(doctor.stdout) as readonly Record<string, unknown>[];
    const quotas = items.find((item) => item["id"] === "disk-quotas");
    assert.ok(quotas !== undefined, "doctor carries the disk-quotas item");
    assert.equal(quotas["status"], "warn");
    assert.match(String(quotas["detail"]), /2 checkpoints/);
    assert.doesNotMatch(String(quotas["detail"]), /\//, "doctor detail names no path");

    // Past the tightened cap nothing evictable fits: refuse with the cap and the remedy. Evicting c2 alone would not make
    // the create fit, and a create that does not commit removes nothing.
    writeFileSync(
      join(fx.configHome, "realm", "config.json"),
      JSON.stringify({ image: IMAGE, stateDir: fx.stateDir, workspaceRoot: fx.workspace, maxCheckpointsPerSession: 1 }),
    );
    const refused = await runCli(["checkpoint", "create", "--workspace", fx.workspace, "--id", "c4"], deps);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stdout, /POLICY_DENIED/);
    assert.match(refused.stderr, /maxCheckpointsPerSession/);
    assert.match(refused.stderr, /config\.json/);
    assert.equal(existsSync(join(sessionCheckpoints, "c2")), true, "the refused create evicts nothing: c2 is kept");
    assert.equal(existsSync(join(sessionCheckpoints, "c3")), true, "c3, the most recent, is never evicted");
    assert.equal(existsSync(join(sessionCheckpoints, "c4")), false, "the refused create leaves no checkpoint");

    // The refusal corrupts nothing: the newest checkpoint restores byte-exact.
    writeFileSync(join(fx.workspace, "a.txt"), "edited\n");
    const restored = await runCli(["checkpoint", "restore", "--workspace", fx.workspace, "--id", "c3"], deps);
    assert.equal(restored.exitCode, 0, `restore c3: ${restored.stdout} ${restored.stderr}`);
    assert.equal(readFileSync(join(fx.workspace, "a.txt"), "utf8"), "alpha\n");

    // The live inventory with per-project and per-stack breakdowns, recorded on the transcript.
    const inventory = await collectStateInventory(fx.stateDir);
    console.log(`live inventory: ${JSON.stringify(inventory)}`);
    assert.equal(inventory.sessions.length, 1);
    assert.ok((inventory.stacks["checkpoints"] ?? 0) > 0, "the checkpoints stack is non-empty");
    const only = inventory.sessions[0];
    assert.ok(only !== undefined && only.checkpoints.length >= 1, "the live session keeps a restore point");

    // A fresh daemon over the same state reports the usage on status again.
    const second = await startRealmDaemon({
      stateDir: fx.stateDir,
      workspace: fx.workspace,
      mode: "fail-closed",
      capabilityTokens: "off",
    });
    fx.daemons.push(second);
    // Both daemons run in this process, so they share the one-minute usage walk cache a real daemon process starts without:
    // the clock is moved past it, and status is polled because a walk slower than the reply's wait serves the cached one.
    const realNow = Date.now.bind(Date);
    const clock = t.mock.method(Date, "now", () => realNow() + 60_000);
    await pollUntil(async () => {
      const idle = await runCli(["status", "--workspace", fx.workspace], deps);
      assert.equal(idle.exitCode, 0, `status: ${idle.stderr}`);
      return statusUsage(idle.stdout)["checkpoints"] === only.checkpoints.length;
    }, "idle status reporting the checkpoints on disk");
    clock.mock.restore();
    const upAgain = second.connectFor(fx.workspace);
    await upAgain.up();
    const activeAgain = await runCli(["status", "--workspace", fx.workspace], deps);
    assert.equal(activeAgain.exitCode, 0);
    statusUsage(activeAgain.stdout);
    upAgain.close();
    client.close();
  },
);
