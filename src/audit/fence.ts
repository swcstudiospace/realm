// The fence of a damaged audit segment (CF-REALM-08). While <state>/audit/<session>.fence exists, appendAudit refuses the
// session, so nothing is appended to the damaged file and every action that needs an audit line stays refused. A reseal
// writes a new segment: the good prefix byte for byte, then one audit.reseal line that links the last good head. The
// damaged file is kept beside it. The new segment is a pure function of the fence and the prefix, so a reseal that a
// crash interrupted is repeated with the same bytes.

import { closeSync, constants, existsSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { splitAuditLines } from "./anchor.js";
import { AUDIT_GENESIS_PREV, sha256Hex } from "./chain.js";

export interface AuditFence {
  // Names the workspace in substrate without its path leaving the host.
  readonly projectId: string;
  readonly symptom: "broken" | "truncated" | "unreadable";
  // The newest entry the chain still proves, and the sha256 of its line (0 and the genesis hash when none is).
  readonly lastGoodSeq: number;
  readonly headDigest: string;
  // The newest sequence number seen in the damaged file: the entries between it and lastGoodSeq are the recorded gap.
  readonly gapToSeq: number;
  readonly at: string;
  // The substrate repair record, once one is stored.
  readonly recordKey?: string;
}

export interface AuditSegment {
  readonly bytes: Buffer;
  // The sha256 of the reseal line: what the operator confirms as the new segment's root.
  readonly root: string;
}

export function auditFileOf(stateDir: string, sessionId: string): string {
  return join(stateDir, "audit", `${sessionId}.jsonl`);
}

function auditFencePathOf(stateDir: string, sessionId: string): string {
  return join(stateDir, "audit", `${sessionId}.fence`);
}

export function readAuditFence(stateDir: string, sessionId: string): AuditFence | undefined {
  const path = auditFencePathOf(stateDir, sessionId);
  // A fence that cannot be parsed still fences (appendAudit only looks for the file); the throw keeps it unrepaired.
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as AuditFence) : undefined;
}

// The sessions fenced on this host, whether or not the daemon holds them.
export function fencedSessions(stateDir: string): readonly string[] {
  try {
    return readdirSync(join(stateDir, "audit"))
      .filter((name) => name.endsWith(".fence"))
      .map((name) => name.slice(0, -".fence".length));
  } catch {
    return [];
  }
}

// Makes the renames and removals in a directory survive a power loss, in the order they are made.
// Best-effort after the rename/removal has already landed: on Windows a directory cannot be opened/fsynced
// this way, so a sync failure must never fail the already-completed operation.
function syncDirectory(path: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    const fd = openSync(path, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Durability of the directory entry is best-effort here; the file operation already completed.
  }
}

function writeDurably(path: string, bytes: Buffer): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  syncDirectory(dirname(path));
}

export function writeAuditFence(stateDir: string, sessionId: string, fence: AuditFence): void {
  writeDurably(auditFencePathOf(stateDir, sessionId), Buffer.from(`${JSON.stringify(fence)}\n`, "utf8"));
}

export function auditSegment(stateDir: string, sessionId: string, fence: AuditFence): AuditSegment {
  const kept: Uint8Array[] = [];
  if (fence.headDigest !== AUDIT_GENESIS_PREV) {
    const lines = splitAuditLines(readFileSync(auditFileOf(stateDir, sessionId)));
    const head = lines.findIndex((line) => sha256Hex(line) === fence.headDigest);
    if (head < 0) {
      throw new Error("the last good head is not in the audit file");
    }
    kept.push(...lines.slice(0, head + 1));
  }
  const line = Buffer.from(
    JSON.stringify({
      seq: fence.lastGoodSeq + 1,
      prev: fence.headDigest,
      at: fence.at,
      sessionId,
      tool: "audit.reseal",
      outcome: "ok",
      lastGoodSeq: fence.lastGoodSeq,
      gapToSeq: fence.gapToSeq,
    }),
    "utf8",
  );
  const newline = Buffer.from("\n", "utf8");
  return { bytes: Buffer.concat([...kept.flatMap((entry) => [entry, newline]), line, newline]), root: sha256Hex(line) };
}

// Keeps the damaged file, puts the new segment in its place and lifts the fence.
export function installAuditSegment(stateDir: string, sessionId: string, fence: AuditFence, segment: AuditSegment): void {
  const file = auditFileOf(stateDir, sessionId);
  try {
    linkSync(file, `${file}.sealed-${fence.headDigest.slice(0, 16)}`);
  } catch (error: unknown) {
    // Kept by an interrupted reseal (EEXIST), or there is no file left to keep (ENOENT).
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code !== "EEXIST" && code !== "ENOENT") {
      throw error;
    }
  }
  writeDurably(file, segment.bytes);
  rmSync(auditFencePathOf(stateDir, sessionId), { force: true });
  syncDirectory(dirname(file));
}
