// Tool-call checkpoint chain and async anchor queue (Realm Native Graph Programme n2-3, SPE-45718).
//
// Every admitted tool call already writes an admission + result pair to the session's
// audit log (src/audit/log.ts). This module distils each completed pair into one
// checkpoint record — the n5 ledger payload: a hash of the tool name, its args and the
// redacted diff — and hash-chains the records in <stateDir>/ledger/<sessionId>.chain.jsonl
// under the audit chain's discipline (seq/prev over raw line bytes, the audit writer's
// file discipline). Content is never stored: a write's redacted diff is its content
// sha256, exactly as the audit log treats it, and a non-file tool's record is
// metadata-only. A record is a pure function of its audit pair (its `at` is the result
// line's), so the chain is byte-reproducible from the audit log, which stays the
// durable source: the ledger derives, it never originates.
//
// Anchoring is asynchronous. When the chain head advances, the ledger ensures a
// pending anchor job for the audit prefix the head covers, over the existing anchor
// machinery (src/audit/anchor.ts): an AnchorRecord built over that prefix, identified
// by a deterministic receipt id, persisted as append-only job lines in
// <stateDir>/ledger/<sessionId>.anchors.jsonl and folded on read. A worker publishes
// pending jobs when a publisher is configured; with none, or while publishing fails,
// jobs stay pending — pending persists across restarts and tool calls never block on
// the ledger. This module reads no process.env; the entry edge builds the publisher.

import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import {
  AnchorError,
  buildAnchorRecord,
  parseAnchorRecord,
  splitAuditLines,
  type AnchorRecord,
} from "./anchor.js";
import {
  AUDIT_GENESIS_PREV,
  AUDIT_LINE_MAX_BYTES,
  readChainHead,
  sha256Hex,
  type ChainHead,
} from "./chain.js";
import type { ExecSummary } from "./log.js";
import { isAnchorJobKind, type AnchorJobKind } from "./anchor-digests.js";

// The session id names the ledger files, so it must be a safe file-name component.
// The same set src/audit/log.ts accepts, duplicated because that module's pattern is
// not exported (D-20).
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;

// All seventeen distilled dispatcher tools (run_code distils like exec, from its audit summary; Phase 91 added edit, checkpoint_create, checkpoint_restore,
// checkpoint_list and rollback to the frozen six; Phase 96 added the five knowledge tools; heal is not
// distilled — it repairs host Realm state, not workspace files). An edit's inner write pair runs under the
// same correlation id and overwrites the outer edit admission in the pending map, so the inner
// write is the pair that distils and the outer edit result finds no admission: an edit is
// distilled exactly once, as its write, and never double-counted.
const TOOL_NAMES: readonly string[] = [
  "exec",
  "run_code",
  "read",
  "write",
  "list",
  "status",
  "retry",
  "edit",
  "checkpoint_create",
  "checkpoint_restore",
  "checkpoint_list",
  "rollback",
  "skills_list",
  "skills_read",
  "lessons_search",
  "lessons_read",
  "kb_search",
];

// The first retry delay after a failed publish, and the cap the doubling stops at.
const ANCHOR_RETRY_BASE_MS = 5_000;
const ANCHOR_RETRY_MAX_MS = 300_000;
// How often the ledger's timer retries pending anchor jobs when a publisher is set.
const ANCHOR_WORKER_INTERVAL_MS = 30_000;

// The structural shape of one parsed audit line, declared here so this module does
// not import the contract layer (D-20). Every field is optional: a line that lacks
// what a pair needs is simply not distilled.
export interface AuditPairLine {
  readonly seq?: number;
  readonly at?: string;
  readonly sessionId?: string;
  readonly correlationId?: string;
  readonly tool?: string;
  readonly outcome?: string;
  readonly phase?: string;
  readonly path?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly execSummary?: ExecSummary;
}

// One distilled checkpoint, before the chain fields (seq, prev) are stamped.
export interface CheckpointDraft {
  readonly at: string;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly tool: string;
  readonly outcome: string;
  // sha256 of the canonical call payload (tool name + args + redacted diff).
  readonly call: string;
  // The audit seq of the pair's result line: the dedupe cursor of the derivation.
  readonly auditSeq: number;
}

// One checkpoint record as stored: the draft under its chain fields.
export interface CheckpointRecord extends CheckpointDraft {
  readonly seq: number;
  readonly prev: string;
}

// Publishes one anchor record and resolves with the transaction signature. The
// entry edge builds it from loadAnchorKey + createJsonRpc + publishAnchor
// (src/audit/anchor.ts), so the devnet genesis check runs before any send.
export type AnchorPublisher = (record: AnchorRecord) => Promise<{ readonly signature: string }>;

export type AnchorJobState = "pending" | "anchored" | "superseded";

// One anchor job, folded from the queue file. A pending job is the offline state:
// it persists until a publish succeeds or a newer head supersedes it.
export interface AnchorJob {
  readonly receiptId: string;
  // The queue-local discriminator: "audit" for a checkpoint job, else the Phase 93 cadence kind whose digest the record's rootSha256 commits to.
  readonly kind: AnchorJobKind;
  readonly state: AnchorJobState;
  readonly record: AnchorRecord;
  readonly createdAt: string;
  readonly attempts: number;
  // The catalogue code of the last failed publish. Present only after a failure.
  readonly lastError?: ErrorCode;
  // ISO time the next publish attempt becomes due. Present only after a failure.
  readonly nextAttemptAt?: string;
  // The transaction signature of the successful publish. Present only when anchored.
  readonly signature?: string;
  readonly anchoredAt?: string;
  // The receipt id of the job that replaced this one. Present only when superseded.
  readonly supersededBy?: string;
}

export interface CheckpointChainVerification {
  readonly ok: boolean;
  readonly records: number;
  readonly head?: { readonly seq: number; readonly hash: string };
  readonly broken?: { readonly line: number; readonly reason: string };
}

// Canonical JSON: object keys sorted at every depth, so the payload hash does
// not depend on the parsed line's key order. The exec summary passes through as
// the redacted data the audit line already holds; nothing is rebuilt here.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  // The remaining values are JSON data (the payloads and the parsed summary):
  // a string, number or boolean, each with a JSON text. Undefined has none and
  // renders as null, as an object's undefined member would vanish.
  if (value === undefined) {
    return "null";
  }
  return JSON.stringify(value);
}

// The canonical call payload of one pair (n5): the tool name, its args and the
// redacted diff, in a fixed key order. Undefined when the pair does not carry what
// its tool's payload needs. A write that failed records the admission digest (the
// attempted content) with no result facts; a read that found nothing records the
// path alone.
function canonicalCallPayload(
  admission: AuditPairLine,
  result: AuditPairLine,
): Record<string, unknown> | undefined {
  const tool = result.tool ?? admission.tool;
  switch (tool) {
    case "write": {
      const path = result.path ?? admission.path;
      const sha256 = result.sha256 ?? admission.sha256;
      if (path === undefined || sha256 === undefined) {
        return undefined;
      }
      return { tool, path, ...(result.bytes === undefined ? {} : { bytes: result.bytes }), sha256 };
    }
    case "read":
    case "edit": {
      // An edit's outer pair carries only its path (the digest rides on the inner write pair
      // distilled under the same correlation id); when bytes/sha256 are present they join.
      const path = result.path ?? admission.path;
      if (path === undefined) {
        return undefined;
      }
      return {
        tool,
        path,
        ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
        ...(result.sha256 === undefined ? {} : { sha256: result.sha256 }),
      };
    }
    case "list": {
      const path = result.path ?? admission.path;
      if (path === undefined) {
        return undefined;
      }
      return { tool, path };
    }
    case "exec":
    case "run_code": {
      const summary = result.execSummary ?? admission.execSummary;
      if (summary === undefined) {
        return undefined;
      }
      return { tool, execSummary: summary };
    }
    case "status":
    case "retry":
    case "checkpoint_create":
    case "checkpoint_restore":
    case "checkpoint_list": {
      // Non-file and session tools are metadata-only (n5): the tool name alone.
      return { tool };
    }
    case "rollback": {
      const path = result.path ?? admission.path;
      return path === undefined ? { tool } : { tool, path };
    }
    case "skills_list":
    case "skills_read":
    case "lessons_search":
    case "lessons_read":
    case "kb_search": {
      // Knowledge tools distil metadata-only and never carry a path: the name is
      // resolved server-side, so an admission/result path would fork the chain
      // with a caller-controlled segment.
      return { tool };
    }
    default:
      return undefined;
  }
}

// The call digest the checkpoint record of a successful write carries when the write left exactly this content at this path:
// the digest of the canonical write payload (tool, path, byte count, sha256). Rollback replay compares it with the record to
// prove a file still holds what the audited write produced, without storing any file content in the chain.
export function writeCallDigestOf(path: string, bytes: number, sha256: string): string {
  return sha256Hex(Buffer.from(canonicalJson({ tool: "write", path, bytes, sha256 }), "utf8"));
}

// Distils one completed audit pair into a checkpoint draft. Undefined unless the
// result line closes a pair of one of the seventeen distilled tools: a result or reconciliation
// phase, a correlation id, a seq and a timestamp, and the payload its tool needs.
export function distillCheckpointDraft(
  admission: AuditPairLine,
  result: AuditPairLine,
): CheckpointDraft | undefined {
  if (result.phase !== "result" && result.phase !== "reconciliation") {
    return undefined;
  }
  const correlationId = result.correlationId ?? admission.correlationId;
  const sessionId = result.sessionId ?? admission.sessionId;
  const outcome = result.outcome;
  if (
    correlationId === undefined ||
    sessionId === undefined ||
    outcome === undefined ||
    result.at === undefined ||
    typeof result.seq !== "number"
  ) {
    return undefined;
  }
  const payload = canonicalCallPayload(admission, result);
  if (payload === undefined) {
    return undefined;
  }
  return {
    at: result.at,
    sessionId,
    correlationId,
    tool: payload["tool"] as string,
    outcome,
    call: sha256Hex(Buffer.from(canonicalJson(payload), "utf8")),
    auditSeq: result.seq,
  };
}

// The receipt id of the job that anchors one record: deterministic in the record's
// identity (session, covered line count, root), so ensuring the same head twice is
// one job, never two.
export function receiptIdForAnchor(sessionId: string, record: AnchorRecord): string {
  const digest = sha256Hex(Buffer.from(`${sessionId}:${String(record.lineCount)}:${record.rootSha256}`, "utf8"));
  return `anc-${digest.slice(0, 32)}`;
}

// The receipt id of one cadence job: deterministic in (session, kind, digest), so
// ensuring the same digest twice is one job, and kinds never collide.
export function receiptIdForCadenceAnchor(
  sessionId: string,
  kind: Exclude<AnchorJobKind, "audit">,
  digestSha256: string,
): string {
  const digest = sha256Hex(Buffer.from(`${sessionId}:${kind}:${digestSha256}`, "utf8"));
  return `anc-${digest.slice(0, 32)}`;
}

// The delay before the next publish attempt after `attempts` failures: 5s doubling
// to a 5-minute cap (n6: timeout/backoff everywhere).
export function anchorRetryDelayMs(attempts: number): number {
  const doublings = Math.max(0, attempts - 1);
  return Math.min(ANCHOR_RETRY_BASE_MS * 2 ** doublings, ANCHOR_RETRY_MAX_MS);
}

function ledgerDir(stateDir: string): string {
  return join(stateDir, "ledger");
}

function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function chainFileOf(stateDir: string, sessionId: string): string {
  assertSafeSessionId(sessionId);
  return join(ledgerDir(stateDir), `${sessionId}.chain.jsonl`);
}

function queueFileOf(stateDir: string, sessionId: string): string {
  assertSafeSessionId(sessionId);
  return join(ledgerDir(stateDir), `${sessionId}.anchors.jsonl`);
}

// Appends one line to a ledger file under the audit writer's discipline (0700
// directory, refused when symlinked; 0600 file; O_APPEND without following links;
// fsync before close; the directory fsynced when this call created the file). A
// torn tail from a crash mid-append is closed with a newline prefix in the same
// call, as the audit writer does (D-1403). Every failure throws; the ledger's
// public surface contains them.
function appendLedgerLine(stateDir: string, file: string, text: string): void {
  const dir = ledgerDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("ledger directory is not a real directory");
  }
  if (Buffer.byteLength(text, "utf8") > AUDIT_LINE_MAX_BYTES) {
    throw new Error("ledger line exceeds the chain bound");
  }
  const line = Buffer.from(`${text}\n`, "utf8");
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  let created = false;
  try {
    fd = openSync(file, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
  } catch (error: unknown) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
      throw error;
    }
    fd = openSync(file, flags);
  }
  try {
    fchmodSync(fd, 0o600);
    const needsNewline = !created && lastByteIsNotNewline(file);
    const payload = needsNewline ? Buffer.concat([Buffer.from("\n", "utf8"), line]) : line;
    if (payload.length > AUDIT_LINE_MAX_BYTES + 1) {
      throw new Error("ledger line exceeds the chain bound");
    }
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) {
    const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

function lastByteIsNotNewline(file: string): boolean {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("ledger file is not a regular file");
    }
    if (stat.size === 0) {
      return false;
    }
    const tail = Buffer.alloc(1);
    readSync(fd, tail, 0, 1, stat.size - 1);
    return tail[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

// Reads a ledger file's lines. A missing file is no lines; any other read failure
// throws. A symlinked file is refused, as the audit reader refuses it.
function readLedgerLines(file: string): string[] {
  if (!existsSync(file)) {
    return [];
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("ledger file is not a regular file");
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  if (text.length === 0) {
    return [];
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function parseObjectLine(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isRecordShape(value: Record<string, unknown>): value is Record<string, unknown> & CheckpointRecord {
  return (
    typeof value["seq"] === "number" &&
    typeof value["prev"] === "string" &&
    HEX64.test(value["prev"]) &&
    typeof value["at"] === "string" &&
    typeof value["sessionId"] === "string" &&
    typeof value["correlationId"] === "string" &&
    typeof value["tool"] === "string" &&
    typeof value["outcome"] === "string" &&
    typeof value["call"] === "string" &&
    HEX64.test(value["call"]) &&
    typeof value["auditSeq"] === "number"
  );
}

// The chain's records, leniently: lines that do not parse or do not carry the
// record shape are skipped. verifyCheckpointChain is the strict reader.
// Exported for rollback planning (n2-4 SPE-45731): the plan walks records, but
// only a verifyCheckpointChain pass authorizes execution.
export function readCheckpointRecords(stateDir: string, sessionId: string): CheckpointRecord[] {
  const records: CheckpointRecord[] = [];
  for (const text of readLedgerLines(chainFileOf(stateDir, sessionId))) {
    const parsed = parseObjectLine(text);
    if (parsed !== undefined && isRecordShape(parsed)) {
      records.push(parsed);
    }
  }
  return records;
}

// Verifies the checkpoint chain in one pass: every line a chained record, seq
// from 1 without gap or regress, each prev the sha256 of the previous raw line
// (a break is reported at the successor line, as the audit verifier reports it).
export function verifyCheckpointChain(stateDir: string, sessionId: string): CheckpointChainVerification {
  const lines = readLedgerLines(chainFileOf(stateDir, sessionId));
  let prevRaw = AUDIT_GENESIS_PREV;
  let lastSeq = 0;
  let head: { seq: number; hash: string } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index] ?? "";
    const lineNo = index + 1;
    if (Buffer.byteLength(text, "utf8") > AUDIT_LINE_MAX_BYTES) {
      return { ok: false, records: lastSeq, broken: { line: lineNo, reason: "line-too-long" } };
    }
    const parsed = parseObjectLine(text);
    if (parsed === undefined || !isRecordShape(parsed)) {
      return { ok: false, records: lastSeq, broken: { line: lineNo, reason: "unchained-line" } };
    }
    if (parsed.seq !== lastSeq + 1) {
      return {
        ok: false,
        records: lastSeq,
        broken: { line: lineNo, reason: parsed.seq > lastSeq ? "seq-gap" : "seq-regress" },
      };
    }
    if (parsed.prev !== prevRaw) {
      return { ok: false, records: lastSeq, broken: { line: lineNo, reason: "prev-mismatch" } };
    }
    lastSeq = parsed.seq;
    prevRaw = sha256Hex(Buffer.from(text, "utf8"));
    head = { seq: parsed.seq, hash: prevRaw };
  }
  return { ok: true, records: lastSeq, ...(head === undefined ? {} : { head }) };
}

// Appends one record under its chain fields. The head is read from the file tail
// on every append, so a restart needs no saved cursor (the audit chain's rule).
function appendCheckpointRecord(stateDir: string, draft: CheckpointDraft): CheckpointRecord {
  const file = chainFileOf(stateDir, draft.sessionId);
  const head = chainHeadOf(file);
  const record: CheckpointRecord = { seq: head.nextSeq, prev: head.prevHash, ...draft };
  appendLedgerLine(stateDir, file, JSON.stringify(record));
  return record;
}

function chainHeadOf(file: string): ChainHead {
  if (!existsSync(file)) {
    return { nextSeq: 1, prevHash: AUDIT_GENESIS_PREV, needsNewline: false };
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readChainHead(fd);
  } finally {
    closeSync(fd);
  }
}

type QueueLine =
  | {
      readonly kind: "created";
      readonly receiptId: string;
      readonly at: string;
      readonly record: AnchorRecord;
      // Phase 93 cadence kind; absent on audit jobs and on lines written before it existed.
      readonly jobKind?: AnchorJobKind;
    }
  | {
      readonly kind: "attempt";
      readonly receiptId: string;
      readonly at: string;
      readonly attempts: number;
      readonly lastError: ErrorCode;
      readonly nextAttemptAt: string;
    }
  | { readonly kind: "anchored"; readonly receiptId: string; readonly at: string; readonly signature: string }
  | { readonly kind: "superseded"; readonly receiptId: string; readonly at: string; readonly by: string };

// Folds the queue file into the current job per receipt id: the created line
// carries the record; later lines move the state. Lines of an unknown shape or
// an unknown receipt are ignored, so a torn or foreign line cannot wedge a read.
function foldQueue(stateDir: string, sessionId: string): AnchorJob[] {
  const jobs = new Map<string, AnchorJob>();
  for (const text of readLedgerLines(queueFileOf(stateDir, sessionId))) {
    const line = parseObjectLine(text);
    if (line === undefined || typeof line["receiptId"] !== "string" || typeof line["at"] !== "string") {
      continue;
    }
    const receiptId = line["receiptId"];
    const at = line["at"];
    if (line["kind"] === "created") {
      const record = parseAnchorRecord(line["record"]);
      const prior = jobs.get(receiptId);
      // A repeated created line for a superseded job revives it as a fresh
      // pending job (the same receipt recurs after supersession; see
      // enqueueAnchorDigest). A repeat for a pending or anchored job is
      // ignored, exactly as a duplicate created line always was.
      if (record !== undefined && (prior === undefined || prior.state === "superseded")) {
        jobs.set(receiptId, {
          receiptId,
          state: "pending",
          kind: isAnchorJobKind(line["jobKind"]) ? line["jobKind"] : "audit",
          record,
          createdAt: at,
          attempts: 0,
        });
      }
      continue;
    }
    const job = jobs.get(receiptId);
    if (job === undefined) {
      continue;
    }
    if (line["kind"] === "attempt" && typeof line["attempts"] === "number" && typeof line["nextAttemptAt"] === "string") {
      jobs.set(receiptId, {
        ...job,
        attempts: line["attempts"],
        ...(typeof line["lastError"] === "string" ? { lastError: line["lastError"] as ErrorCode } : {}),
        nextAttemptAt: line["nextAttemptAt"],
      });
    } else if (line["kind"] === "anchored" && typeof line["signature"] === "string") {
      jobs.set(receiptId, { ...job, state: "anchored", signature: line["signature"], anchoredAt: at });
    } else if (line["kind"] === "superseded" && typeof line["by"] === "string") {
      if (job.state === "pending") {
        jobs.set(receiptId, { ...job, state: "superseded", supersededBy: line["by"] });
      }
    }
  }
  return [...jobs.values()];
}

// Every anchor job for one session, folded from its queue file. Throws on an
// unreadable queue (a missing file folds to no jobs); callers that must not
// fail contain it. Doctor counts and the rollback anchor gate read through
// this, so the queue fold lives in exactly one place.
export function anchorJobsOf(stateDir: string, sessionId: string): AnchorJob[] {
  return foldQueue(stateDir, sessionId);
}

// Every anchor job of one cadence kind for one session (Phase 93), folded by the
// same fold anchorJobsOf uses. Throws on an unreadable queue, like anchorJobsOf.
export function anchorJobsOfKind(
  stateDir: string,
  sessionId: string,
  kind: AnchorJobKind,
): AnchorJob[] {
  return foldQueue(stateDir, sessionId).filter((job) => job.kind === kind);
}

export interface CheckpointLedgerOptions {
  readonly stateDir: string;
  readonly sessionId: string;
  // The ledger's clock: job timestamps and retry due-times. Defaults to the wall clock.
  readonly now?: () => Date;
  // The anchor publisher. Absent, jobs are recorded and stay pending: the queue is
  // the offline state, and the operator's key is what turns pending into published.
  readonly publisher?: AnchorPublisher;
  // The session's graph binding, read when a job is built (anchor record v2).
  readonly graphIdOf?: () => string | undefined;
  // The session's anchor pseudonym (anchor record v3, Phase 92), read when a job is built.
  // When this resolver is supplied, jobs are built only with a pseudonym: an undefined return
  // (the mapping is unavailable or corrupt) skips job creation this pass rather than falling
  // back to a sessionId-bearing record, so pseudonymized publishing never leaks the session id.
  readonly pseudonymOf?: () => string | undefined;
  // The worker timer's period. Defaults to ANCHOR_WORKER_INTERVAL_MS.
  readonly retryIntervalMs?: number;
}

// The per-session checkpoint ledger. observe() is the dispatcher's poke: it only
// schedules a drain, so a tool call never waits on the ledger. Every public
// method contains its failures (the last is kept on lastError): the ledger is
// best-effort machinery beside the audit log, never a reason a call fails.
export class CheckpointLedger {
  private readonly stateDir: string;
  private readonly sessionId: string;
  private readonly now: () => Date;
  private readonly publisher: AnchorPublisher | undefined;
  private readonly graphIdOf: (() => string | undefined) | undefined;
  private readonly pseudonymOf: (() => string | undefined) | undefined;
  private readonly retryIntervalMs: number;

  #lastError: ErrorCode | undefined;
  #syncPartial = 0;
  #drainScheduled = false;
  #tail: Promise<void> = Promise.resolve();
  // The audit derivation cursor: bytes and physical lines consumed, the pending
  // admissions by correlation id, and the newest distilled result seq. The cursor
  // is in-memory; a restart rescans from the start and the auditSeq dedupe keeps
  // the rescan from duplicating records.
  #offset = 0;
  #lineNo = 0;
  // sha256 of the consumed audit prefix (bytes[0:#offset]): a replaced log of
  // equal or greater length is rescanned instead of skipped.
  #prefixHash = sha256Hex(Buffer.alloc(0));
  #pendingAdmissions = new Map<string, AuditPairLine>();
  #lastAuditSeq: number | undefined;
  #headLine = 0;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: CheckpointLedgerOptions) {
    if (!SAFE_SESSION_ID.test(options.sessionId)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.stateDir = options.stateDir;
    this.sessionId = options.sessionId;
    this.now = options.now ?? (() => new Date());
    this.publisher = options.publisher;
    this.graphIdOf = options.graphIdOf;
    this.pseudonymOf = options.pseudonymOf;
    this.retryIntervalMs = options.retryIntervalMs ?? ANCHOR_WORKER_INTERVAL_MS;
  }

  // The catalogue code of the last contained failure, when one has happened.
  get lastError(): ErrorCode | undefined {
    return this.#lastError;
  }

  // Pokes the ledger after an audit line lands. Schedules one coalesced drain on
  // a microtask; never throws and never blocks the caller.
  observe(): void {
    if (this.#drainScheduled) {
      return;
    }
    this.#drainScheduled = true;
    queueMicrotask(() => {
      this.#drainScheduled = false;
      void this.#enqueue(() => this.#drain());
    });
  }

  // Starts the retry timer. Only a configured publisher has anything to retry;
  // without one, start is a no-op and pending jobs simply persist.
  start(): void {
    if (this.publisher === undefined || this.#timer !== undefined) {
      return;
    }
    this.#timer = setInterval(() => {
      void this.#enqueue(() => this.#drain());
    }, this.retryIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  // A final drain + publish pass, awaited: the handle-close path. Never throws.
  async flush(): Promise<void> {
    await this.#enqueue(() => this.#drain());
  }

  // The chain's records as stored. Never throws; a read failure is contained.
  records(): CheckpointRecord[] {
    try {
      return readCheckpointRecords(this.stateDir, this.sessionId);
    } catch {
      this.#lastError = "AUDIT_WRITE_FAILED";
      return [];
    }
  }

  // Every anchor job, folded from the queue file. Never throws.
  jobs(): AnchorJob[] {
    try {
      return foldQueue(this.stateDir, this.sessionId);
    } catch {
      this.#lastError = "AUDIT_WRITE_FAILED";
      return [];
    }
  }

  // The jobs still waiting to publish: the offline set Step 4's ledgered
  // rollback consults.
  pendingJobs(): AnchorJob[] {
    return this.jobs().filter((job) => job.state === "pending");
  }

  // Phase 93 cadence: ensures a pending job whose record root commits to one
  // redacted digest (anchor-digests.ts), superseding a still-pending job of the
  // same kind. The record is version 3 (pseudonym only, never a session id); a
  // malformed digest or pseudonym is contained like every ledger failure, and a
  // publish is scheduled on the ledger's drain, never awaited by the caller.
  // With no publisher the job simply stays pending, exactly like an audit job.
  // A recurrence while the job is pending or anchored is idempotent, but a
  // superseded job (terminal and unpublished) revives on recurrence: the same
  // deterministic receipt id is re-created as a fresh pending job (foldQueue
  // revives it on the repeated created line) instead of being short-circuited
  // into never publishing.
  // Returns the receipt id, or undefined when the enqueue was contained.
  enqueueAnchorDigest(input: {
    readonly kind: Exclude<AnchorJobKind, "audit">;
    readonly digestSha256: string;
    readonly pseudonym: string;
  }): string | undefined {
    try {
      if (!HEX64.test(input.digestSha256) || !/^[0-9a-f]{16}$/.test(input.pseudonym)) {
        throw new AnchorError("cadence digest or pseudonym is malformed", "SCHEMA_INVALID");
      }
      const receiptId = receiptIdForCadenceAnchor(this.sessionId, input.kind, input.digestSha256);
      const jobs = foldQueue(this.stateDir, this.sessionId);
      const existing = jobs.find((job) => job.receiptId === receiptId);
      if (existing !== undefined && existing.state !== "superseded") {
        return receiptId;
      }
      const at = this.now().toISOString();
      for (const job of jobs) {
        if (job.state === "pending" && job.kind === input.kind) {
          const line: QueueLine = { kind: "superseded", receiptId: job.receiptId, at, by: receiptId };
          appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(line));
        }
      }
      const record: AnchorRecord = {
        version: 3,
        pseudonym: input.pseudonym,
        lineCount: 1,
        rootSha256: input.digestSha256,
        createdAt: at,
      };
      const created: QueueLine = { kind: "created", receiptId, at, record, jobKind: input.kind };
      appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(created));
      void this.#enqueue(() => this.#drain());
      return receiptId;
    } catch (error: unknown) {
      this.#lastError = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
      return undefined;
    }
  }

  // One derivation pass over the audit log: appends the records of every pair
  // completed since the cursor, then ensures the head's anchor job. Returns the
  // records appended. Contained: a failure sets lastError and returns what was
  // appended before it.
  syncNow(): number {
    this.#syncPartial = 0;
    try {
      return this.#sync();
    } catch (error: unknown) {
      this.#lastError = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
      return this.#syncPartial;
    }
  }

  // One publish pass over the due pending jobs. Contained, like syncNow.
  // Serialized through #enqueue so a concurrent flush/drain cannot publish
  // the same pending job twice.
  async processAnchorsNow(): Promise<void> {
    await this.#enqueue(async () => {
      try {
        await this.#processAnchors();
      } catch (error: unknown) {
        this.#lastError = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
      }
    });
  }

  #enqueue(step: () => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        await step();
      } catch {
        // #drain contains its own failures; this guard keeps the chain alive
        // even if a contained step is ever replaced by a throwing one.
      }
    };
    this.#tail = this.#tail.then(run, run);
    return this.#tail;
  }

  async #drain(): Promise<void> {
    this.syncNow();
    try {
      await this.#processAnchors();
    } catch (error: unknown) {
      this.#lastError = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
    }
  }

  #sync(): number {
    const file = join(this.stateDir, "audit", `${this.sessionId}.jsonl`);
    if (!existsSync(file)) {
      return 0;
    }
    const auditFd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      if (!fstatSync(auditFd).isFile()) {
        throw new AnchorError("audit log is not a regular file", "SCHEMA_INVALID");
      }
      bytes = readFileSync(auditFd);
    } finally {
      closeSync(auditFd);
    }
    if (
      bytes.length < this.#offset ||
      sha256Hex(bytes.subarray(0, Math.min(this.#offset, bytes.length))) !== this.#prefixHash
    ) {
      // The log was replaced or truncated: rescan from the start. The auditSeq
      // dedupe below keeps the rescan from duplicating records. The head line
      // is reset too: the old audit seq may be absent in the new log, and a
      // stale headLine would slice the anchor prefix to the wrong length.
      this.#offset = 0;
      this.#lineNo = 0;
      this.#headLine = 0;
      this.#prefixHash = sha256Hex(Buffer.alloc(0));
      this.#pendingAdmissions.clear();
    }
    let lastAuditSeq = this.#lastAuditSeq;
    if (lastAuditSeq === undefined) {
      const existing = readCheckpointRecords(this.stateDir, this.sessionId);
      const last = existing[existing.length - 1];
      lastAuditSeq = last === undefined ? 0 : last.auditSeq;
      this.#lastAuditSeq = lastAuditSeq;
    }
    let appended = 0;
    let cursor = this.#offset;
    let lineNo = this.#lineNo;
    let headLine = this.#headLine;
    while (cursor < bytes.length) {
      const newline = bytes.indexOf(0x0a, cursor);
      if (newline < 0) {
        break;
      }
      const lineBytes = bytes.subarray(cursor, newline);
      cursor = newline + 1;
      lineNo += 1;
      const parsed = parseObjectLine(lineBytes.toString("utf8"));
      if (parsed === undefined) {
        continue;
      }
      const line = parsed as AuditPairLine;
      if (typeof line.seq === "number" && line.seq === lastAuditSeq) {
        // The line the chain head already covers: its physical number is the
        // head's anchor prefix length.
        headLine = lineNo;
      }
      const correlationId = line.correlationId;
      if (correlationId === undefined || typeof line.tool !== "string" || !TOOL_NAMES.includes(line.tool)) {
        continue;
      }
      if (line.phase === "admission") {
        this.#pendingAdmissions.set(correlationId, line);
        continue;
      }
      if (line.phase !== "result" && line.phase !== "reconciliation") {
        continue;
      }
      const admission = this.#pendingAdmissions.get(correlationId);
      if (admission === undefined) {
        continue;
      }
      this.#pendingAdmissions.delete(correlationId);
      if (typeof line.seq !== "number" || line.seq <= lastAuditSeq) {
        continue;
      }
      const draft = distillCheckpointDraft(admission, line);
      if (draft === undefined) {
        continue;
      }
      if (draft.sessionId !== this.sessionId) {
        continue;
      }
      appendCheckpointRecord(this.stateDir, draft);
      lastAuditSeq = draft.auditSeq;
      this.#lastAuditSeq = lastAuditSeq;
      headLine = lineNo;
      appended += 1;
      this.#syncPartial = appended;
    }
    this.#lineNo = lineNo;
    this.#headLine = headLine;
    this.#offset = cursor;
    this.#prefixHash = sha256Hex(bytes.subarray(0, cursor));
    if (headLine > 0) {
      this.#ensureAnchorJob(bytes, headLine);
    }
    return appended;
  }

  // Ensures a job exists for the audit prefix of `throughLine` lines: builds the
  // record over that prefix, derives its receipt id, and appends the created
  // line — after superseding every still-pending older job. A job that already
  // exists for the receipt (pending or anchored) makes this a no-op.
  #ensureAnchorJob(auditBytes: Buffer, throughLine: number): void {
    const lines = splitAuditLines(auditBytes).slice(0, throughLine);
    if (lines.length === 0) {
      return;
    }
    // Pseudonymized mode (Phase 92): a supplied resolver means v3 records only. An undefined
    // pseudonym skips job creation this pass instead of minting a sessionId-bearing record.
    const pseudonym = this.pseudonymOf?.();
    if (this.pseudonymOf !== undefined && pseudonym === undefined) {
      return;
    }
    const graphId = this.graphIdOf?.();
    const record = buildAnchorRecord({
      sessionId: this.sessionId,
      lines,
      createdAt: this.now(),
      ...(pseudonym === undefined ? (graphId === undefined ? {} : { graphId }) : { pseudonym }),
    });
    const receiptId = receiptIdForAnchor(this.sessionId, record);
    const jobs = foldQueue(this.stateDir, this.sessionId);
    if (jobs.some((job) => job.receiptId === receiptId)) {
      return;
    }
    const at = this.now().toISOString();
    for (const job of jobs) {
      if (job.state === "pending" && job.kind === "audit") {
        const line: QueueLine = { kind: "superseded", receiptId: job.receiptId, at, by: receiptId };
        appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(line));
      }
    }
    const created: QueueLine = { kind: "created", receiptId, at, record };
    appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(created));
  }

  async #processAnchors(): Promise<void> {
    if (this.publisher === undefined) {
      return;
    }
    const nowMs = this.now().getTime();
    for (const job of foldQueue(this.stateDir, this.sessionId)) {
      if (job.state !== "pending") {
        continue;
      }
      if (job.nextAttemptAt !== undefined && Date.parse(job.nextAttemptAt) > nowMs) {
        continue;
      }
      try {
        const { signature } = await this.publisher(job.record);
        const line: QueueLine = {
          kind: "anchored",
          receiptId: job.receiptId,
          at: this.now().toISOString(),
          signature,
        };
        appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(line));
      } catch (error: unknown) {
        const attempts = job.attempts + 1;
        const line: QueueLine = {
          kind: "attempt",
          receiptId: job.receiptId,
          at: this.now().toISOString(),
          attempts,
          lastError: error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED",
          nextAttemptAt: new Date(this.now().getTime() + anchorRetryDelayMs(attempts)).toISOString(),
        };
        appendLedgerLine(this.stateDir, queueFileOf(this.stateDir, this.sessionId), JSON.stringify(line));
      }
    }
  }
}
