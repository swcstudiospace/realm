// The daemon's half of audit chain recovery (CF-REALM-08). Each tick it reports the published anchors of a session, and
// checks the chain when the file changed. A damaged chain is fenced locally before substrate is told, so nothing more is
// appended to it even when substrate is down. The new segment is written only after an operator resealed the case with
// the root this daemon proposed; a refused case stays fenced.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { splitAuditLines, verifyAnchorRecord } from "../audit/anchor.js";
import { AUDIT_GENESIS_PREV, sha256Hex, verifyAuditFile } from "../audit/chain.js";
import { anchorJobsOfKind } from "../audit/checkpoint-chain.js";
import { auditFileOf, auditSegment, fencedSessions, installAuditSegment, readAuditFence, writeAuditFence, type AuditFence } from "../audit/fence.js";
import { recordOf, type DataplaneClient } from "../knowledge/dataplane-client.js";
import type { Logger } from "../observe/logger.js";

export interface AuditRepairDeps {
  readonly stateDir: string;
  readonly client: DataplaneClient;
  readonly logger: Logger;
  readonly now: () => Date;
  // When it answers true advanceFenced winds down instead of issuing further writes.
  readonly isStopped?: () => boolean;
}

export interface AuditRepairSession {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

const FEATURE = "CF-REALM-08";

// The project of a workspace, without its path leaving the host.
function projectIdOf(workspaceRoot: string): string {
  return `ws-${createHash("sha256").update(workspaceRoot, "utf8").digest("hex").slice(0, 16)}`;
}

// The sequence number of a line, or the fallback for one that has none.
function seqOf(line: Uint8Array | undefined, fallback: number): number {
  try {
    const value: unknown = line === undefined ? undefined : JSON.parse(Buffer.from(line).toString("utf8"));
    const seq = typeof value === "object" && value !== null ? (value as Record<string, unknown>)["seq"] : undefined;
    return typeof seq === "number" ? seq : fallback;
  } catch {
    return fallback;
  }
}

export interface AuditRepairer {
  // Reports the session's anchors and fences a damaged chain.
  detect(session: AuditRepairSession): Promise<void>;
  // Moves every fenced session's case on; a fenced session may no longer be one the daemon can admit.
  advanceFenced(): Promise<void>;
}

export function createAuditRepairer(deps: AuditRepairDeps): AuditRepairer {
  const { stateDir, client, logger } = deps;
  // Anchors already reported, and the file stamp of each session's last clean check.
  const reported = new Set<string>();
  const clean = new Map<string, string>();
  const proposed = new Set<string>();

  function stampOf(file: string): string | undefined {
    try {
      const stat = statSync(file);
      return `${String(stat.size)}:${String(stat.mtimeMs)}`;
    } catch {
      return undefined;
    }
  }

  // The head the chain still proves, or nothing provable when the file cannot be read.
  function damage(sessionId: string, projectId: string, symptom: AuditFence["symptom"] | undefined): AuditFence | undefined {
    const file = auditFileOf(stateDir, sessionId);
    let lastGoodSeq = 0;
    let headDigest = AUDIT_GENESIS_PREV;
    let gapToSeq = 0;
    let found = symptom;
    try {
      const check = verifyAuditFile(file);
      if (check.ok && found === undefined) {
        return undefined;
      }
      found ??= "broken";
      lastGoodSeq = check.head?.seq ?? 0;
      headDigest = check.head?.hash ?? AUDIT_GENESIS_PREV;
      gapToSeq = seqOf(splitAuditLines(readFileSync(file)).at(-1), lastGoodSeq);
    } catch {
      found = "unreadable";
    }
    return { projectId, symptom: found, lastGoodSeq, headDigest, gapToSeq: Math.max(gapToSeq, lastGoodSeq), at: deps.now().toISOString() };
  }

  // Tells substrate what each published anchor says against the local copy. Returns the symptom an anchor proves, and
  // why the report failed when it did: the local check goes on without substrate, and the anchor is reported again.
  async function reportAnchors(sessionId: string, projectId: string): Promise<{ readonly symptom?: AuditFence["symptom"]; readonly failed?: Error }> {
    const jobs = anchorJobsOfKind(stateDir, sessionId, "audit").filter((job) => job.state === "anchored" && !reported.has(job.receiptId));
    if (jobs.length === 0) {
      return {};
    }
    let content: Buffer | undefined;
    try {
      content = readFileSync(auditFileOf(stateDir, sessionId));
    } catch {
      // Unreadable: what was anchored is still reported, so it cannot be resealed over.
    }
    const lines = content === undefined ? [] : splitAuditLines(content);
    let symptom: AuditFence["symptom"] | undefined;
    let failed: Error | undefined;
    for (const job of jobs) {
      const { lineCount, rootSha256 } = job.record;
      const verdict = content === undefined ? undefined : verifyAnchorRecord(content, job.record);
      let throughSeq = lineCount;
      let root = rootSha256;
      if (verdict?.ok === true) {
        const last = lines[lineCount - 1];
        throughSeq = seqOf(last, lineCount);
        root = last === undefined ? rootSha256 : sha256Hex(last);
      } else if (verdict?.reason === "shorter-log") {
        symptom = "truncated";
      } else if (verdict !== undefined) {
        // The anchored prefix is not the local one: at the local head, the anchored root contradicts it.
        symptom = "broken";
        throughSeq = damage(sessionId, projectId, "broken")?.lastGoodSeq ?? lineCount;
      }
      if (failed === undefined) {
        try {
          await client.emit(sessionId, "note", "audit anchor published", {
            action: "realm.audit.anchored",
            projectId,
            throughSeq,
            root,
            anchorLineCount: lineCount,
          });
          reported.add(job.receiptId);
        } catch (error: unknown) {
          failed = error instanceof Error ? error : new Error("the anchor report failed", { cause: error });
        }
      }
    }
    return { ...(symptom === undefined ? {} : { symptom }), ...(failed === undefined ? {} : { failed }) };
  }

  async function advance(sessionId: string, fence: AuditFence): Promise<void> {
    const { projectId } = fence;
    let record = fence.recordKey === undefined ? undefined : await client.get(FEATURE, fence.recordKey);
    if (record === undefined) {
      // Not stored yet, or substrate lost it: asked (again); a case it still holds is returned as it is.
      const { symptom, lastGoodSeq, headDigest } = fence;
      record = recordOf(await client.create(FEATURE, { projectId, sessionId, symptom, lastGoodSeq, headDigest }));
      writeAuditFence(stateDir, sessionId, { ...fence, recordKey: record.key });
      // A new case needs the prepared segment told again.
      proposed.delete(record.key);
    }
    const recordKey = record.key;
    if (record.state === "detected") {
      recordOf(await client.act(FEATURE, recordKey, "fence", { fencedAtSeq: fence.lastGoodSeq }));
    }
    if (record.state === "refused") {
      return;
    }
    const segment = auditSegment(stateDir, sessionId, fence);
    if (record.state === "resealed") {
      if (record.data["newSegmentRoot"] !== segment.root) {
        logger.warn("dataplane.audit_reseal_mismatch", { sessionId });
        return;
      }
      installAuditSegment(stateDir, sessionId, fence, segment);
      return;
    }
    if (!proposed.has(recordKey)) {
      // What the operator confirms when resealing.
      await client.emit(sessionId, "note", "audit segment prepared", {
        action: "realm.audit.prepared",
        projectId,
        record: recordKey,
        confirmHeadDigest: fence.headDigest,
        newSegmentRoot: segment.root,
        gapToSeq: fence.gapToSeq,
      });
      proposed.add(recordKey);
    }
  }

  return {
    async detect(session) {
      const { sessionId } = session;
      if (readAuditFence(stateDir, sessionId) !== undefined) {
        return;
      }
      const stamp = stampOf(auditFileOf(stateDir, sessionId));
      if (stamp === undefined) {
        return;
      }
      const projectId = projectIdOf(session.workspaceRoot);
      const { symptom, failed } = await reportAnchors(sessionId, projectId);
      if (symptom !== undefined || clean.get(sessionId) !== stamp) {
        const fence = damage(sessionId, projectId, symptom);
        if (fence === undefined) {
          clean.set(sessionId, stamp);
        } else {
          clean.delete(sessionId);
          writeAuditFence(stateDir, sessionId, fence);
          logger.warn("dataplane.audit_fenced", { sessionId });
        }
      }
      if (failed !== undefined) {
        throw failed;
      }
    },
    async advanceFenced() {
      for (const sessionId of fencedSessions(stateDir)) {
        if (deps.isStopped?.() === true) {
          return;
        }
        try {
          const fence = readAuditFence(stateDir, sessionId);
          if (fence !== undefined) {
            // Anchors first: no segment is proposed while substrate does not know what was anchored.
            const { failed } = await reportAnchors(sessionId, fence.projectId);
            if (failed !== undefined) {
              throw failed;
            }
            await advance(sessionId, fence);
          }
        } catch {
          logger.warn("dataplane.audit_repair_failed", { sessionId });
        }
      }
    },
  };
}
