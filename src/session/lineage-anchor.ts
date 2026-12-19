// The lineage head anchored in the session's audit chain (Realm 20 E8, FF-S-5). The lineage file hash-chains its own nodes,
// but it sits beside the checkpoints it describes, so whoever can write that directory can delete or truncate it and every
// self-check still passes. Each node the lineage store publishes therefore also writes one audit line (tool
// `checkpoint.lineage`: the node's chain hash in `sha256`, its seq in `bytes`, its checkpoint id in `path`). The audit file
// is its own hash chain (src/audit/chain.ts), so a lineage that later lacks the anchored node, or holds a different one at
// that seq, is a finding of verify(): the lineage cannot vanish or be cut back past an anchor unnoticed. A tampering of both
// the audit file and the lineage together is not detected here; that residual limit is the audit chain's own (docs/checkpoint.md).

import { readAuditTailLines } from "../audit/chain.js";
import { appendAudit } from "../audit/log.js";
import { join } from "node:path";

// The audit tool name of an anchor line.
const LINEAGE_ANCHOR_TOOL = "checkpoint.lineage";
// The audit file is read from its tail, newest first: the latest anchor is the one a verify compares. A lineage whose latest
// anchor lies beyond this window is verified without an anchor comparison.
const ANCHOR_WINDOW_LINES = 20_000;
const ANCHOR_WINDOW_BYTES = 8 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

// A lineage node as the audit chain recorded it.
export interface LineageAnchor {
  readonly seq: number;
  readonly hash: string;
}

// Appends the anchor line of a published node. A failed append is a warning (the code and the audit file), never a failure
// of the publish that already happened: the node stands, and the next node's anchor covers it.
export function anchorLineageNode(
  stateDir: string,
  sessionId: string,
  node: { readonly seq: number; readonly hash: string; readonly checkpointId: string },
): readonly string[] {
  try {
    appendAudit(stateDir, {
      sessionId,
      tool: LINEAGE_ANCHOR_TOOL,
      outcome: "ok",
      phase: "result",
      path: node.checkpointId,
      bytes: node.seq,
      sha256: node.hash,
    });
    return [];
  } catch {
    return [`AUDIT_WRITE_FAILED: ${join(stateDir, "audit", `${sessionId}.jsonl`)}`];
  }
}

// The newest anchor in the audit file of a session, or undefined when there is none in the window (no audit file, no node
// anchored yet, or the latest anchor is older than the window).
export function latestLineageAnchor(stateDir: string, sessionId: string): LineageAnchor | undefined {
  const lines = readAuditTailLines(join(stateDir, "audit", `${sessionId}.jsonl`), ANCHOR_WINDOW_LINES, ANCHOR_WINDOW_BYTES);
  if (lines === undefined) {
    return undefined;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined || line.length === 0) {
      continue;
    }
    let record: unknown;
    try {
      record = JSON.parse(Buffer.from(line).toString("utf8"));
    } catch {
      // A line that is not JSON is the audit chain verifier's finding (checkAuditFile); it is not an anchor.
      continue;
    }
    if (typeof record !== "object" || record === null) {
      continue;
    }
    const { tool, outcome, bytes, sha256 } = record as Record<string, unknown>;
    if (
      tool === LINEAGE_ANCHOR_TOOL &&
      outcome === "ok" &&
      typeof bytes === "number" &&
      Number.isInteger(bytes) &&
      bytes >= 1 &&
      typeof sha256 === "string" &&
      SHA256_HEX.test(sha256)
    ) {
      return { seq: bytes, hash: sha256 };
    }
  }
  return undefined;
}
