// The preservation inventory of a Great Reset (Realm 20, E18): everything that must survive, read before anything is
// destroyed. The inventory is clean only when every fact could be read and the two integrity chains verify: the checkpoint
// lineage (src/session/lineage.ts verify: chain, graph and each checkpoint manifest digest against the disk) and the audit
// chain (src/audit/chain.ts). A fact that cannot be read, a lineage or an audit chain that does not verify, an image that
// is not digest-pinned and a scratch item that cannot be digested are findings, and a reset is refused while any finding
// stands (RESET_INVENTORY_DIRTY). Findings name a kind and a stable code or reason word, never content.
//
// Reading is the only thing this module does: it writes no file, takes no lock and calls no port that mutates.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkAuditFile, formatAuditCheckpoint } from "../audit/chain.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import {
  buildInventory,
  isPinnedImage,
  isScratchName,
  workspaceEntriesDigest,
  type PreservationInventory,
  type ScratchItem,
} from "../core/reset-contract.js";
import { withTimeout } from "../core/timeout.js";
import { errnoOf } from "../fs/canonicalize.js";
import { scanWorkspaceEntries } from "./checkpoint.js";
import { LineageStore, type LineageStoreOptions } from "./lineage.js";
import { checkpointDirOf } from "./paths.js";
import { verifyWorkspaceEntry, type WorkspaceEntry } from "./workspace-registry.js";

const MANIFEST_FILE = "manifest.json";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_REPORTED_ISSUES = 5;

// The two host facts a reset keeps unchanged: the sha256 of the policy file and the digest-pinned image reference.
export interface ResetFacts {
  readonly policySha256: string;
  readonly image: string;
}

export type FindingKind =
  | "workspace-unreadable"
  | "lineage-unverifiable"
  | "audit-unverifiable"
  | "facts-unreadable"
  | "image-not-pinned"
  | "scratch-unreadable";

export interface InventoryFinding {
  readonly kind: FindingKind;
  // Printable ASCII: a catalogue code or the names of the lineage issues, never file content.
  readonly detail: string;
}

export type InventoryOutcome =
  | { readonly clean: true; readonly inventory: PreservationInventory }
  | { readonly clean: false; readonly findings: readonly InventoryFinding[] };

export interface InventoryRequest {
  readonly stateRoot: string;
  readonly entry: WorkspaceEntry;
  // The reads of the host facts and of the scratch items the operator marked preserved, each bounded by readTimeoutMs.
  readonly readFacts: () => Promise<ResetFacts>;
  readonly readScratch: () => Promise<readonly ScratchItem[]>;
  readonly readTimeoutMs: number;
  readonly lineage?: LineageStoreOptions;
}

// The audit file of a session (src/audit/log.ts writes <state>/audit/<sessionId>.jsonl).
export function auditFileOf(stateRoot: string, sessionId: string): string {
  return join(stateRoot, "audit", `${sessionId}.jsonl`);
}

function codeOf(error: unknown): string {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

// The content digest of the workspace tree as a snapshot would record it.
export async function workspaceDigestOf(entry: WorkspaceEntry): Promise<{ readonly digest: string; readonly entries: number }> {
  const entries = await scanWorkspaceEntries(verifyWorkspaceEntry(entry));
  return { digest: workspaceEntriesDigest(entries), entries: entries.length };
}

// The digest of the entries a checkpoint's manifest recorded, comparable with workspaceDigestOf. Undefined when the
// checkpoint or its manifest is gone (evicted history); any other failure is a typed refusal.
export function checkpointEntriesDigestOf(stateRoot: string, sessionId: string, checkpointId: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(checkpointDirOf(stateRoot, sessionId, checkpointId), MANIFEST_FILE), "utf8");
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      return undefined;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const entries = typeof parsed === "object" && parsed !== null ? (parsed as { readonly entries?: unknown }).entries : undefined;
  if (!Array.isArray(entries)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return workspaceEntriesDigest(entries);
}

interface LineageReading {
  readonly records: number;
  readonly head: string | null;
  readonly priorReceiptDigest: string | null;
  readonly headCheckpointId: string | undefined;
}

// Reads the lineage: verified in full, so a tampered node or checkpoint manifest is a finding, not a fact.
function readLineage(request: InventoryRequest): LineageReading | InventoryFinding {
  const { stateRoot, entry } = request;
  try {
    const store = new LineageStore(stateRoot, entry.sessionId, request.lineage);
    const verification = store.verify();
    if (!verification.ok) {
      const kinds = [...new Set(verification.issues.map((issue) => issue.kind))].slice(0, MAX_REPORTED_ISSUES);
      return { kind: "lineage-unverifiable", detail: kinds.join(",") };
    }
    const head = store.head();
    return {
      records: verification.records,
      head: verification.head,
      priorReceiptDigest: head?.receiptDigest ?? null,
      headCheckpointId: head?.checkpointId,
    };
  } catch (error) {
    return { kind: "lineage-unverifiable", detail: codeOf(error) };
  }
}

// Reads the audit chain head. A session with no audit file has none to verify; a file whose chain breaks, whose tail is
// lost or that cannot be read is a finding.
function readAudit(stateRoot: string, sessionId: string): { readonly head: string | null } | InventoryFinding {
  const file = auditFileOf(stateRoot, sessionId);
  if (!existsSync(file)) {
    return { head: null };
  }
  const check = checkAuditFile(file);
  if (!check.ok) {
    return { kind: "audit-unverifiable", detail: check.reason ?? check.code ?? "unreadable" };
  }
  return { head: check.head === undefined ? null : formatAuditCheckpoint(check.head) };
}

function isFinding(value: object): value is InventoryFinding {
  return "kind" in value && "detail" in value;
}

// Gathers the inventory of one session. Every reader runs, so the findings are the full list; the inventory exists only
// when there are none.
export async function collectInventory(request: InventoryRequest): Promise<InventoryOutcome> {
  const { stateRoot, entry } = request;
  const findings: InventoryFinding[] = [];

  let workspace: { readonly digest: string; readonly entries: number } | undefined;
  try {
    workspace = await workspaceDigestOf(entry);
  } catch (error) {
    findings.push({ kind: "workspace-unreadable", detail: codeOf(error) });
  }

  const lineage = readLineage(request);
  if (isFinding(lineage)) {
    findings.push(lineage);
  }

  const audit = readAudit(stateRoot, entry.sessionId);
  if (isFinding(audit)) {
    findings.push(audit);
  }

  let facts: ResetFacts | undefined;
  try {
    facts = await withTimeout(request.readFacts(), request.readTimeoutMs, "TOOL_TIMEOUT");
    if (!SHA256_HEX.test(facts.policySha256)) {
      findings.push({ kind: "facts-unreadable", detail: "policy-digest" });
    }
    if (!isPinnedImage(facts.image)) {
      findings.push({ kind: "image-not-pinned", detail: "image" });
    }
  } catch (error) {
    findings.push({ kind: "facts-unreadable", detail: codeOf(error) });
  }

  let scratch: readonly ScratchItem[] = [];
  try {
    scratch = await withTimeout(request.readScratch(), request.readTimeoutMs, "TOOL_TIMEOUT");
    const names = new Set<string>();
    for (const item of scratch) {
      if (!isScratchName(item.name) || !SHA256_HEX.test(item.sha256) || names.has(item.name)) {
        findings.push({ kind: "scratch-unreadable", detail: "item" });
        break;
      }
      names.add(item.name);
    }
  } catch (error) {
    findings.push({ kind: "scratch-unreadable", detail: codeOf(error) });
  }

  if (findings.length > 0 || workspace === undefined || isFinding(lineage) || isFinding(audit) || facts === undefined) {
    return { clean: false, findings };
  }
  let coverage: "covered" | "uncovered" = "uncovered";
  if (lineage.headCheckpointId !== undefined) {
    try {
      coverage = checkpointEntriesDigestOf(stateRoot, entry.sessionId, lineage.headCheckpointId) === workspace.digest ? "covered" : "uncovered";
    } catch (error) {
      return { clean: false, findings: [{ kind: "lineage-unverifiable", detail: codeOf(error) }] };
    }
  }
  return {
    clean: true,
    inventory: buildInventory({
      sessionId: entry.sessionId,
      workspaceRoot: entry.workspaceRoot,
      workspace: { digest: workspace.digest, entries: workspace.entries, coverage },
      lineage: { records: lineage.records, head: lineage.head, priorReceiptDigest: lineage.priorReceiptDigest },
      audit: { head: audit.head },
      policySha256: facts.policySha256,
      image: facts.image,
      scratch,
    }),
  };
}
