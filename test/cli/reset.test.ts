// realm reset (E18) through the real command. The workspace, the state directory, the lineage, the audit log, the journal and
// the checkpoint library are real; the daemon, the configuration facts and the preflight service are the fake driver.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli/main.js";
import { runResetCommand, type ResetCliDeps } from "../../src/cli/reset.js";
import { ERROR_CATALOGUE } from "../../src/core/errors.js";
import { writePresence } from "../../src/host/presence.js";
import { lifecycleContract } from "../../src/core/lifecycle-contract.js";
import { controlSocketPath } from "../../src/session/paths.js";
import { writeRunnerRecord } from "../../src/session/runner-record.js";
import { LeaseStore } from "../../src/session/lease.js";
import { planReset, runReset } from "../../src/session/reset.js";
import { auditFileOf } from "../../src/session/reset-inventory.js";
import { eventsDirOf, readSpool } from "../../src/events/spool.js";
import { FakeDriver, IMAGE, clock, first, makeWorld, readTree, seedAudit } from "../support/reset-fixture.js";
import { defaultReply, startScriptedControlSocket } from "../support/scripted-control-socket.js";

function fixture(t: TestContext) {
  const world = makeWorld(t);
  const session = first(world);
  seedAudit(world.state, session.sessionId);
  const driver = new FakeDriver([session.sessionId]);
  const deps: ResetCliDeps = {
    env: { HOME: join(world.base, "home"), XDG_CONFIG_HOME: join(world.base, "config") },
    readConfig: () => ({ image: IMAGE, stateDir: world.state, workspaceRoot: join(world.base, "ws") }),
    buildPorts: (context) => driver.ports({ stateRoot: context.stateRoot, entry: context.entry }),
    now: clock,
  };
  return { world, session, driver, deps };
}

type Fixture = ReturnType<typeof fixture>;

const run = (fx: Fixture, ...words: string[]) => runResetCommand(words, fx.deps);

function json(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

async function digestOf(fx: Fixture): Promise<string> {
  const plan = json((await run(fx, "plan", "--session", fx.session.sessionId, "--json")).stdout);
  const inventory = plan["inventory"] as { readonly digest: string };
  return inventory.digest;
}

void test("a malformed command line is a usage error before any configuration is read", async (t) => {
  const fx = fixture(t);
  const deps: ResetCliDeps = {
    ...fx.deps,
    readConfig: () => {
      throw new Error("the configuration must not be read");
    },
  };
  const usage: readonly (readonly string[])[] = [
    [],
    ["bogus"],
    ["plan"],
    ["plan", "--session"],
    ["plan", "--session", "a", "--session", "b"],
    ["plan", "--session", "a", "--json", "--json"],
    ["plan", "--json"],
    ["plan", "--session", "a", "extra"],
    ["run", "--session", "a"],
    ["run", "--confirm", "d"],
    ["run", "--session", "a", "--confirm"],
    ["run", "--session", "a", "--confirm", "d", "--confirm", "e"],
    ["run", "--session", "a", "--confirm", "d", "--fence", "0"],
    ["run", "--session", "a", "--confirm", "d", "--fence", "x"],
    ["run", "--session", "a", "--confirm", "d", "--fence", "2", "--fence", "3"],
    ["run", "--session", "a", "--confirm", "d", "--host", "nope"],
    ["run", "--session", "a", "--confirm", "d", "--host"],
    ["rollback", "--session", "a", "--host", "claude"],
    ["plan", "--session", "a", "--fence", "2"],
    ["rollback", "--session", "a", "--fence", "1.5"],
    ["rollback"],
    ["rollback", "--session", "a", "--json"],
    ["status", "--bogus"],
    ["status", "--session", "a", "--session", "b"],
  ];
  for (const words of usage) {
    const result = await runResetCommand(words, deps);
    assert.equal(result.exitCode, 2, JSON.stringify(words));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^realm reset: usage: /);
  }
  assert.deepEqual(fx.driver.calls, []);
});

void test("a list, a wildcard, a set word or an unknown session is refused with RESET_REFUSED and nothing is touched", async (t) => {
  const fx = fixture(t);
  for (const target of ["all", "ALL", "*", "p*", "a,b", "p000000000001,p000000000002", "..", "p000000000001"]) {
    for (const words of [
      ["plan", "--session", target],
      ["run", "--session", target, "--confirm", "a".repeat(64)],
      ["rollback", "--session", target],
    ]) {
      const result = await run(fx, ...words);
      assert.equal(result.exitCode, 1, JSON.stringify(words));
      assert.equal(result.stdout, "RESET_REFUSED\n");
      assert.equal(result.stderr, `${ERROR_CATALOGUE.RESET_REFUSED.reason}\n`);
    }
  }
  assert.deepEqual(fx.driver.calls, [], "no port was reached");
});

void test("plan prints the inventory, the steps and the confirmation command, and changes nothing", async (t) => {
  const fx = fixture(t);
  const before = readTree(fx.world.base);
  const text = await run(fx, "plan", "--session", fx.session.sessionId);
  assert.equal(text.exitCode, 0);
  assert.equal(text.stderr, "");
  const digest = await digestOf(fx);
  assert.ok(text.stdout.includes(`inventory digest: ${digest}`));
  assert.ok(text.stdout.includes(`confirm with: realm reset run --session ${fx.session.sessionId} --confirm ${digest}`));
  for (const step of ["stop", "snapshot", "recreate", "restore", "verify", "commit"]) {
    assert.ok(text.stdout.includes(`${step}: `), step);
  }
  const plan = json((await run(fx, "plan", "--session", fx.session.sessionId, "--json")).stdout);
  assert.equal(plan["clean"], true);
  assert.equal(plan["sessionId"], fx.session.sessionId);
  assert.deepEqual(fx.driver.mutations(), []);
  assert.deepEqual(readTree(fx.world.base), before, "plan wrote nothing");
});

void test("plan of a dirty inventory exits 1 with the findings", async (t) => {
  const fx = fixture(t);
  const file = auditFileOf(fx.world.state, fx.session.sessionId);
  writeFileSync(file, readFileSync(file, "utf8").replace("write", "wrote"));
  const text = await run(fx, "plan", "--session", fx.session.sessionId);
  assert.equal(text.exitCode, 1);
  assert.ok(text.stdout.startsWith("RESET_INVENTORY_DIRTY\n  audit-unverifiable: "), text.stdout);
  assert.equal(text.stderr, `${ERROR_CATALOGUE.RESET_INVENTORY_DIRTY.reason}\n`);
  const asJson = json((await run(fx, "plan", "--session", fx.session.sessionId, "--json")).stdout);
  assert.equal(asJson["clean"], false);
  assert.ok(Array.isArray(asJson["findings"]));
  const refused = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", "a".repeat(64));
  assert.equal(refused.stdout, "RESET_INVENTORY_DIRTY\n");
  assert.deepEqual(fx.driver.mutations(), []);
});

void test("run with the digest plan printed resets the session and prints the receipt; a wrong digest is refused", async (t) => {
  const fx = fixture(t);
  const before = readTree(fx.session.ws);
  const digest = await digestOf(fx);

  const wrong = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", "0".repeat(64));
  assert.equal(wrong.exitCode, 1);
  assert.equal(wrong.stdout, "RESET_REFUSED\n");
  assert.deepEqual(fx.driver.mutations(), []);

  const done = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", digest);
  assert.equal(done.exitCode, 0, done.stderr);
  const out = json(done.stdout);
  assert.equal(out["outcome"], "committed");
  const receipt = out["receipt"] as { readonly inventoryDigest: string; readonly digest: string };
  assert.equal(receipt.inventoryDigest, digest);
  assert.match(receipt.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(readTree(fx.session.ws), before);

  const status = json((await run(fx, "status", "--session", fx.session.sessionId)).stdout);
  const resets = status["resets"] as readonly { readonly state: string; readonly receipt: { readonly verdict: { readonly accepted: boolean } } }[];
  assert.equal(resets.length, 1);
  assert.equal(resets[0]?.state, "committed");
  assert.equal(resets[0].receipt.verdict.accepted, true);
  assert.equal((json((await run(fx, "status")).stdout)["resets"] as unknown[]).length, 1);
});

void test("a reset that fails after the stop rolls back and exits 1 with the outcome and the code", async (t) => {
  const fx = fixture(t);
  const before = readTree(fx.session.ws);
  fx.driver.fail("snapshot", "WRITE_NOT_ATOMIC");
  const digest = await digestOf(fx);
  const result = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", digest);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(json(result.stdout), {
    outcome: "rolled-back",
    code: "RESET_ROLLED_BACK",
    resetId: json(result.stdout)["resetId"],
    failure: { step: "snapshot", code: "WRITE_NOT_ATOMIC" },
  });
  assert.equal(result.stderr, `${ERROR_CATALOGUE.RESET_ROLLED_BACK.reason}\n`);
  assert.deepEqual(readTree(fx.session.ws), before);
  assert.equal(fx.driver.active.get(fx.session.sessionId), true);
});

function resetEvents(fx: Fixture): ReturnType<typeof readSpool>["events"] {
  return readSpool(eventsDirOf(fx.world.state), { sessionId: fx.session.sessionId }).events.filter((event) => event.name === "realm.reset.completed");
}

void test("FF-R-8: a committed reset is emitted as realm.reset.completed under the session, joined to its reset id, with the receipt digest", async (t) => {
  const fx = fixture(t);
  const committed = json((await run(fx, "run", "--session", fx.session.sessionId, "--confirm", await digestOf(fx))).stdout);
  const events = resetEvents(fx);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.ok(event !== undefined);
  const receiptDigest = event.payload["receiptDigest"];
  assert.equal(event.payload["outcome"], "committed");
  assert.equal(event.payload["resetId"], committed["resetId"]);
  assert.equal(event.correlationId, committed["resetId"]);
  assert.ok(typeof receiptDigest === "string" && /^[0-9a-f]{64}$/.test(receiptDigest));
});

void test("FF-R-8: a rolled-back reset is emitted as realm.reset.completed with the failing step and code", async (t) => {
  const fx = fixture(t);
  fx.driver.fail("snapshot", "WRITE_NOT_ATOMIC");
  const refused = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", await digestOf(fx));
  assert.equal(refused.exitCode, 1);
  const events = resetEvents(fx);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.ok(event !== undefined);
  assert.equal(event.payload["outcome"], "rolled-back");
  assert.equal(event.payload["failureStep"], "snapshot");
  assert.equal(event.payload["failureCode"], "WRITE_NOT_ATOMIC");
});

void test("FF-R-8: a reset whose rollback cannot finish is emitted as rollback-failed before the command fails", async (t) => {
  const fx = fixture(t);
  fx.driver.fail("snapshot", "WRITE_NOT_ATOMIC");
  // The first start is the rollback's restart of the sandbox the stop step stopped.
  fx.driver.fail("start", "REALM_NOT_ACTIVE");
  const result = await run(fx, "run", "--session", fx.session.sessionId, "--confirm", await digestOf(fx));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "RESET_ROLLBACK_FAILED\n");
  const events = resetEvents(fx);
  assert.equal(events.length, 1);
  const stuck = json((await run(fx, "status", "--session", fx.session.sessionId)).stdout)["resets"] as readonly { readonly resetId: string }[];
  const [event] = events;
  assert.ok(event !== undefined);
  assert.equal(event.correlationId, stuck[0]?.resetId);
  assert.equal(event.payload["outcome"], "rollback-failed");
  assert.equal(event.payload["failureStep"], "snapshot");
  assert.equal(event.payload["failureCode"], "WRITE_NOT_ATOMIC");
  assert.equal(event.payload["rollbackCode"], "REALM_NOT_ACTIVE");

  fx.driver.clearFailures();
  const rolled = await run(fx, "rollback", "--session", fx.session.sessionId);
  assert.equal(rolled.exitCode, 0, rolled.stderr);
  assert.deepEqual(
    resetEvents(fx).map((event) => event.payload["outcome"]),
    ["rollback-failed", "rolled-back"],
  );
});

void test("rollback finishes an unfinished reset; with no journal it is refused", async (t) => {
  const fx = fixture(t);
  const none = await run(fx, "rollback", "--session", fx.session.sessionId);
  assert.equal(none.exitCode, 1);
  assert.equal(none.stdout, "RESET_REFUSED\n");

  const before = readTree(fx.session.ws);
  fx.driver.onStart = (count) => {
    if (count === 1) {
      writeFileSync(join(fx.session.ws, "a.txt"), "scribbled");
    }
  };
  const scope = { state: fx.world.state, entry: fx.session.entry };
  const crashing = fx.driver.deps(scope, {
    afterStep: (step) => {
      if (step === "recreate") {
        throw new Error("simulated crash");
      }
    },
  });
  const plan = await planReset(crashing, fx.session.sessionId);
  assert.ok(plan.clean);
  await assert.rejects(runReset(crashing, fx.session.sessionId, plan.inventory.digest), /simulated crash/);
  assert.notDeepEqual(readTree(fx.session.ws), before, "the interrupted reset left the workspace changed");

  const rolled = await run(fx, "rollback", "--session", fx.session.sessionId);
  assert.equal(rolled.exitCode, 0, rolled.stderr);
  assert.equal(json(rolled.stdout)["outcome"], "rolled-back");
  assert.deepEqual(readTree(fx.session.ws), before);
  assert.equal(fx.driver.active.get(fx.session.sessionId), true);
  const again = await run(fx, "rollback", "--session", fx.session.sessionId);
  assert.equal(again.exitCode, 0, "a rollback that already finished reports itself");
});

void test("status reads the journals only, and refuses a list or a set word", async (t) => {
  const fx = fixture(t);
  const empty = await run(fx, "status");
  assert.equal(empty.exitCode, 0);
  assert.deepEqual(json(empty.stdout), { resets: [] });
  for (const target of ["all", "a,b", "*"]) {
    const refused = await run(fx, "status", "--session", target);
    assert.equal(refused.stdout, "RESET_REFUSED\n");
  }
  assert.deepEqual(fx.driver.calls, []);
});

void test("an unresolvable configuration is exit 2, and the entry point routes realm reset", async (t) => {
  const fx = fixture(t);
  const broken = await runResetCommand(["status"], {
    ...fx.deps,
    readConfig: () => {
      throw new Error("no config");
    },
  });
  assert.equal(broken.exitCode, 2);
  assert.match(broken.stderr, /cannot resolve a state directory/);

  const viaCli = await runCli(["reset", "status"], { env: fx.deps.env, readConfig: fx.deps.readConfig as (path: string) => unknown });
  assert.equal(viaCli.exitCode, 0, viaCli.stderr);
  assert.deepEqual(json(viaCli.stdout), { resets: [] });
  const usage = await runCli(["reset"], { env: fx.deps.env });
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /realm reset: usage: /);
});

void test("FF-S-10: reset run and rollback on a leased session run only under the holder's fencing token", async (t) => {
  const fx = fixture(t);
  const store = new LeaseStore(fx.world.state, clock);
  const grant = store.acquire(fx.session.sessionId, "driver-a", { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 });
  const audited: string[] = [];
  const deps: ResetCliDeps = {
    ...fx.deps,
    fence: {
      store,
      audit: (_dir, entry) => {
        audited.push(`${entry.tool}:${entry.outcome}`);
      },
    },
  };
  const digest = await digestOf(fx);
  const session = fx.session.sessionId;

  const tokenless = await runResetCommand(["run", "--session", session, "--confirm", digest], deps);
  assert.equal(tokenless.exitCode, 1);
  assert.equal(tokenless.stdout, "LEASE_HELD\n");
  const stale = await runResetCommand(["run", "--session", session, "--confirm", digest, "--fence", String(grant.token + 1)], deps);
  assert.equal(stale.stdout, "LEASE_STALE_TOKEN\n");
  const rollback = await runResetCommand(["rollback", "--session", session], deps);
  assert.equal(rollback.stdout, "LEASE_HELD\n");
  assert.deepEqual(fx.driver.mutations(), [], "a refused fence reached no port");
  assert.deepEqual(audited, ["lease.reject:LEASE_HELD", "lease.reject:LEASE_STALE_TOKEN", "lease.reject:LEASE_HELD"]);

  const holder = await runResetCommand(["run", "--session", session, "--confirm", digest, "--fence", String(grant.token)], deps);
  assert.equal(holder.exitCode, 0, holder.stderr);
  assert.equal(json(holder.stdout)["outcome"], "committed");
});

void test("run --host: with the production ports, a host with no live binding is refused before any down, and a live attach commits", async (t) => {
  const fx = fixture(t);
  const { state } = fx.world;
  const { sessionId, ws } = fx.session;
  writeFileSync(join(state, "policy.json"), JSON.stringify({ mode: "advisory", workspaceRoots: [ws] }));
  // The binding instance of the receipt comes from the session's runner record.
  writeRunnerRecord(state, sessionId, { schema: 1, pid: process.pid, pgid: process.pid, startTicks: 1, bootId: "boot" });
  mkdirSync(join(state, "run"), { mode: 0o700 });
  let active = true;
  const daemon = await startScriptedControlSocket({
    socketPath: controlSocketPath(state),
    respond: (request) => {
      if (request.method === "down" || request.method === "up") {
        active = request.method === "up";
      }
      const reply = defaultReply(request);
      if (active || !("result" in reply)) {
        return reply;
      }
      const { result } = reply;
      assert.ok(typeof result === "object" && result !== null && "snapshot" in result);
      const { snapshot } = result;
      assert.ok(typeof snapshot === "object" && snapshot !== null);
      return { result: { ...result, snapshot: { ...snapshot, state: lifecycleContract().initialState } } };
    },
  });
  t.after(() => daemon.close());
  const deps: ResetCliDeps = {
    env: fx.deps.env,
    readConfig: fx.deps.readConfig as (path: string) => unknown,
    now: clock,
    inspectContainer: () => Promise.resolve({ ImageDigest: IMAGE.slice(IMAGE.indexOf("@") + 1) }),
  };
  const planned = await runResetCommand(["plan", "--session", sessionId, "--json"], deps);
  const { digest } = json(planned.stdout)["inventory"] as { readonly digest: string };
  const words = ["run", "--session", sessionId, "--confirm", digest, "--host", "claude"];

  const unbound = await runResetCommand(words, deps);
  assert.equal(unbound.stdout, "RESET_REFUSED\n");
  assert.ok(!daemon.requests.includes("down"), "nothing was stopped");
  assert.deepEqual(json((await runResetCommand(["status"], deps)).stdout), { resets: [] });

  writePresence(state, "claude", { pid: process.pid, startedAt: clock().toISOString(), sessionId, attach: "attached", code: null });
  const committed = await runResetCommand(words, deps);
  assert.equal(committed.exitCode, 0, committed.stdout + committed.stderr);
  assert.equal(json(committed.stdout)["outcome"], "committed");
});

void test("FF-S-9: plan lists the in-sandbox state a reset does not preserve", async (t) => {
  const fx = fixture(t);
  const text = (await run(fx, "plan", "--session", fx.session.sessionId)).stdout;
  assert.ok(text.includes("not preserved (destroyed by the reset, not restored):"));
  assert.ok(text.includes("  sandbox-home: "));
  const plan = json((await run(fx, "plan", "--session", fx.session.sessionId, "--json")).stdout);
  assert.ok(Array.isArray(plan["notPreserved"]) && plan["notPreserved"].length > 0);
});
