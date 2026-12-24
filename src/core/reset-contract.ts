// The published Great-Reset contract (Realm 20, E18, SPE-51402): the preservation inventory a reset must prove clean
// before anything is destroyed, the reset receipt that closes a committed reset, the fixed step order, and the one rule
// that names the target of a reset. The module is pure: it reads no environment, no clock and no filesystem. The
// machinery that gathers the facts and runs the steps is src/session/reset.ts.
//
// Both documents are self-verifying in the style of src/core/binding-receipt.ts: the digest is a domain-separated sha256
// over the canonical form of the body (sorted keys, no whitespace), so any consumer recomputes it from the document
// alone. The digest proves that a document is unchanged since it was built, not who built it: whoever can write the
// document can recompute its digest. The inventory digest is the confirmation value `realm reset run --confirm` takes, so
// a plan that went stale (any fact in the inventory changed) can never be run.

import { createHash } from "node:crypto";
import { makeRealmError } from "./errors.js";

const RESET_INVENTORY_CONTRACT_ID = "realm-reset-inventory";
const RESET_RECEIPT_CONTRACT_ID = "realm-reset-receipt";
// Bump only with a change to the inventory shape, the receipt shape or their digest bodies; a verifier accepts exactly the
// version it publishes.
const RESET_CONTRACT_VERSION = "1.0";

// The steps of one reset, in order. The sandbox is stopped before the snapshot because the checkpoint library refuses a
// snapshot or a restore while a sandbox runs (src/session/checkpoint.ts); the restore comes after the recreate because
// only the fresh sandbox's start can change the workspace, and it re-stops the sandbox when it has to put the tree back.
export const RESET_STEPS = ["stop", "snapshot", "recreate", "restore", "verify", "commit"] as const;
// One step of a Great-Reset run, in order.
export type ResetStep = (typeof RESET_STEPS)[number];

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RESET_ID = /^rst-[0-9a-f]{24}$/;
const AUDIT_HEAD = /^[1-9][0-9]*:[0-9a-f]{64}$/;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,140}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A digest-pinned image reference: a name, then @sha256: and the 64 hex digits.
const PINNED_IMAGE = /^[^\s@]{1,256}@sha256:[0-9a-f]{64}$/;
const SCRATCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SCRATCH_ITEMS = 256;
// Words that name a set of sessions, never one. A session id is a safe-set string, so these would otherwise pass as ids.
const SET_WORDS: readonly string[] = ["all", "any", "every", "everything", "estate", "fleet", "global", "none", "null", "undefined"];

// Canonical JSON: object keys sorted at every depth, no whitespace, undefined read as null (the rule of
// src/core/binding-receipt.ts; each module keeps its own copy of the pattern).
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  if (value === undefined) {
    return "null";
  }
  return JSON.stringify(value);
}

// A domain-separated sha256 over the canonical form: the kind names the digest family.
function digestOf(domain: string, payload: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(canonicalJson({ kind: domain, ...payload }), "utf8").digest("hex");
}

// The digest of a workspace's manifest entries (src/session/checkpoint-manifest.ts ManifestEntry): the content identity of a tree.
// The same function digests the entries a scan read from the workspace and the entries a checkpoint's manifest recorded,
// so two trees are the same content exactly when their digests are equal.
export function workspaceEntriesDigest(entries: readonly unknown[]): string {
  return digestOf("realm-reset-workspace-entries", { entries });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function isNullableDigest(value: unknown): value is string | null {
  return value === null || isDigest(value);
}

// The one rule that names the target of a reset: exactly one session id, a string in the safe set. A list, a set word
// ("all"), a wildcard or any other string that could stand for more than one session is refused with RESET_REFUSED. This
// is what makes a full-estate reset unrepresentable here: every entry point of the machinery takes its target through this
// function and carries one id from there on.
export function parseResetTarget(value: unknown): string {
  if (typeof value !== "string" || !SESSION_ID.test(value) || SET_WORDS.includes(value.toLowerCase())) {
    throw makeRealmError("RESET_REFUSED");
  }
  return value;
}

// The id of one reset: a hash of the session and the inventory digest it was confirmed against, so the same confirmed
// plan always names the same reset (and the same journal, boundary snapshot and lineage node), which is what makes a
// resumed run idempotent.
export function resetIdOf(sessionId: string, inventoryDigest: string): string {
  const hex = createHash("sha256").update(`realm-reset-id\0${sessionId}\0${inventoryDigest}`, "utf8").digest("hex");
  return `rst-${hex.slice(0, 24)}`;
}

// Whether a value is a well-formed reset id (a safe identifier).
export function isResetId(value: unknown): value is string {
  return typeof value === "string" && RESET_ID.test(value);
}

// ---- The preservation inventory ------------------------------------------------------------------------------------

// A scratch item the operator marked preserved: a name and the sha256 of its content.
export interface ScratchItem {
  readonly name: string;
  readonly sha256: string;
}

// The state inside the sandbox that a reset destroys and does not restore (FF-S-9). The preservation inventory covers the
// workspace and the records kept outside the sandbox; everything below lives only in the sandbox container, which the reset
// recreates from the pinned image, and a rollback restarts a fresh sandbox too, so none of it comes back. The plan reports it
// beside the inventory so the operator confirms the loss knowingly. It is a fixed declaration, not a measurement: the reset
// does not read the sandbox's contents.
export const NOT_PRESERVED_IN_SANDBOX: readonly { readonly id: string; readonly description: string }[] = Object.freeze([
  { id: "sandbox-home", description: "the sandbox user's home directory and dotfiles (shell history, tool configuration, caches)" },
  { id: "installed-software", description: "packages and toolchains installed or changed inside the sandbox after the image was built" },
  { id: "processes", description: "running processes and services, including a desktop session and its open windows" },
  { id: "scratch", description: "the scratch volume's contents, unless an operator marked an item preserved (none is in production)" },
]);

// What must survive a reset, read before anything is destroyed.
export interface PreservationInventory {
  readonly contractId: "realm-reset-inventory";
  readonly contractVersion: "1.0";
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly workspace: {
    // The digest of the tree's manifest entries (workspaceEntriesDigest).
    readonly digest: string;
    readonly entries: number;
    // "covered" when the newest lineage checkpoint holds exactly this content; "uncovered" when the tree changed since the
    // last snapshot or the lineage is empty. The reset takes its own boundary snapshot first, so uncovered content is
    // captured by it and never lost; the field tells the operator that the content had no snapshot yet.
    readonly coverage: "covered" | "uncovered";
  };
  readonly lineage: {
    readonly records: number;
    // The hash of the newest lineage node, or null for an empty lineage.
    readonly head: string | null;
    // The binding receipt digest the newest node carried, or null.
    readonly priorReceiptDigest: string | null;
  };
  // The audit chain head as "<seq>:<sha256>", or null when the session has no audit file yet.
  readonly audit: { readonly head: string | null };
  readonly policySha256: string;
  // The digest-pinned image the recreated sandbox must come from.
  readonly image: string;
  readonly scratch: readonly ScratchItem[];
  readonly digest: string;
}

// The inventory fields that are digested; the contract id, version and digest are stamped around them.
export type InventoryBody = Omit<PreservationInventory, "contractId" | "contractVersion" | "digest">;

function inventoryBodyOf(inventory: Omit<PreservationInventory, "digest">): Record<string, unknown> {
  return {
    contractId: inventory.contractId,
    contractVersion: inventory.contractVersion,
    sessionId: inventory.sessionId,
    workspaceRoot: inventory.workspaceRoot,
    workspace: inventory.workspace,
    lineage: inventory.lineage,
    audit: inventory.audit,
    policySha256: inventory.policySha256,
    image: inventory.image,
    scratch: inventory.scratch,
  };
}

// The digest an inventory must carry.
function inventoryDigestOf(inventory: Omit<PreservationInventory, "digest">): string {
  return digestOf(RESET_INVENTORY_CONTRACT_ID, inventoryBodyOf(inventory));
}

// Builds an inventory from its facts: scratch items are put in name order, so the digest does not depend on the order the
// facts were gathered in.
export function buildInventory(body: InventoryBody): PreservationInventory {
  const scratch = [...body.scratch].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const partial: Omit<PreservationInventory, "digest"> = {
    contractId: RESET_INVENTORY_CONTRACT_ID,
    contractVersion: RESET_CONTRACT_VERSION,
    ...body,
    scratch,
  };
  return Object.freeze({ ...partial, digest: inventoryDigestOf(partial) });
}

function isScratchItem(value: unknown): value is ScratchItem {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["name", "sha256"]) &&
    typeof value["name"] === "string" &&
    SCRATCH_NAME.test(value["name"]) &&
    isDigest(value["sha256"])
  );
}

// Whether a parsed value is exactly one version 1 inventory whose digest recomputes over its own body. A tampered
// inventory (any fact edited without recomputing the digest) is refused here.
export function isPreservationInventory(value: unknown): value is PreservationInventory {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "contractId",
      "contractVersion",
      "sessionId",
      "workspaceRoot",
      "workspace",
      "lineage",
      "audit",
      "policySha256",
      "image",
      "scratch",
      "digest",
    ])
  ) {
    return false;
  }
  const { workspace, lineage, audit, scratch } = value;
  if (
    value["contractId"] !== RESET_INVENTORY_CONTRACT_ID ||
    value["contractVersion"] !== RESET_CONTRACT_VERSION ||
    typeof value["sessionId"] !== "string" ||
    !SESSION_ID.test(value["sessionId"]) ||
    typeof value["workspaceRoot"] !== "string" ||
    !value["workspaceRoot"].startsWith("/") ||
    !isRecord(workspace) ||
    !hasExactKeys(workspace, ["digest", "entries", "coverage"]) ||
    !isDigest(workspace["digest"]) ||
    typeof workspace["entries"] !== "number" ||
    !Number.isInteger(workspace["entries"]) ||
    workspace["entries"] < 0 ||
    (workspace["coverage"] !== "covered" && workspace["coverage"] !== "uncovered") ||
    !isRecord(lineage) ||
    !hasExactKeys(lineage, ["records", "head", "priorReceiptDigest"]) ||
    typeof lineage["records"] !== "number" ||
    !Number.isInteger(lineage["records"]) ||
    lineage["records"] < 0 ||
    !isNullableDigest(lineage["head"]) ||
    !isNullableDigest(lineage["priorReceiptDigest"]) ||
    !isRecord(audit) ||
    !hasExactKeys(audit, ["head"]) ||
    !(audit["head"] === null || (typeof audit["head"] === "string" && AUDIT_HEAD.test(audit["head"]))) ||
    !isDigest(value["policySha256"]) ||
    typeof value["image"] !== "string" ||
    !PINNED_IMAGE.test(value["image"]) ||
    !Array.isArray(scratch) ||
    scratch.length > MAX_SCRATCH_ITEMS ||
    !scratch.every(isScratchItem) ||
    !isDigest(value["digest"])
  ) {
    return false;
  }
  const { digest, ...rest } = value;
  return digest === inventoryDigestOf(rest as unknown as Omit<PreservationInventory, "digest">);
}

// Whether an image reference is digest-pinned (a name, then @sha256: and the digest).
export function isPinnedImage(value: string): boolean {
  return PINNED_IMAGE.test(value);
}

// Whether a scratch item name is one the inventory can carry.
export function isScratchName(value: string): boolean {
  return SCRATCH_NAME.test(value);
}

// ---- The reset receipt ---------------------------------------------------------------------------------------------

// What a committed reset leaves: the document that closes it. It names the inventory the reset was confirmed against, the
// pre-reset snapshot, the lineage node the reset added, the digest of the new binding receipt, and the image the sandbox
// was recreated from.
export interface ResetReceipt {
  readonly contractId: "realm-reset-receipt";
  readonly contractVersion: "1.0";
  readonly resetId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly inventoryDigest: string;
  readonly snapshot: { readonly checkpointId: string; readonly contentDigest: string };
  readonly lineageNode: { readonly id: string; readonly hash: string };
  readonly bindingReceiptDigest: string;
  readonly imageDigest: string;
  readonly completedAt: string;
  readonly digest: string;
}

// The facts a reset receipt is built from; the contract stamp, digest and completion time are added when it is issued.
export type ResetReceiptInput = Omit<ResetReceipt, "contractId" | "contractVersion" | "digest" | "completedAt"> & {
  readonly completedAt: Date;
};

function receiptBodyOf(receipt: Omit<ResetReceipt, "digest">): Record<string, unknown> {
  return {
    contractId: receipt.contractId,
    contractVersion: receipt.contractVersion,
    resetId: receipt.resetId,
    sessionId: receipt.sessionId,
    workspaceRoot: receipt.workspaceRoot,
    inventoryDigest: receipt.inventoryDigest,
    snapshot: receipt.snapshot,
    lineageNode: receipt.lineageNode,
    bindingReceiptDigest: receipt.bindingReceiptDigest,
    imageDigest: receipt.imageDigest,
    completedAt: receipt.completedAt,
  };
}

// The digest a receipt must carry.
function resetReceiptDigest(receipt: Omit<ResetReceipt, "digest">): string {
  return digestOf(RESET_RECEIPT_CONTRACT_ID, receiptBodyOf(receipt));
}

// Issues a receipt. The result is checked by the same shape guard a verifier uses, so a receipt that could not verify is
// never issued: the failure is RESET_REFUSED.
export function issueResetReceipt(input: ResetReceiptInput): ResetReceipt {
  if (Number.isNaN(input.completedAt.getTime())) {
    throw makeRealmError("RESET_REFUSED");
  }
  const partial: Omit<ResetReceipt, "digest"> = {
    contractId: RESET_RECEIPT_CONTRACT_ID,
    contractVersion: RESET_CONTRACT_VERSION,
    resetId: input.resetId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    inventoryDigest: input.inventoryDigest,
    snapshot: { checkpointId: input.snapshot.checkpointId, contentDigest: input.snapshot.contentDigest },
    lineageNode: { id: input.lineageNode.id, hash: input.lineageNode.hash },
    bindingReceiptDigest: input.bindingReceiptDigest,
    imageDigest: input.imageDigest,
    completedAt: input.completedAt.toISOString(),
  };
  const receipt: ResetReceipt = { ...partial, digest: resetReceiptDigest(partial) };
  if (!isResetReceipt(receipt)) {
    throw makeRealmError("RESET_REFUSED");
  }
  return Object.freeze(receipt);
}

// Whether a parsed value is exactly one version 1 reset receipt: the exact key set, the published literals and well-formed
// ids and digests. The digest VALUE is compared by verifyResetReceipt, so a tampered receipt is refused as
// digest-mismatch, not as malformed.
export function isResetReceipt(value: unknown): value is ResetReceipt {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "contractId",
      "contractVersion",
      "resetId",
      "sessionId",
      "workspaceRoot",
      "inventoryDigest",
      "snapshot",
      "lineageNode",
      "bindingReceiptDigest",
      "imageDigest",
      "completedAt",
      "digest",
    ])
  ) {
    return false;
  }
  const { snapshot, lineageNode } = value;
  return (
    value["contractId"] === RESET_RECEIPT_CONTRACT_ID &&
    value["contractVersion"] === RESET_CONTRACT_VERSION &&
    isResetId(value["resetId"]) &&
    typeof value["sessionId"] === "string" &&
    SESSION_ID.test(value["sessionId"]) &&
    typeof value["workspaceRoot"] === "string" &&
    value["workspaceRoot"].startsWith("/") &&
    isDigest(value["inventoryDigest"]) &&
    isRecord(snapshot) &&
    hasExactKeys(snapshot, ["checkpointId", "contentDigest"]) &&
    typeof snapshot["checkpointId"] === "string" &&
    SESSION_ID.test(snapshot["checkpointId"]) &&
    isDigest(snapshot["contentDigest"]) &&
    isRecord(lineageNode) &&
    hasExactKeys(lineageNode, ["id", "hash"]) &&
    typeof lineageNode["id"] === "string" &&
    NODE_ID.test(lineageNode["id"]) &&
    isDigest(lineageNode["hash"]) &&
    isDigest(value["bindingReceiptDigest"]) &&
    typeof value["imageDigest"] === "string" &&
    PINNED_IMAGE.test(value["imageDigest"]) &&
    typeof value["completedAt"] === "string" &&
    ISO_INSTANT.test(value["completedAt"]) &&
    !Number.isNaN(Date.parse(value["completedAt"])) &&
    isDigest(value["digest"])
  );
}

// Why a reset receipt was refused: malformed, digest mismatch, or not bound to the expected binding.
export type ResetReceiptRefusal = "malformed" | "digest-mismatch" | "binding-mismatch";

// The verdict of verifying a reset receipt: accepted, or refused with the named reason.
export interface ResetReceiptVerdict {
  readonly accepted: boolean;
  readonly contractId: "realm-reset-receipt";
  readonly contractVersion: "1.0";
  readonly reason: "accepted" | ResetReceiptRefusal;
}

// What a verifier knows of the reset it expects: the session and workspace it guards, and optionally the inventory digest
// it confirmed.
export interface ResetReceiptExpectation {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly inventoryDigest?: string;
}

function receiptVerdict(reason: "accepted" | ResetReceiptRefusal): ResetReceiptVerdict {
  return Object.freeze({
    accepted: reason === "accepted",
    contractId: RESET_RECEIPT_CONTRACT_ID,
    contractVersion: RESET_CONTRACT_VERSION,
    reason,
  });
}

// Verifies one presented receipt: the shape first (malformed), then the self-verifying digest (digest-mismatch), then the
// session, workspace and, when given, the inventory the verifier expects (binding-mismatch). The digest proves only that
// the body is unchanged since it was built.
export function verifyResetReceipt(value: unknown, expected: ResetReceiptExpectation): ResetReceiptVerdict {
  if (!isResetReceipt(value)) {
    return receiptVerdict("malformed");
  }
  const { digest, ...rest } = value;
  if (resetReceiptDigest(rest) !== digest) {
    return receiptVerdict("digest-mismatch");
  }
  if (
    value.sessionId !== expected.sessionId ||
    value.workspaceRoot !== expected.workspaceRoot ||
    (expected.inventoryDigest !== undefined && value.inventoryDigest !== expected.inventoryDigest)
  ) {
    return receiptVerdict("binding-mismatch");
  }
  return receiptVerdict("accepted");
}
