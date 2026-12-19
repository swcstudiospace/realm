import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../../src/contract/validate.js";
import { createEventBus } from "../../src/core/events.js";
import { RealmStateMachine } from "../../src/core/state-machine.js";
import { writeCallDigestOf } from "../../src/audit/checkpoint-chain.js";
import { LockTable } from "../../src/fs/locks.js";
import { bindRoot, type PinnedRoot } from "../../src/fs/root.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { capturePreImage } from "../../src/rollback/store.js";
import { type SandboxRunning } from "../../src/session/checkpoint.js";
import { checkpointDirOf, checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry } from "../../src/session/workspace-registry.js";
import { createBudgetGate, type BudgetGate } from "../../src/budgets/gate.js";
import { type DispatcherController, ToolDispatcher } from "../../src/tools/dispatch.js";
import { ADVISORY, refusal } from "../support/fake-tools.js";

// Phase 91 command suite (edit, checkpoint_create/restore/list, rollback) driven behaviourally
// through ToolDispatcher.call over a real workspace, real locks and the real audit log.
// The local harness exists because makeHarness's fixed session id cannot derive a workspace
// entry (workspaceEntryOf requires the id derived from the pinned root); here the session id
// is that derived id and the checkpoint entry plus stopped-sandbox predicate are injected
// through the dispatcher's Phase 91 seams, so checkpoint calls run against a stopped sandbox
// while the controller itself sits in active (the state the file and rollback tools need).

const CLOCK = "2026-10-21T09:30:00.000Z";
const GENESIS = "0".repeat(64);

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

interface Suite {
  readonly ws: string;
  readonly stateDir: string;
  readonly sessionId: string;
  readonly root: PinnedRoot;
  readonly dispatcher: ToolDispatcher;
  doc(): string;
  auditLines(): Record<string, unknown>[];
}

interface SuiteOptions {
  // Omit the injected checkpointEntry, so #checkpointScope falls back to the
  // stored registry entry (or, with storeEntry false, to the derived entry).
  readonly injectEntry?: boolean;
  // Skip writing the registry entry writeWorkspaceEntry would store.
  readonly storeEntry?: boolean;
  // Omit the injected sandboxRunning predicate, so the dispatcher's default
  // (any state but unbound is running) is the one the library consults.
  readonly injectSandboxRunning?: boolean;
  // Leave the machine unbound instead of driving it connecting -> active.
  readonly startActive?: boolean;
  // The session's runtime budget gate, handed to the dispatcher as the composition root does.
  readonly budgets?: BudgetGate;
}

function makeSuite(
  t: TestContext,
  sandboxRunning: SandboxRunning = () => false,
  policy: Policy = ADVISORY,
  options: SuiteOptions = {},
): Suite {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-command-suite-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "doc.txt"), "original");
  writeFileSync(join(ws, "sub", "nested.txt"), "nested");
  const stateDir = join(base, "state");
  const root = bindRoot(ws);
  const sessionId = sessionIdOfWorkspace(root.realPath);
  const storedEntry = options.storeEntry === false ? undefined : writeWorkspaceEntry(stateDir, root, sessionId);

  const events = createEventBus();
  const machine = new RealmStateMachine(sessionId, events, () => new Date(CLOCK));
  if (options.startActive !== false) {
    machine.transition("connecting", "suite setup");
    machine.transition("active", "suite setup");
  }
  const controller: DispatcherController = {
    events,
    snapshot: () => machine.snapshot(),
    mutationGate: () => gateMutation(policy, machine.snapshot().state),
    create: () => Promise.resolve(machine.snapshot()),
  };

  const dispatcher = new ToolDispatcher({
    sessionId,
    boundRoot: root,
    policy,
    controller,
    locks: new LockTable(),
    stateDir,
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    ...(options.injectEntry === false || storedEntry === undefined ? {} : { checkpointEntry: storedEntry }),
    ...(options.injectSandboxRunning === false ? {} : { sandboxRunning }),
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  });

  const auditLines = (): Record<string, unknown>[] => {
    const file = join(stateDir, "audit", `${sessionId}.jsonl`);
    if (!existsSync(file)) {
      return [];
    }
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };

  return {
    ws,
    stateDir,
    sessionId,
    root,
    dispatcher,
    doc: () => readFileSync(join(ws, "doc.txt"), "utf8"),
    auditLines,
  };
}

// Writes the valid hash-chained ledger planRollback reads, records seq 1..N in array order.
// An entry's `wrote` is the content the audited write left at the path: the record's call digest is then the one of that write,
// which rollback replay compares with the file before reversing the step.
interface ChainEntry {
  readonly tool: string;
  readonly correlationId: string;
  readonly wrote?: { readonly path: string; readonly content: string };
}

function writeChain(s: Suite, entries: readonly ChainEntry[]): void {
  const dir = join(s.stateDir, "ledger");
  mkdirSync(dir, { recursive: true });
  let prev = GENESIS;
  const lines: string[] = [];
  entries.forEach((entry, index) => {
    const record = {
      at: "2026-01-01T00:00:00.000Z",
      sessionId: s.sessionId,
      correlationId: entry.correlationId,
      tool: entry.tool,
      outcome: "ok",
      call:
        entry.wrote === undefined
          ? sha256Hex(entry.correlationId)
          : writeCallDigestOf(entry.wrote.path, Buffer.byteLength(entry.wrote.content, "utf8"), sha256Hex(entry.wrote.content)),
      auditSeq: index + 1,
      seq: index + 1,
      prev,
    };
    const text = JSON.stringify(record);
    lines.push(text);
    prev = sha256Hex(text);
  });
  writeFileSync(join(s.stateDir, "ledger", `${s.sessionId}.chain.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

// Seeds the two-write chain the rollback tests replay: seq 1 overwrote doc.txt (pre-image
// "original"), seq 2 created other.txt (no pre-image, so its step deletes). On disk both
// files currently hold their post-write bytes.
function seedRollbackChain(s: Suite): void {
  writeChain(s, [
    { tool: "write", correlationId: "c1", wrote: { path: "doc.txt", content: "changed" } },
    { tool: "write", correlationId: "c2", wrote: { path: "other.txt", content: "created" } },
  ]);
  capturePreImage({
    stateDir: s.stateDir,
    sessionId: s.sessionId,
    correlationId: "c1",
    path: "doc.txt",
    preImage: Buffer.from("original"),
    existed: true,
    tooLarge: false,
  });
  capturePreImage({
    stateDir: s.stateDir,
    sessionId: s.sessionId,
    correlationId: "c2",
    path: "other.txt",
    preImage: null,
    existed: false,
    tooLarge: false,
  });
  writeFileSync(join(s.ws, "doc.txt"), "changed", "utf8");
  writeFileSync(join(s.ws, "other.txt"), "created", "utf8");
}

void test("edit: a single occurrence is replaced and the new digest is returned", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "hello brave world", "utf8");
  const outcome = await s.dispatcher.call({ edit: { path: "doc.txt", find: "brave", replace: "new" } });
  if (outcome.outcome !== "done" || outcome.tool !== "edit") {
    assert.fail("expected a done edit");
  }
  assert.equal(s.doc(), "hello new world");
  assert.equal(outcome.value.sha256, sha256Hex("hello new world"));
  assert.equal(outcome.value.bytes, Buffer.byteLength("hello new world", "utf8"));
  assert.equal(outcome.value.warning, null);
  // The outer edit pair frames the call under the edit tool name.
  const editLines = s.auditLines().filter((line) => line["tool"] === "edit");
  assert.deepEqual(
    editLines.map((line) => [line["phase"], line["outcome"], line["path"]]),
    [
      ["admission", "ok", "doc.txt"],
      ["result", "ok", "doc.txt"],
    ],
  );
});

void test("edit: a matching ifMatchSha256 lets the anchored replace land", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "alpha beta", "utf8");
  const outcome = await s.dispatcher.call({
    edit: { path: "doc.txt", find: "beta", replace: "gamma", ifMatchSha256: sha256Hex("alpha beta") },
  });
  if (outcome.outcome !== "done" || outcome.tool !== "edit") {
    assert.fail("expected a done edit");
  }
  assert.equal(s.doc(), "alpha gamma");
  assert.equal(outcome.value.sha256, sha256Hex("alpha gamma"));
});

void test("edit: a find that is absent refuses SCHEMA_INVALID and writes nothing", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "hello world", "utf8");
  const outcome = await s.dispatcher.call({ edit: { path: "doc.txt", find: "absent", replace: "x" } });
  assert.equal(outcome.outcome, "refused");
  assert.deepEqual(outcome, refusal("edit", "SCHEMA_INVALID", false));
  assert.equal(s.doc(), "hello world");
});

void test("edit: a find occurring twice refuses SCHEMA_INVALID and writes nothing", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "repeat and repeat", "utf8");
  const outcome = await s.dispatcher.call({ edit: { path: "doc.txt", find: "repeat", replace: "once" } });
  assert.deepEqual(outcome, refusal("edit", "SCHEMA_INVALID", false));
  assert.equal(s.doc(), "repeat and repeat");
});

void test("edit: an absent target refuses SCHEMA_INVALID", async (t) => {
  const s = makeSuite(t);
  const outcome = await s.dispatcher.call({ edit: { path: "missing.txt", find: "x", replace: "y" } });
  assert.deepEqual(outcome, refusal("edit", "SCHEMA_INVALID", false));
  assert.equal(existsSync(join(s.ws, "missing.txt")), false);
});

void test("edit: a binary target refuses SCHEMA_INVALID", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "bin.dat"), Buffer.from([0xff, 0xfe, 0x61, 0x62]));
  const outcome = await s.dispatcher.call({ edit: { path: "bin.dat", find: "a", replace: "z" } });
  assert.deepEqual(outcome, refusal("edit", "SCHEMA_INVALID", false));
  assert.deepEqual(readFileSync(join(s.ws, "bin.dat")), Buffer.from([0xff, 0xfe, 0x61, 0x62]));
});

void test("edit: a target past the read cap refuses POLICY_DENIED", async (t) => {
  const s = makeSuite(t);
  const oversized = "a".repeat(1_048_577);
  writeFileSync(join(s.ws, "big.txt"), oversized, "utf8");
  const outcome = await s.dispatcher.call({ edit: { path: "big.txt", find: "aaa", replace: "b" } });
  assert.deepEqual(outcome, refusal("edit", "POLICY_DENIED", false));
  assert.equal(readFileSync(join(s.ws, "big.txt"), "utf8"), oversized);
});

void test("edit: a mismatched ifMatchSha256 refuses LOCK_CONFLICT and writes nothing", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "hello brave world", "utf8");
  const outcome = await s.dispatcher.call({
    edit: { path: "doc.txt", find: "brave", replace: "new", ifMatchSha256: sha256Hex("some other content") },
  });
  assert.deepEqual(outcome, refusal("edit", "LOCK_CONFLICT", true));
  assert.equal(s.doc(), "hello brave world");
});

void test("checkpoint_create: a stopped sandbox snapshots the workspace between an audit pair", async (t) => {
  const s = makeSuite(t);
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  assert.equal(outcome.value.id, "cp1");
  assert.ok(outcome.value.entries >= 2, "manifest counts at least doc.txt and sub/nested.txt");
  assert.deepEqual(outcome.value.warnings, []);
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), true);
  const lines = s.auditLines().filter((line) => line["tool"] === "checkpoint_create");
  assert.deepEqual(
    lines.map((line) => [line["phase"], line["outcome"]]),
    [
      ["admission", "ok"],
      ["result", "ok"],
    ],
  );
});

const MIB = 1024 * 1024;

function diskGate(footprintBytes: number): { readonly gate: BudgetGate; readonly breaches: { readonly dimension: string; readonly level: string; readonly observed: number }[] } {
  const breaches: { readonly dimension: string; readonly level: string; readonly observed: number }[] = [];
  const gate = createBudgetGate({
    budgets: { diskMb: 1, softRatio: 0.8 },
    reporter: {
      report: (breach) => {
        breaches.push(breach);
      },
      forecast: () => undefined,
    },
    measureDiskBytes: () => Promise.resolve(footprintBytes),
  });
  return { gate, breaches };
}

void test("checkpoint_create: a snapshot that would take the footprint over diskMb is admitted through the budget gate and refused BUDGET_EXCEEDED, copying nothing", async (t) => {
  const { gate, breaches } = diskGate(MIB);
  const s = makeSuite(t, () => false, ADVISORY, { budgets: gate });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  assert.deepEqual(outcome, refusal("checkpoint_create", "BUDGET_EXCEEDED", false));
  assert.equal(breaches.length, 1);
  assert.equal(breaches[0]?.dimension, "diskMb");
  assert.equal(breaches[0].level, "hard");
  assert.ok(breaches[0].observed > 1, "the projected footprint includes the workspace bytes the snapshot would add");
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), false);
});

void test("checkpoint_create: a snapshot that stays inside diskMb passes the budget gate and lands", async (t) => {
  const { gate, breaches } = diskGate(0);
  const s = makeSuite(t, () => false, ADVISORY, { budgets: gate });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  assert.equal(outcome.outcome, "done");
  assert.deepEqual(breaches, []);
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), true);
});

void test("checkpoint_create: a running sandbox is refused LOCK_CONFLICT before anything is copied", async (t) => {
  const s = makeSuite(t, () => true);
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  assert.deepEqual(outcome, refusal("checkpoint_create", "LOCK_CONFLICT", true));
  assert.equal(existsSync(checkpointDirOf(s.stateDir, s.sessionId, "cp1")), false);
});

void test("checkpoint_restore: the workspace returns to the checkpointed tree", async (t) => {
  const s = makeSuite(t);
  writeFileSync(join(s.ws, "doc.txt"), "before", "utf8");
  const created = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (created.outcome !== "done" || created.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  writeFileSync(join(s.ws, "doc.txt"), "after", "utf8");
  writeFileSync(join(s.ws, "extra.txt"), "extra", "utf8");
  rmSync(join(s.ws, "sub", "nested.txt"));
  const outcome = await s.dispatcher.call({ checkpoint_restore: { id: "cp1" } });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_restore") {
    assert.fail("expected a done checkpoint_restore");
  }
  assert.equal(outcome.value.id, "cp1");
  assert.equal(outcome.value.entries, created.value.entries);
  assert.deepEqual(outcome.value.warnings, []);
  assert.equal(s.doc(), "before");
  assert.equal(existsSync(join(s.ws, "extra.txt")), false);
  assert.equal(readFileSync(join(s.ws, "sub", "nested.txt"), "utf8"), "nested");
});

void test("checkpoint_list: a complete checkpoint and a manifest-less partial are both listed", async (t) => {
  const s = makeSuite(t);
  const created = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (created.outcome !== "done" || created.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  const partialDir = join(checkpointSessionDirOf(s.stateDir, s.sessionId), "partial1");
  mkdirSync(partialDir, { recursive: true });
  writeFileSync(join(partialDir, "held"), "incomplete", "utf8");

  const outcome = await s.dispatcher.call({ checkpoint_list: {} });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_list") {
    assert.fail("expected a done checkpoint_list");
  }
  const complete = outcome.value.checkpoints.find((record) => record.id === "cp1");
  const partial = outcome.value.checkpoints.find((record) => record.id === "partial1");
  assert.ok(complete, "the created checkpoint is listed");
  assert.equal(complete.complete, true);
  assert.ok(complete.bytes > 0);
  assert.ok(partial, "the partial directory is listed");
  assert.equal(partial.complete, false);
});

void test("rollback dryRun by seq: the plan is returned and nothing mutates", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const outcome = await s.dispatcher.call({ rollback: { seq: 0, dryRun: true } });
  if (outcome.outcome !== "done" || outcome.tool !== "rollback") {
    assert.fail("expected a done rollback");
  }
  if (!outcome.value.dryRun) {
    assert.fail("expected a dry-run plan");
  }
  assert.equal(outcome.value.plan.toSeq, 0);
  assert.equal(outcome.value.plan.headSeq, 2);
  assert.deepEqual(outcome.value.plan.steps, [
    { kind: "delete-created", seq: 2, correlationId: "c2", path: "other.txt" },
    { kind: "restore", seq: 1, correlationId: "c1", path: "doc.txt" },
  ]);
  assert.equal(outcome.value.plan.blockedAt, null);
  assert.deepEqual(outcome.value.plan.pending, []);
  assert.equal(s.doc(), "changed");
  assert.equal(existsSync(join(s.ws, "other.txt")), true);
});

void test("rollback execute by seq: pre-images are restored and created files deleted", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const outcome = await s.dispatcher.call({ rollback: { seq: 0 } });
  if (outcome.outcome !== "done" || outcome.tool !== "rollback") {
    assert.fail("expected a done rollback");
  }
  if (outcome.value.dryRun) {
    assert.fail("expected an executed receipt");
  }
  assert.deepEqual(outcome.value.receipt.done, [
    { seq: 2, kind: "delete-created" },
    { seq: 1, kind: "restore" },
  ]);
  assert.equal(outcome.value.receipt.blockedAt, null);
  assert.deepEqual(outcome.value.receipt.pending, []);
  assert.equal(s.doc(), "original");
  assert.equal(existsSync(join(s.ws, "other.txt")), false);
  // The replay restore lands as a fresh write call through this dispatcher.
  assert.ok(
    s.auditLines().some((line) => line["tool"] === "write" && line["phase"] === "result" && line["outcome"] === "ok"),
  );
  assert.ok(
    s.auditLines().some((line) => line["tool"] === "rollback" && line["phase"] === "result" && line["outcome"] === "ok"),
  );
});

void test("rollback by correlationId: the addressed call resolves to the same target as its seq", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const outcome = await s.dispatcher.call({ rollback: { correlationId: "c2", dryRun: true } });
  if (outcome.outcome !== "done" || outcome.tool !== "rollback") {
    assert.fail("expected a done rollback");
  }
  if (!outcome.value.dryRun) {
    assert.fail("expected a dry-run plan");
  }
  // c2 is seq 2, so the walk stops before it: toSeq 1 and only its own step runs.
  assert.equal(outcome.value.plan.toSeq, 1);
  assert.deepEqual(outcome.value.plan.steps, [
    { kind: "delete-created", seq: 2, correlationId: "c2", path: "other.txt" },
  ]);
  assert.equal(s.doc(), "changed");
});

void test("rollback by an unknown correlationId refuses ROLLBACK_REFUSED", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const outcome = await s.dispatcher.call({ rollback: { correlationId: "nope", dryRun: true } });
  assert.deepEqual(outcome, refusal("rollback", "ROLLBACK_REFUSED", false));
  assert.equal(s.doc(), "changed");
});

void test("rollback addressing: both seq and correlationId, or neither, refuse SCHEMA_INVALID", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const both = await s.dispatcher.call({ rollback: { seq: 0, correlationId: "c1" } });
  assert.deepEqual(both, refusal("rollback", "SCHEMA_INVALID", false));
  const neither = await s.dispatcher.call({ rollback: {} });
  assert.deepEqual(neither, refusal("rollback", "SCHEMA_INVALID", false));
  assert.equal(s.doc(), "changed");
});

void test("checkpoint_create: with no entry injected the stored registry entry is used", async (t) => {
  // #checkpointScope fallback 1: checkpointEntry absent, readWorkspaceEntry hits.
  const s = makeSuite(t, () => false, ADVISORY, { injectEntry: false });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  assert.equal(outcome.value.id, "cp1");
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), true);
});

void test("checkpoint_create: with no entry injected or stored the derived entry is used", async (t) => {
  // #checkpointScope fallback 2: readWorkspaceEntry misses, workspaceEntryOf derives
  // the entry from the bound root and the (derived) session id.
  const s = makeSuite(t, () => false, ADVISORY, { injectEntry: false, storeEntry: false });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  assert.equal(outcome.value.id, "cp1");
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), true);
});

void test("checkpoint_create: the default sandbox predicate counts an active controller as running", async (t) => {
  // No sandboxRunning injected: the dispatcher's own predicate (any state but
  // unbound is running) refuses the snapshot before anything is copied.
  const s = makeSuite(t, () => false, ADVISORY, { injectSandboxRunning: false });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  assert.deepEqual(outcome, refusal("checkpoint_create", "LOCK_CONFLICT", true));
  assert.equal(existsSync(checkpointDirOf(s.stateDir, s.sessionId, "cp1")), false);
});

void test("checkpoint_create: the default sandbox predicate counts an unbound controller as stopped", async (t) => {
  const s = makeSuite(t, () => false, ADVISORY, { injectSandboxRunning: false, startActive: false });
  const outcome = await s.dispatcher.call({ checkpoint_create: { id: "cp1" } });
  if (outcome.outcome !== "done" || outcome.tool !== "checkpoint_create") {
    assert.fail("expected a done checkpoint_create");
  }
  assert.equal(outcome.value.id, "cp1");
  assert.equal(existsSync(join(checkpointDirOf(s.stateDir, s.sessionId, "cp1"), "manifest.json")), true);
});

void test("rollback dryRun: an unrestorable exec step ends the plan as blockedAt, the rest pending", async (t) => {
  const s = makeSuite(t);
  writeChain(s, [
    { tool: "write", correlationId: "c1" },
    { tool: "exec", correlationId: "cx" },
  ]);
  const outcome = await s.dispatcher.call({ rollback: { seq: 0, dryRun: true } });
  if (outcome.outcome !== "done" || outcome.tool !== "rollback") {
    assert.fail("expected a done rollback");
  }
  if (!outcome.value.dryRun) {
    assert.fail("expected a dry-run plan");
  }
  assert.deepEqual(outcome.value.plan.steps, []);
  assert.deepEqual(outcome.value.plan.blockedAt, {
    seq: 2,
    correlationId: "cx",
    tool: "exec",
    reason: "tool exec has no inverse: replay stops here",
  });
  assert.deepEqual(outcome.value.plan.pending, [1]);
  assert.equal(s.doc(), "original", "a dry run mutates nothing");
});

void test("rollback execute: the replayed restore write carries the call's full attribution", async (t) => {
  // #replayDeps principal-with-did plus upId/graphId/tenancy spreads, read back
  // on the fresh write call the restore replays through this dispatcher.
  const s = makeSuite(t);
  seedRollbackChain(s);
  const did = `did:key:z${"1".repeat(32)}`;
  const outcome = await s.dispatcher.call(
    { rollback: { seq: 0 } },
    {
      correlationId: "rb-full",
      upId: "up-1",
      graphId: "graph-1",
      tenancy: { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-1" } },
      principal: { host: "test-host", kid: "key1", did },
    },
  );
  if (outcome.outcome !== "done" || outcome.tool !== "rollback" || outcome.value.dryRun) {
    assert.fail("expected an executed rollback");
  }
  assert.equal(s.doc(), "original");
  assert.equal(existsSync(join(s.ws, "other.txt")), false);
  const replayWrites = s.auditLines().filter((line) => line["tool"] === "write");
  assert.equal(replayWrites.length, 2, "the restore write is admitted and reported");
  for (const line of replayWrites) {
    assert.equal(line["upId"], "up-1");
    assert.equal(line["graphId"], "graph-1");
    assert.deepEqual(line["tenancy"], { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-1" } });
    assert.equal(line["host"], "test-host");
    assert.equal(line["kid"], "key1");
    assert.equal(line["did"], did);
  }
});

void test("rollback execute: a principal without did replays under host and kid only", async (t) => {
  const s = makeSuite(t);
  seedRollbackChain(s);
  const outcome = await s.dispatcher.call(
    { rollback: { seq: 0 } },
    { correlationId: "rb-nodid", principal: { host: "test-host", kid: "key1" } },
  );
  if (outcome.outcome !== "done" || outcome.tool !== "rollback" || outcome.value.dryRun) {
    assert.fail("expected an executed rollback");
  }
  assert.equal(s.doc(), "original");
  const replayWrites = s.auditLines().filter((line) => line["tool"] === "write");
  assert.equal(replayWrites.length, 2);
  for (const line of replayWrites) {
    assert.equal(line["host"], "test-host");
    assert.equal(line["kid"], "key1");
    assert.equal("did" in line, false);
  }
});
