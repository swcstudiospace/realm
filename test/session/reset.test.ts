// The Great-Reset machinery (E18): plan, run, rollback, resume. The workspaces, the state directory, the checkpoint library,
// the lineage, the audit log and the journal are real; the driver behind the ports is the fake of test/support/reset-fixture.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyAuditFile } from "../../src/audit/chain.js";
import { verifyBindingReceipt } from "../../src/core/binding-receipt.js";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import { NOT_PRESERVED_IN_SANDBOX, RESET_STEPS, verifyResetReceipt, type ResetStep } from "../../src/core/reset-contract.js";
import { takeBoundarySnapshot } from "../../src/session/checkpoint-lineage.js";
import { LineageStore, lineageFileOf, type LineageIo } from "../../src/session/lineage.js";
import { checkpointDirOf, checkpointSessionDirOf, resetJournalPathOf, resetsDirOf } from "../../src/session/paths.js";
import { planReset, resetStatus, rollbackReset, runReset, type ResetDeps, type ResetPlan } from "../../src/session/reset.js";
import { auditFileOf } from "../../src/session/reset-inventory.js";
import { TEST_AUTHORITY } from "../support/receipt-keys.js";
import { FakeDriver, IMAGE, POLICY_SHA, first, makeWorld, readTree, seedAudit, type World } from "../support/reset-fixture.js";

type CleanPlan = Extract<ResetPlan, { readonly clean: true }>;

function clean(plan: ResetPlan): CleanPlan {
  if (!plan.clean) {
    return assert.fail(`the inventory must be clean: ${JSON.stringify(plan.findings)}`);
  }
  return plan;
}

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

function scopeOf(world: World, index = 0): { readonly state: string; readonly entry: (typeof world.sessions)[number]["entry"] } {
  const session = world.sessions[index];
  if (session === undefined) {
    throw new Error("no such session");
  }
  return { state: world.state, entry: session.entry };
}

interface AuditLine {
  readonly tool: string;
  readonly outcome: string;
  readonly phase?: string;
  readonly correlationId?: string;
  readonly sha256?: string;
}

function auditLines(world: World, sessionId: string): AuditLine[] {
  return readFileSync(auditFileOf(world.state, sessionId), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as AuditLine);
}

async function boundary(world: World, index = 0, phase = "plan"): Promise<void> {
  const { state, entry } = scopeOf(world, index);
  await takeBoundarySnapshot({ entry, stateRoot: state, sandboxRunning: () => false, phase });
}

// The state a reset starts from in most tests: audit lines to preserve, one earlier boundary snapshot, a running sandbox.
async function started(t: Parameters<typeof makeWorld>[0]) {
  const world = makeWorld(t);
  const session = first(world);
  seedAudit(world.state, session.sessionId);
  await boundary(world);
  const driver = new FakeDriver([session.sessionId]);
  return { world, session, driver, scope: { state: world.state, entry: session.entry } };
}

const NO_MUTATION: readonly string[] = [];

// ---- plan ----------------------------------------------------------------------------------------------------------

void test("plan is read-only: it reports the inventory and changes nothing, in the driver or on disk", async (t) => {
  const world = makeWorld(t);
  const session = first(world);
  seedAudit(world.state, session.sessionId);
  const driver = new FakeDriver([session.sessionId]);
  const before = readTree(world.base);
  const plan = clean(await planReset(driver.deps(scopeOf(world)), session.sessionId));
  assert.deepEqual(driver.mutations(), NO_MUTATION);
  assert.deepEqual(readTree(world.base), before, "no file under the world changed");
  assert.equal(existsSync(resetsDirOf(world.state)), false, "no journal directory was created");
  assert.match(plan.inventory.digest, /^[0-9a-f]{64}$/);
  assert.match(plan.resetId, /^rst-[0-9a-f]{24}$/);
  assert.equal(plan.sandboxActive, true);
  assert.deepEqual(
    plan.steps.map((step) => step.step),
    [...RESET_STEPS],
  );
  assert.equal(plan.inventory.workspace.coverage, "uncovered", "no snapshot exists yet");
  assert.equal(plan.inventory.lineage.head, null);
  assert.match(plan.inventory.audit.head ?? "", /^[1-9][0-9]*:[0-9a-f]{64}$/);
  assert.equal(plan.inventory.policySha256, POLICY_SHA);
  assert.equal(plan.inventory.image, IMAGE);
  assert.deepEqual(plan.notPreserved, NOT_PRESERVED_IN_SANDBOX, "the plan names the in-sandbox state the reset destroys");
  assert.ok(plan.notPreserved.length > 0);
});

void test("plan: the inventory is the same until a preserved fact changes, and the coverage follows the lineage", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const first1 = clean(await planReset(driver.deps(scope), session.sessionId));
  const second = clean(await planReset(driver.deps(scope), session.sessionId));
  assert.equal(second.inventory.digest, first1.inventory.digest);
  assert.equal(first1.inventory.workspace.coverage, "covered", "the newest snapshot holds exactly this content");
  assert.equal(first1.inventory.lineage.records, 1);
  writeFileSync(join(session.ws, "a.txt"), "changed since the snapshot");
  const changed = clean(await planReset(driver.deps(scope), session.sessionId));
  assert.equal(changed.inventory.workspace.coverage, "uncovered");
  assert.notEqual(changed.inventory.digest, first1.inventory.digest);
  assert.equal(world.sessions.length, 1);
});

// ---- dirty inventory -----------------------------------------------------------------------------------------------

void test("a lineage that does not verify makes the inventory dirty, and the reset is refused with nothing changed", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const node = new LineageStore(world.state, session.sessionId).head();
  assert.ok(node !== undefined);
  const manifest = join(checkpointDirOf(world.state, session.sessionId, node.checkpointId), "manifest.json");
  writeFileSync(manifest, `${readFileSync(manifest, "utf8")} `);
  const plan = await planReset(driver.deps(scope), session.sessionId);
  assert.equal(plan.clean, false);
  assert.ok(plan.findings.some((finding) => finding.kind === "lineage-unverifiable" && finding.detail.includes("digest-mismatch")));
  await assert.rejects(runReset(driver.deps(scope), session.sessionId, "a".repeat(64)), codeIs("RESET_INVENTORY_DIRTY"));
  assert.deepEqual(driver.mutations(), NO_MUTATION);
  assert.equal(existsSync(resetJournalPathOf(world.state, session.sessionId)), false);
});

void test("an audit chain that does not verify makes the inventory dirty", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const file = auditFileOf(world.state, session.sessionId);
  writeFileSync(file, readFileSync(file, "utf8").replace("write", "wrote"));
  const plan = await planReset(driver.deps(scope), session.sessionId);
  assert.ok(!plan.clean && plan.findings.some((finding) => finding.kind === "audit-unverifiable"));
  await assert.rejects(runReset(driver.deps(scope), session.sessionId, "a".repeat(64)), codeIs("RESET_INVENTORY_DIRTY"));
  assert.deepEqual(driver.mutations(), NO_MUTATION);
});

void test("an image that is not digest-pinned, an unreadable scratch item and a hung fact read are findings", async (t) => {
  const { session, driver, scope } = await started(t);
  driver.facts = { policySha256: POLICY_SHA, image: "registry.example.com/realm/workload:latest" };
  const unpinned = await planReset(driver.deps(scope), session.sessionId);
  assert.ok(!unpinned.clean && unpinned.findings.some((finding) => finding.kind === "image-not-pinned"));

  driver.facts = { policySha256: POLICY_SHA, image: IMAGE };
  driver.scratchError = "SCHEMA_INVALID";
  const unreadable = await planReset(driver.deps(scope), session.sessionId);
  assert.ok(!unreadable.clean && unreadable.findings.some((finding) => finding.kind === "scratch-unreadable"));

  driver.scratchError = undefined;
  driver.scratch = [
    { name: "cache.db", sha256: "a".repeat(64) },
    { name: "cache.db", sha256: "b".repeat(64) },
  ];
  const duplicated = await planReset(driver.deps(scope), session.sessionId);
  assert.ok(!duplicated.clean && duplicated.findings.some((finding) => finding.kind === "scratch-unreadable"));

  driver.scratch = [];
  const deps = driver.deps(scope, { bounds: { readMs: 20 } });
  const hung: ResetDeps = { ...deps, ports: { ...deps.ports, readFacts: () => new Promise<never>(() => undefined) } };
  const timedOut = await planReset(hung, session.sessionId);
  assert.ok(!timedOut.clean && timedOut.findings.some((finding) => finding.kind === "facts-unreadable" && finding.detail === "TOOL_TIMEOUT"));
  assert.deepEqual(driver.mutations(), NO_MUTATION);
});

// ---- confirmation --------------------------------------------------------------------------------------------------

void test("a wrong, malformed or stale confirmation is refused before anything is touched", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  for (const confirm of ["0".repeat(64), "nope", "", plan.inventory.digest.toUpperCase()]) {
    await assert.rejects(runReset(driver.deps(scope), session.sessionId, confirm), codeIs("RESET_REFUSED"));
  }
  // The plan goes stale when a preserved fact changes after it was printed.
  writeFileSync(join(session.ws, "a.txt"), "edited after the plan");
  await assert.rejects(runReset(driver.deps(scope), session.sessionId, plan.inventory.digest), codeIs("RESET_REFUSED"));
  assert.deepEqual(driver.mutations(), NO_MUTATION);
  assert.equal(existsSync(resetJournalPathOf(world.state, session.sessionId)), false, "a refused run leaves no journal");
  assert.equal(readFileSync(join(session.ws, "a.txt"), "utf8"), "edited after the plan");
});

// ---- the happy path ------------------------------------------------------------------------------------------------

void test("a reset leaves the workspace byte-identical, extends a verifying lineage with a reset node and issues receipts that verify", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const before = readTree(session.ws);
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const result = await runReset(driver.deps(scope), session.sessionId, plan.inventory.digest);

  assert.equal(result.outcome, "committed");
  assert.equal(result.journal.resetId, plan.resetId);
  assert.deepEqual(readTree(session.ws), before, "the workspace is byte-identical");
  assert.equal(driver.active.get(session.sessionId), true, "the fresh sandbox runs");
  assert.deepEqual(driver.mutations(), [
    `stop:${session.sessionId}`,
    `snapshot:${plan.resetId}-pre`,
    `start:${session.sessionId}`,
    `issue:${session.sessionId}`,
    `live:${session.sessionId}`,
  ]);

  const lineage = new LineageStore(world.state, session.sessionId);
  assert.equal(lineage.verify().ok, true, "the lineage verifies after the reset");
  const nodes = lineage.list();
  assert.deepEqual(
    nodes.map((node) => [node.kind, node.phase]),
    [
      ["boundary", "plan"],
      ["boundary", "reset"],
      ["reset", "reset"],
    ],
  );
  const resetNode = nodes[2];
  assert.ok(resetNode !== undefined);
  assert.equal(resetNode.label, plan.resetId);
  assert.deepEqual(resetNode.parents, [nodes[1]?.id]);
  assert.equal(driver.receipts.length, 1);
  assert.equal(resetNode.receiptDigest, driver.receipts[0], "the node carries the new binding receipt digest");

  const { receipt } = result.journal;
  assert.ok(receipt !== undefined);
  const expected = { sessionId: session.sessionId, workspaceRoot: session.entry.workspaceRoot, inventoryDigest: plan.inventory.digest };
  assert.equal(verifyResetReceipt(receipt, expected).accepted, true);
  assert.equal(receipt.bindingReceiptDigest, driver.receipts[0]);
  assert.equal(receipt.lineageNode.hash, resetNode.hash);
  assert.equal(verifyResetReceipt({ ...receipt, imageDigest: IMAGE.replace(/1/g, "3") }, expected).reason, "digest-mismatch");
  assert.equal(verifyResetReceipt(receipt, { ...expected, sessionId: "other" }).reason, "binding-mismatch");

  const lines = auditLines(world, session.sessionId).filter((line) => line.tool.startsWith("reset."));
  assert.deepEqual(
    lines.map((line) => [line.tool, line.phase, line.outcome, line.correlationId]),
    [
      ["reset.begin", "admission", "ok", plan.resetId],
      ["reset.end", "result", "ok", plan.resetId],
    ],
  );
  assert.equal(verifyAuditFile(auditFileOf(world.state, session.sessionId)).ok, true, "the audit chain still verifies");
  assert.equal(lines[0]?.sha256, plan.inventory.digest, "the begin line names the inventory");
  assert.equal(lines[1]?.sha256, receipt.digest, "the end line of a committed reset names the receipt, the anchor `realm reset verify` looks for (FF-R-5)");

  const status = resetStatus(world.state, session.sessionId);
  assert.equal(status[0]?.state, "committed");
  assert.equal(status[0].receipt?.verdict.accepted, true);

  // The binding receipt the reset issued is a real one: it verifies at a seam while the binding is live.
  const issued = driver.issued[0];
  assert.ok(issued !== undefined);
  const seam = { workspace: session.entry.workspaceRoot, sessionId: session.sessionId, now: new Date("2026-12-19T10:00:01.000Z") };
  assert.equal(verifyBindingReceipt(issued, { ...seam, bindingLive: true, authority: TEST_AUTHORITY }).accepted, true);
  assert.equal(verifyBindingReceipt(issued, { ...seam, bindingLive: false, authority: TEST_AUTHORITY }).reason, "binding-not-live");
});

void test("repeating a confirmed reset that already committed reports it without touching the driver", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const done = await runReset(driver.deps(scope), session.sessionId, plan.inventory.digest);
  const calls = driver.calls.length;
  const again = await runReset(driver.deps(scope), session.sessionId, plan.inventory.digest);
  assert.equal(again.outcome, "committed");
  assert.equal(again.journal.receipt?.digest, done.journal.receipt?.digest);
  assert.equal(driver.calls.length, calls, "no port was called");
  assert.equal(auditLines(world, session.sessionId).filter((line) => line.tool.startsWith("reset.")).length, 2);
  // A rollback of a committed reset is refused.
  await assert.rejects(rollbackReset(driver.deps(scope), session.sessionId), codeIs("RESET_REFUSED"));
});

void test("a fresh sandbox that changed the workspace is put back from the snapshot before verify", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const before = readTree(session.ws);
  driver.onStart = (count) => {
    if (count === 1) {
      writeFileSync(join(session.ws, "a.txt"), "scribbled by the fresh sandbox");
      writeFileSync(join(session.ws, "junk.txt"), "junk");
    }
  };
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const result = await runReset(driver.deps(scope), session.sessionId, plan.inventory.digest);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(readTree(session.ws), before);
  assert.equal(driver.calls.filter((call) => call.startsWith("restore:")).length, 1);
  assert.equal(driver.count("start"), 2, "the sandbox is started again after the restore");
  const lineage = new LineageStore(world.state, session.sessionId);
  assert.equal(lineage.verify().ok, true);
  const restore = lineage.list().find((node) => node.kind === "restore");
  assert.equal(restore?.checkpointId, result.journal.snapshot?.checkpointId, "the restore came from the pre-reset snapshot");
});

// ---- failures and rollback -----------------------------------------------------------------------------------------

interface FailureCase {
  readonly step: ResetStep;
  readonly code: ErrorCode;
  readonly arm: (driver: FakeDriver, ws: string) => Partial<ResetDeps>;
}

function scribbleOnFirstStart(driver: FakeDriver, ws: string): void {
  driver.onStart = (count) => {
    if (count === 1) {
      writeFileSync(join(ws, "a.txt"), "scribbled by the fresh sandbox");
      writeFileSync(join(ws, "junk.txt"), "junk");
    }
  };
}

// A lineage write that fails for the reset node only, so every earlier node still lands.
const failingResetNode: LineageIo = {
  writeNew(path, content) {
    if (content.includes('"kind":"reset"')) {
      throw new Error("disk full");
    }
    writeFileSync(path, content, { flag: "wx" });
  },
  rename: renameSync,
};

const FAILURES: readonly FailureCase[] = [
  {
    step: "stop",
    code: "AGENTOS_STOP_FAILED",
    arm: (driver) => {
      driver.fail("stop", "AGENTOS_STOP_FAILED");
      return {};
    },
  },
  {
    step: "snapshot",
    code: "WRITE_NOT_ATOMIC",
    arm: (driver) => {
      driver.fail("snapshot", "WRITE_NOT_ATOMIC");
      return {};
    },
  },
  {
    step: "recreate",
    code: "OPENSHELL_START_FAILED",
    arm: (driver, ws) => {
      scribbleOnFirstStart(driver, ws);
      driver.fail("start", "OPENSHELL_START_FAILED");
      return {};
    },
  },
  {
    step: "restore",
    code: "WRITE_NOT_ATOMIC",
    arm: (driver, ws) => {
      scribbleOnFirstStart(driver, ws);
      driver.fail("restore", "WRITE_NOT_ATOMIC");
      return {};
    },
  },
  {
    step: "verify",
    code: "REALM_NOT_ACTIVE",
    arm: (driver, ws) => {
      scribbleOnFirstStart(driver, ws);
      driver.fail("issue", "REALM_NOT_ACTIVE");
      return {};
    },
  },
  { step: "commit", code: "WRITE_NOT_ATOMIC", arm: () => ({ lineage: { io: failingResetNode } }) },
];

for (const failure of FAILURES) {
  void test(`a failure at the ${failure.step} step rolls back to the state before the reset and the journal says rolled-back`, async (t) => {
    const { world, session, driver } = await started(t);
    const before = readTree(session.ws);
    const extra = failure.arm(driver, session.ws);
    const deps = driver.deps({ state: world.state, entry: session.entry }, extra);
    const plan = clean(await planReset(deps, session.sessionId));
    const result = await runReset(deps, session.sessionId, plan.inventory.digest);

    assert.equal(result.outcome, "rolled-back");
    assert.equal(result.journal.state, "rolled-back");
    assert.deepEqual(result.journal.failure, { step: failure.step, code: failure.code });
    assert.equal(result.journal.receipt, undefined, "no reset receipt for a reset that did not commit");
    assert.deepEqual(readTree(session.ws), before, "the workspace is byte-identical to before the reset");
    assert.equal(driver.active.get(session.sessionId), true, "the sandbox runs again, as it did before");
    assert.equal(new LineageStore(world.state, session.sessionId).verify().ok, true);

    const stored = resetStatus(world.state, session.sessionId)[0];
    assert.equal(stored?.state, "rolled-back");
    assert.deepEqual(stored.failure, { step: failure.step, code: failure.code });
    const end = auditLines(world, session.sessionId).filter((line) => line.tool === "reset.end");
    assert.deepEqual(
      end.map((line) => line.outcome),
      ["RESET_ROLLED_BACK"],
    );
    assert.equal(verifyAuditFile(auditFileOf(world.state, session.sessionId)).ok, true);
  });
}

void test("a rollback that cannot finish leaves rollback-failed, and realm reset rollback finishes it once the fault is gone", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const before = readTree(session.ws);
  scribbleOnFirstStart(driver, session.ws);
  driver.fail("issue", "REALM_NOT_ACTIVE");
  // The third stop is the rollback's: the step's own stop and the restore's re-stop come first.
  driver.fail("stop", "AGENTOS_STOP_FAILED", 3);
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  await assert.rejects(runReset(driver.deps(scope), session.sessionId, plan.inventory.digest), (error: unknown) => {
    return error instanceof RealmError && error.code === "RESET_ROLLBACK_FAILED" && error.causeCode === "AGENTOS_STOP_FAILED";
  });
  const stuck = resetStatus(world.state, session.sessionId)[0];
  assert.equal(stuck?.state, "rollback-failed");
  assert.equal(stuck.rollbackError, "AGENTOS_STOP_FAILED");
  assert.deepEqual(stuck.failure, { step: "verify", code: "REALM_NOT_ACTIVE" });
  // The same confirmation does not run another reset over a stuck one.
  await assert.rejects(runReset(driver.deps(scope), session.sessionId, plan.inventory.digest), codeIs("RESET_REFUSED"));

  driver.clearFailures();
  const result = await rollbackReset(driver.deps(scope), session.sessionId);
  assert.equal(result.outcome, "rolled-back");
  assert.deepEqual(readTree(session.ws), before);
  assert.equal(driver.active.get(session.sessionId), true);
  assert.equal(resetStatus(world.state, session.sessionId)[0]?.state, "rolled-back");
});

void test("a workspace changed by a writer before the snapshot is refused and rolls back, restarting the sandbox instead of wedging", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const base = driver.deps(scope);
  // A writer outside the reset changes the tree after the confirmed inventory was read and before the snapshot step.
  const deps = driver.deps(scope, {
    ports: {
      ...base.ports,
      stopSandbox: async (sessionId) => {
        await base.ports.stopSandbox(sessionId);
        writeFileSync(join(session.ws, "drift.txt"), "written by someone else");
      },
    },
  });
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const result = await runReset(deps, session.sessionId, plan.inventory.digest);
  assert.equal(result.outcome, "rolled-back");
  const journal = resetStatus(world.state, session.sessionId)[0];
  assert.equal(journal?.state, "rolled-back");
  assert.deepEqual(journal.failure, { step: "snapshot", code: "RESET_REFUSED" });
  assert.equal(driver.active.get(session.sessionId), true, "the sandbox that ran before the reset runs again");
  assert.equal(driver.calls.filter((call) => call.startsWith("restore:")).length, 0, "there was no snapshot to restore");
  assert.equal(readFileSync(join(session.ws, "drift.txt"), "utf8"), "written by someone else", "the writer's change is not the reset's to undo");
});

void test("a reset-caused change with no journalled snapshot fails the rollback closed instead of leaving the change in place", async (t) => {
  const { world, session, driver, scope } = await started(t);
  scribbleOnFirstStart(driver, session.ws);
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const crashing = driver.deps(scope, {
    afterStep: (step) => {
      if (step === "recreate") {
        throw new Error("simulated crash");
      }
    },
  });
  await assert.rejects(runReset(crashing, session.sessionId, plan.inventory.digest), /simulated crash/);
  // The fresh sandbox wrote the tree; the journal no longer names the snapshot that would put it back.
  const path = resetJournalPathOf(world.state, session.sessionId);
  const journal = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  delete journal["snapshot"];
  writeFileSync(path, JSON.stringify(journal));

  await assert.rejects(rollbackReset(driver.deps(scope), session.sessionId), (error: unknown) => {
    return error instanceof RealmError && error.code === "RESET_ROLLBACK_FAILED" && error.causeCode === "SCHEMA_INVALID";
  });
  assert.equal(resetStatus(world.state, session.sessionId)[0]?.state, "rollback-failed");
  assert.equal(readFileSync(join(session.ws, "junk.txt"), "utf8"), "junk", "the reset's change is reported, not silently kept");
});

void test("a sandbox recreated from another image, a hung start and a changed scratch item are failures that roll back", async (t) => {
  const image = await started(t);
  image.driver.startedImage = `registry.example.com/realm/other@sha256:${"4".repeat(64)}`;
  const imagePlan = clean(await planReset(image.driver.deps(image.scope), image.session.sessionId));
  const imageResult = await runReset(image.driver.deps(image.scope), image.session.sessionId, imagePlan.inventory.digest);
  assert.deepEqual(imageResult.journal.failure, { step: "recreate", code: "POLICY_DENIED" });

  const hang = await started(t);
  hang.driver.hang("start");
  const hangDeps = hang.driver.deps(hang.scope, { bounds: { startMs: 25 } });
  const hangPlan = clean(await planReset(hangDeps, hang.session.sessionId));
  const hangResult = await runReset(hangDeps, hang.session.sessionId, hangPlan.inventory.digest);
  assert.equal(hangResult.outcome, "rolled-back");
  assert.deepEqual(hangResult.journal.failure, { step: "recreate", code: "TOOL_TIMEOUT" });
  assert.equal(hang.driver.active.get(hang.session.sessionId), true);

  const scratch = await started(t);
  scratch.driver.scratch = [{ name: "cache.db", sha256: "a".repeat(64) }];
  scratch.driver.onStart = () => {
    scratch.driver.scratch = [{ name: "cache.db", sha256: "b".repeat(64) }];
  };
  const scratchPlan = clean(await planReset(scratch.driver.deps(scratch.scope), scratch.session.sessionId));
  assert.deepEqual(scratchPlan.inventory.scratch, [{ name: "cache.db", sha256: "a".repeat(64) }]);
  const scratchResult = await runReset(scratch.driver.deps(scratch.scope), scratch.session.sessionId, scratchPlan.inventory.digest);
  assert.deepEqual(scratchResult.journal.failure, { step: "verify", code: "RESET_INVENTORY_DIRTY" });
});

// ---- crash and resume ----------------------------------------------------------------------------------------------

for (const crashAfter of ["stop", "snapshot", "recreate", "verify", "commit"] as const) {
  void test(`a crash after the ${crashAfter} step resumes from the journal without repeating a finished step`, async (t) => {
    const { world, session, driver, scope } = await started(t);
    const before = readTree(session.ws);
    const plan = clean(await planReset(driver.deps(scope), session.sessionId));
    const crashing = driver.deps(scope, {
      afterStep: (step) => {
        if (step === crashAfter) {
          throw new Error("simulated crash");
        }
      },
    });
    await assert.rejects(runReset(crashing, session.sessionId, plan.inventory.digest), /simulated crash/);

    const interrupted = resetStatus(world.state, session.sessionId)[0];
    assert.equal(interrupted?.state, crashAfter === "commit" ? "committed" : "running");
    assert.equal(interrupted.steps[crashAfter], "done");
    if (crashAfter !== "commit") {
      // A different confirmation cannot start another reset over the unfinished one, and the plan shows it.
      await assert.rejects(runReset(driver.deps(scope), session.sessionId, "f".repeat(64)), codeIs("RESET_REFUSED"));
      const replanned = await planReset(driver.deps(scope), session.sessionId);
      assert.ok(replanned.clean && replanned.unfinished?.resetId === plan.resetId);
    }

    const resumed = await runReset(driver.deps(scope), session.sessionId, plan.inventory.digest);
    assert.equal(resumed.outcome, "committed");
    assert.deepEqual(readTree(session.ws), before);
    assert.equal(driver.count("stop"), 1, "the stop ran once");
    assert.equal(driver.count("snapshot"), 1, "the snapshot ran once");
    assert.equal(driver.count("start"), 1, "the fresh sandbox was created once");
    assert.equal(driver.count("issue"), 1, "one binding receipt");
    const lineage = new LineageStore(world.state, session.sessionId);
    assert.equal(lineage.verify().ok, true);
    assert.equal(lineage.list().filter((node) => node.kind === "reset").length, 1, "one reset node");
    const lines = auditLines(world, session.sessionId).filter((line) => line.tool.startsWith("reset."));
    assert.deepEqual(
      lines.map((line) => line.tool),
      ["reset.begin", "reset.end"],
    );
    assert.equal(resumed.journal.receipt !== undefined, true);
  });
}

// ---- scope ---------------------------------------------------------------------------------------------------------

void test("a list, a wildcard, a set word or any other session than the entry's is refused by every entry point", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const targets: readonly unknown[] = [
    [session.sessionId, "p000000000001"],
    [session.sessionId],
    `${session.sessionId},p000000000001`,
    "*",
    "p*",
    "all",
    "ALL",
    "All",
    "",
    "../escape",
    "p000000000001",
    42,
    null,
    undefined,
    { sessionId: session.sessionId },
  ];
  const digest = "a".repeat(64);
  for (const target of targets) {
    await assert.rejects(planReset(driver.deps(scope), target), codeIs("RESET_REFUSED"));
    await assert.rejects(runReset(driver.deps(scope), target, digest), codeIs("RESET_REFUSED"));
    await assert.rejects(rollbackReset(driver.deps(scope), target), codeIs("RESET_REFUSED"));
  }
  assert.throws(() => resetStatus(world.state, [session.sessionId]), codeIs("RESET_REFUSED"));
  assert.throws(() => resetStatus(world.state, "all"), codeIs("RESET_REFUSED"));
  assert.deepEqual(driver.calls, [], "the driver was never reached");
  assert.equal(existsSync(resetsDirOf(world.state)), false);
});

void test("a reset of one session never touches another session's files, lineage, audit or sandbox", async (t) => {
  const world = makeWorld(t, ["one", "two"]);
  const [one, two] = world.sessions;
  assert.ok(one !== undefined && two !== undefined);
  for (const session of world.sessions) {
    seedAudit(world.state, session.sessionId);
  }
  await boundary(world, 0);
  await boundary(world, 1);
  const driver = new FakeDriver([one.sessionId, two.sessionId]);
  scribbleOnFirstStart(driver, one.ws);

  const snapshotOfTwo = () => ({
    workspace: readTree(two.ws),
    checkpoints: readTree(checkpointSessionDirOf(world.state, two.sessionId)),
    lineage: readFileSync(lineageFileOf(world.state, two.sessionId), "utf8"),
    audit: readFileSync(auditFileOf(world.state, two.sessionId), "utf8"),
  });
  const before = snapshotOfTwo();
  const planOne = clean(await planReset(driver.deps({ state: world.state, entry: one.entry }), one.sessionId));
  const result = await runReset(driver.deps({ state: world.state, entry: one.entry }), one.sessionId, planOne.inventory.digest);
  assert.equal(result.outcome, "committed");

  assert.deepEqual(snapshotOfTwo(), before, "session two is byte-identical");
  assert.equal(driver.active.get(two.sessionId), true, "session two's sandbox was not stopped");
  assert.ok(driver.calls.every((call) => !call.includes(two.sessionId)), "no port was called for session two");
  assert.equal(existsSync(resetJournalPathOf(world.state, two.sessionId)), false);
  assert.deepEqual(
    resetStatus(world.state).map((entry) => entry.sessionId),
    [one.sessionId],
  );

  // One session's confirmation cannot run the other's reset.
  const depsTwo = driver.deps({ state: world.state, entry: two.entry });
  await assert.rejects(runReset(depsTwo, two.sessionId, planOne.inventory.digest), codeIs("RESET_REFUSED"));
  await assert.rejects(runReset(depsTwo, one.sessionId, planOne.inventory.digest), codeIs("RESET_REFUSED"));
  assert.deepEqual(snapshotOfTwo(), before);
});

// ---- the reset lock (FF-S-8) and the lease fence (FF-S-10) -----------------------------------------------------------

void test("FF-S-8: a second run, or a rollback, racing a running reset is refused before it changes anything", async (t) => {
  const { session, driver, scope } = await started(t);
  const base = driver.deps(scope);
  let enteredStop: () => void = () => undefined;
  const stopEntered = new Promise<void>((resolve) => {
    enteredStop = resolve;
  });
  let releaseStop: () => void = () => undefined;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const deps: ResetDeps = {
    ...base,
    ports: {
      ...base.ports,
      stopSandbox: async (sessionId) => {
        enteredStop();
        await stopGate;
        await base.ports.stopSandbox(sessionId);
      },
    },
  };
  const plan = clean(await planReset(deps, session.sessionId));
  const running = runReset(deps, session.sessionId, plan.inventory.digest);
  await stopEntered;
  const callsWhileRunning = driver.mutations().length;
  await assert.rejects(runReset(deps, session.sessionId, plan.inventory.digest), codeIs("LOCK_CONFLICT"));
  await assert.rejects(rollbackReset(deps, session.sessionId), codeIs("LOCK_CONFLICT"));
  assert.equal(driver.mutations().length, callsWhileRunning, "the refused calls stopped, started and restored nothing");
  releaseStop();
  assert.equal((await running).outcome, "committed");
  // The lock is released when the run settles: the same confirmation now reports the committed reset instead of conflicting.
  assert.equal((await runReset(deps, session.sessionId, plan.inventory.digest)).outcome, "committed");
});

void test("FF-S-8: the reset lock is released when a run fails, so the rollback can proceed", async (t) => {
  const { session, driver, scope } = await started(t);
  const crashing = driver.deps(scope, {
    afterStep: (step) => {
      if (step === "recreate") {
        throw new Error("simulated crash");
      }
    },
  });
  const plan = clean(await planReset(crashing, session.sessionId));
  await assert.rejects(runReset(crashing, session.sessionId, plan.inventory.digest), /simulated crash/);
  const rolled = await rollbackReset(driver.deps(scope), session.sessionId);
  assert.equal(rolled.outcome, "rolled-back");
});

void test("FF-S-10: a run and a rollback apply the lease fence before any effect; a refused fence changes nothing", async (t) => {
  const { world, session, driver, scope } = await started(t);
  const fenced = driver.deps(scope, {
    fence: () => {
      throw makeRealmError("LEASE_HELD");
    },
  });
  const plan = clean(await planReset(driver.deps(scope), session.sessionId));
  const before = readTree(world.base);
  const mutationsBefore = driver.mutations().length;
  await assert.rejects(runReset(fenced, session.sessionId, plan.inventory.digest), codeIs("LEASE_HELD"));
  assert.equal(existsSync(resetJournalPathOf(world.state, session.sessionId)), false, "no journal was written");
  assert.equal(driver.mutations().length, mutationsBefore, "no port mutated");
  assert.deepEqual(readTree(world.base).filter((entry) => !entry.includes("reset-locks")), before.filter((entry) => !entry.includes("reset-locks")));
  // A rollback is fenced too, and a fence that admits lets the run through.
  await assert.rejects(rollbackReset(fenced, session.sessionId), codeIs("LEASE_HELD"));
  let admitted = 0;
  const admitting = driver.deps(scope, {
    fence: () => {
      admitted += 1;
    },
  });
  assert.equal((await runReset(admitting, session.sessionId, plan.inventory.digest)).outcome, "committed");
  assert.equal(admitted, 1, "the fence runs once, before the first effect, not between steps");
});
