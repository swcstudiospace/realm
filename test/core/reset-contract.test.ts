// The Great-Reset contract (E18): the inventory and receipt documents, their digests, and the one rule that names a target.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import {
  buildInventory,
  isPreservationInventory,
  isResetReceipt,
  issueResetReceipt,
  parseResetTarget,
  resetIdOf,
  verifyResetReceipt,
  workspaceEntriesDigest,
  type InventoryBody,
  type ResetReceiptInput,
} from "../../src/core/reset-contract.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"1".repeat(64)}`;

function body(overrides: Partial<InventoryBody> = {}): InventoryBody {
  return {
    sessionId: "p0123456789ab",
    workspaceRoot: "/work/app",
    workspace: { digest: "a".repeat(64), entries: 3, coverage: "covered" },
    lineage: { records: 2, head: "b".repeat(64), priorReceiptDigest: null },
    audit: { head: `7:${"c".repeat(64)}` },
    policySha256: "d".repeat(64),
    image: IMAGE,
    scratch: [],
    ...overrides,
  };
}

function receiptInput(overrides: Partial<ResetReceiptInput> = {}): ResetReceiptInput {
  return {
    resetId: resetIdOf("p0123456789ab", "e".repeat(64)),
    sessionId: "p0123456789ab",
    workspaceRoot: "/work/app",
    inventoryDigest: "e".repeat(64),
    snapshot: { checkpointId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa", contentDigest: "f".repeat(64) },
    lineageNode: { id: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa:3", hash: "9".repeat(64) },
    bindingReceiptDigest: "8".repeat(64),
    imageDigest: IMAGE,
    completedAt: new Date("2026-12-19T10:00:00.000Z"),
    ...overrides,
  };
}

void test("an inventory digest is reproducible and independent of the order scratch items were gathered in", () => {
  const items = [
    { name: "b.db", sha256: "1".repeat(64) },
    { name: "a.db", sha256: "2".repeat(64) },
  ];
  const one = buildInventory(body({ scratch: items }));
  const two = buildInventory(body({ scratch: [...items].reverse() }));
  assert.equal(one.digest, two.digest);
  assert.deepEqual(
    one.scratch.map((item) => item.name),
    ["a.db", "b.db"],
  );
  assert.equal(isPreservationInventory(JSON.parse(JSON.stringify(one))), true, "it survives a JSON round trip");
});

void test("every preserved fact is covered by the inventory digest", () => {
  const base = buildInventory(body());
  const variants: readonly Partial<InventoryBody>[] = [
    { sessionId: "p0123456789ac" },
    { workspaceRoot: "/work/other" },
    { workspace: { digest: "0".repeat(64), entries: 3, coverage: "covered" } },
    { workspace: { digest: "a".repeat(64), entries: 4, coverage: "covered" } },
    { workspace: { digest: "a".repeat(64), entries: 3, coverage: "uncovered" } },
    { lineage: { records: 3, head: "b".repeat(64), priorReceiptDigest: null } },
    { lineage: { records: 2, head: "0".repeat(64), priorReceiptDigest: null } },
    { lineage: { records: 2, head: "b".repeat(64), priorReceiptDigest: "7".repeat(64) } },
    { audit: { head: null } },
    { audit: { head: `8:${"c".repeat(64)}` } },
    { policySha256: "0".repeat(64) },
    { image: `registry.example.com/realm/workload@sha256:${"2".repeat(64)}` },
    { scratch: [{ name: "x", sha256: "1".repeat(64) }] },
  ];
  for (const variant of variants) {
    assert.notEqual(buildInventory(body(variant)).digest, base.digest, JSON.stringify(variant));
  }
});

void test("an inventory that was edited, extended or malformed is not an inventory", () => {
  const inventory = buildInventory(body());
  assert.equal(isPreservationInventory(inventory), true);
  assert.equal(isPreservationInventory({ ...inventory, image: IMAGE.replace(/1/g, "2") }), false, "edited without the digest");
  assert.equal(isPreservationInventory({ ...inventory, extra: 1 }), false);
  assert.equal(isPreservationInventory({ ...inventory, contractVersion: "2.0" }), false);
  assert.equal(isPreservationInventory({ ...inventory, workspaceRoot: "relative" }), false);
  assert.equal(isPreservationInventory({ ...inventory, image: "registry.example.com/realm/workload:latest" }), false);
  assert.equal(isPreservationInventory({ ...inventory, audit: { head: "no-head" } }), false);
  assert.equal(isPreservationInventory(null), false);
  assert.equal(isPreservationInventory([inventory]), false);
});

void test("the workspace entries digest tells two trees apart by any entry field", () => {
  const entry = { path: "a.txt", type: "file", mode: 0o644, size: 5, sha256: "a".repeat(64) };
  const base = workspaceEntriesDigest([entry]);
  assert.equal(workspaceEntriesDigest([{ ...entry }]), base);
  for (const changed of [{ path: "b.txt" }, { mode: 0o600 }, { size: 6 }, { sha256: "b".repeat(64) }, { type: "symlink" }]) {
    assert.notEqual(workspaceEntriesDigest([{ ...entry, ...changed }]), base, JSON.stringify(changed));
  }
  assert.notEqual(workspaceEntriesDigest([]), base);
});

void test("a reset id is a function of the session and the confirmed inventory", () => {
  const id = resetIdOf("p0123456789ab", "e".repeat(64));
  assert.match(id, /^rst-[0-9a-f]{24}$/);
  assert.equal(resetIdOf("p0123456789ab", "e".repeat(64)), id);
  assert.notEqual(resetIdOf("p0123456789ac", "e".repeat(64)), id);
  assert.notEqual(resetIdOf("p0123456789ab", "d".repeat(64)), id);
});

void test("a reset receipt verifies, and any edit, wrong session or wrong inventory is refused", () => {
  const receipt = issueResetReceipt(receiptInput());
  assert.equal(isResetReceipt(receipt), true);
  const expected = { sessionId: "p0123456789ab", workspaceRoot: "/work/app", inventoryDigest: "e".repeat(64) };
  assert.deepEqual(
    [verifyResetReceipt(receipt, expected).accepted, verifyResetReceipt(receipt, expected).reason],
    [true, "accepted"],
  );
  assert.equal(verifyResetReceipt(JSON.parse(JSON.stringify(receipt)), { sessionId: expected.sessionId, workspaceRoot: expected.workspaceRoot }).accepted, true);
  assert.equal(verifyResetReceipt({ ...receipt, bindingReceiptDigest: "7".repeat(64) }, expected).reason, "digest-mismatch");
  assert.equal(verifyResetReceipt({ ...receipt, completedAt: "2026-12-19T10:00:01.000Z" }, expected).reason, "digest-mismatch");
  assert.equal(verifyResetReceipt(receipt, { ...expected, sessionId: "p0123456789ac" }).reason, "binding-mismatch");
  assert.equal(verifyResetReceipt(receipt, { ...expected, workspaceRoot: "/work/other" }).reason, "binding-mismatch");
  assert.equal(verifyResetReceipt(receipt, { ...expected, inventoryDigest: "d".repeat(64) }).reason, "binding-mismatch");
  assert.equal(verifyResetReceipt({ ...receipt, extra: true }, expected).reason, "malformed");
  assert.equal(verifyResetReceipt(null, expected).reason, "malformed");
  assert.equal(verifyResetReceipt("receipt", expected).reason, "malformed");
});

void test("a receipt that could not verify is never issued", () => {
  assert.throws(() => issueResetReceipt(receiptInput({ completedAt: new Date("not a date") })), (error: unknown) => error instanceof RealmError && error.code === "RESET_REFUSED");
  assert.throws(() => issueResetReceipt(receiptInput({ resetId: "not-a-reset-id" })), (error: unknown) => error instanceof RealmError && error.code === "RESET_REFUSED");
  assert.throws(() => issueResetReceipt(receiptInput({ imageDigest: "registry.example.com/realm/workload:latest" })), (error: unknown) => error instanceof RealmError && error.code === "RESET_REFUSED");
});

void test("a target is exactly one session id; a list, a wildcard and a set word are refused", () => {
  assert.equal(parseResetTarget("p0123456789ab"), "p0123456789ab");
  assert.equal(parseResetTarget("session_1-a"), "session_1-a");
  const refused: readonly unknown[] = [
    ["p0123456789ab"],
    "p0123456789ab,p0123456789ac",
    "p0123456789ab p0123456789ac",
    "*",
    "p*",
    "?",
    "all",
    "ALL",
    "Estate",
    "fleet",
    "none",
    "",
    "-leading-dash",
    "a/b",
    "..",
    7,
    null,
    undefined,
    {},
  ];
  for (const target of refused) {
    assert.throws(() => parseResetTarget(target), (error: unknown) => error instanceof RealmError && error.code === "RESET_REFUSED", JSON.stringify(target));
  }
});
