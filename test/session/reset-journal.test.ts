// The Great-Reset journal (E18): atomic publication, refusal of a stale writer, and a strict reader.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { buildInventory, resetIdOf } from "../../src/core/reset-contract.js";
import { resetJournalPathOf, resetsDirOf } from "../../src/session/paths.js";
import { listResetJournals, PENDING_STEPS, ResetJournalStore, type ResetJournal } from "../../src/session/reset-journal.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"1".repeat(64)}`;
const AT = "2026-12-19T10:00:00.000Z";

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

function stateDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-reset-journal-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function journalOf(sessionId: string, patch: Partial<ResetJournal> = {}): ResetJournal {
  const inventory = buildInventory({
    sessionId,
    workspaceRoot: "/work/app",
    workspace: { digest: "a".repeat(64), entries: 2, coverage: "covered" },
    lineage: { records: 1, head: "b".repeat(64), priorReceiptDigest: null },
    audit: { head: null },
    policySha256: "d".repeat(64),
    image: IMAGE,
    scratch: [],
  });
  return {
    schema: 1,
    resetId: resetIdOf(sessionId, inventory.digest),
    sessionId,
    state: "running",
    inventory,
    sandboxWasActive: true,
    steps: PENDING_STEPS,
    audit: { begin: false, end: false },
    startedAt: AT,
    updatedAt: AT,
    ...patch,
  };
}

void test("a journal is published whole and read back unchanged; an absent journal reads as none", (t) => {
  const dir = stateDir(t);
  const store = new ResetJournalStore(dir, "p0123456789ab");
  assert.equal(store.read(), undefined);
  const journal = journalOf("p0123456789ab", {
    state: "rolled-back",
    steps: { ...PENDING_STEPS, stop: "done", snapshot: "done" },
    snapshot: { checkpointId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa", nodeId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa", contentDigest: "c".repeat(64) },
    failure: { step: "recreate", code: "OPENSHELL_START_FAILED" },
    rollbackError: "AGENTOS_STOP_FAILED",
    imageDigest: IMAGE,
    bindingReceiptDigest: "e".repeat(64),
    audit: { begin: true, end: true },
  });
  store.write(journal);
  assert.deepEqual(new ResetJournalStore(dir, "p0123456789ab").read(), journal);
  assert.ok(readFileSync(resetJournalPathOf(dir, "p0123456789ab"), "utf8").endsWith("}\n"));
});

void test("a writer that did not see the current journal is refused instead of overwriting it", (t) => {
  const dir = stateDir(t);
  const id = "p0123456789ab";
  const a = new ResetJournalStore(dir, id);
  assert.equal(a.read(), undefined);
  a.write(journalOf(id));
  // A second process that never read the journal expects none.
  const blind = new ResetJournalStore(dir, id);
  assert.throws(() => {
    blind.write(journalOf(id, { state: "committed" }));
  }, codeIs("WRITE_NOT_ATOMIC"));
  // One that read it may advance it, and the first writer, now stale, may not.
  const b = new ResetJournalStore(dir, id);
  assert.equal(b.read()?.state, "running");
  b.write(journalOf(id, { sandboxWasActive: false }));
  assert.throws(() => {
    a.write(journalOf(id, { state: "rolled-back" }));
  }, codeIs("WRITE_NOT_ATOMIC"));
  assert.equal(new ResetJournalStore(dir, id).read()?.sandboxWasActive, false);
});

void test("a journal that is malformed, tampered, over another session or a link is refused", (t) => {
  const dir = stateDir(t);
  const id = "p0123456789ab";
  const other = "p0123456789ac";
  mkdirSync(resetsDirOf(dir), { recursive: true });
  const path = resetJournalPathOf(dir, id);

  writeFileSync(path, "{not json");
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("SCHEMA_INVALID"));

  const good = journalOf(id);
  writeFileSync(path, JSON.stringify({ ...good, surprise: 1 }));
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("SCHEMA_INVALID"));

  writeFileSync(path, JSON.stringify({ ...good, steps: { ...good.steps, stop: "skipped" } }));
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("SCHEMA_INVALID"));

  writeFileSync(path, JSON.stringify({ ...good, failure: { step: "teleport", code: "RESET_REFUSED" } }));
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("SCHEMA_INVALID"));

  // An inventory edited without its digest.
  writeFileSync(path, JSON.stringify({ ...good, inventory: { ...good.inventory, image: IMAGE.replace(/1/g, "2") } }));
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("SCHEMA_INVALID"));

  // A valid journal under another session's file name.
  writeFileSync(path, JSON.stringify(good));
  copyFileSync(path, resetJournalPathOf(dir, other));
  assert.throws(() => new ResetJournalStore(dir, other).read(), codeIs("SCHEMA_INVALID"));

  rmSync(path);
  writeFileSync(join(dir, "elsewhere.json"), JSON.stringify(good));
  symlinkSync(join(dir, "elsewhere.json"), path);
  assert.throws(() => new ResetJournalStore(dir, id).read(), codeIs("PATH_ESCAPE"));
});

void test("the status listing reads every session's journal in id order and skips files that are not journals", (t) => {
  const dir = stateDir(t);
  assert.deepEqual(listResetJournals(dir), [], "an absent directory has none");
  for (const id of ["p000000000002", "p000000000001"]) {
    const store = new ResetJournalStore(dir, id);
    assert.equal(store.read(), undefined);
    store.write(journalOf(id));
  }
  writeFileSync(join(resetsDirOf(dir), "notes.txt"), "not a journal");
  writeFileSync(join(resetsDirOf(dir), ".hidden.json"), "{}");
  assert.deepEqual(
    listResetJournals(dir).map((journal) => journal.sessionId),
    ["p000000000001", "p000000000002"],
  );
});
