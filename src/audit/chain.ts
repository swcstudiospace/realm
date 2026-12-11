// Hash chain for the audit log (OBS-01, D-1702). Each new line carries `seq` and `prev`.
// `prev` is the lowercase hex sha256 of the previous physical line's raw bytes, without
// the trailing newline. The first line of a new file uses 64 zeros. The head is read from
// the file tail on every append, so a restart needs no saved cursor.
//
// A pre-chain file has no marker line. The first chained line commits to the last legacy
// line only. A malformed LAST line (torn with no trailing newline, garbage, or over the
// line bound) is salvaged by the writer (SPE-47106): it is closed with a newline when
// unterminated, preserved verbatim as its own physical line, and the next line commits to
// its hash with the seq after the last chained line before it, so appends resume and the
// verifier reports that line as unparsed. Damage deeper than the last line is not salvaged:
// readChainHead throws MalformedAuditTailError and the append refuses.
//
// The chain alone cannot see a log that was cut short or rewritten consistently from some
// line on. checkAuditFile adds two externally held checks. A head pin, "<seq>:<sha256>" of
// the newest chained line known at save time, reports tail-loss when the log is shorter, and
// prefix-changed when that line's bytes differ. An anchor record (realm anchor, see
// anchor.ts) commits to the first lineCount lines by Merkle root; a shorter log reports
// shorter-log and a changed prefix reports prefix-changed. Lines past the anchored count pass.

import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { AnchorError, newLeafHash, nodeHash, type AnchorMismatch, type AnchorRecord } from "./anchor.js";
import type { ErrorCode } from "../core/errors.js";

export const AUDIT_LINE_MAX_BYTES = 4 * 1024 * 1024;
export const AUDIT_GENESIS_PREV = "0".repeat(64);

const READ_CHUNK_BYTES = 64 * 1024;
const SEQ_LOOKBACK_LINES = 64;
const HEX64 = /^[0-9a-f]{64}$/;
const CHECKPOINT = /^([1-9][0-9]*):([0-9a-f]{64})$/;

export interface ChainHead {
  readonly nextSeq: number;
  readonly prevHash: string;
  readonly needsNewline: boolean;
}

// A malformed audit tail beyond salvage (SPE-47106): an unparsable or over-bound line that is not
// the LAST physical line. src/audit/log.ts maps it to AUDIT_WRITE_FAILED with causeCode
// SCHEMA_INVALID, distinct from an open/fsync failure, which carries no cause. A malformed last
// line never throws this: readChainHead salvages it (see there).
export class MalformedAuditTailError extends Error {
  constructor() {
    super("audit tail is malformed beyond the last line");
    this.name = "MalformedAuditTailError";
  }
}

// The newest chained line verified by one pass: its seq, its 1-based physical line number,
// and the sha256 of its raw bytes (the value the next line's `prev` must equal).
export interface AuditHead {
  readonly seq: number;
  readonly line: number;
  readonly hash: string;
}

export type ChainBreakReason =
  | "bad-chain-start"
  | "unchained-line"
  | "seq-gap"
  | "seq-regress"
  | "prev-mismatch"
  | "line-too-long"
  | "prefix-changed"
  | "tail-loss";

export interface ChainBreak {
  readonly line: number;
  readonly reason: ChainBreakReason;
}

export interface VerifyAuditResult {
  readonly ok: boolean;
  readonly lines: number;
  readonly chainedLines: number;
  readonly legacyLines: number;
  readonly unparsedLines: readonly number[];
  readonly tornTail: boolean;
  readonly head?: AuditHead;
  readonly broken?: ChainBreak;
}

// Typed outcome for a CLI: exit 0 = verified, 1 = the log is broken (the line and reason name
// where a chain or head check failed; an anchor mismatch is in `anchor`), 2 = the check could
// not run (unreadable file or malformed checkpoint argument).
export type AuditCheckReason = ChainBreakReason | "bad-checkpoint" | "unreadable";

// Outcome of an anchor record check. ok false names the mismatch; the count and the file's
// line count let a caller report both.
export type AnchorCheck =
  | { readonly ok: true; readonly lines: number; readonly lineCount: number }
  | { readonly ok: false; readonly lines: number; readonly lineCount: number; readonly reason: AnchorMismatch };

export interface AuditCheck {
  readonly ok: boolean;
  readonly exitCode: 0 | 1 | 2;
  readonly line?: number;
  readonly reason?: AuditCheckReason;
  // The catalogue code of a typed error that stopped the anchor check. Set with exitCode 2 in place of reason.
  readonly code?: ErrorCode;
  readonly lines: number;
  readonly chainedLines: number;
  // Legacy lines before the chain start. They carry no seq and no checkpoint covers them.
  readonly unprotected: number;
  readonly tornTail: boolean;
  // Physical lines that are not JSON objects. Taken from the same pass as lines, chainedLines and head.
  readonly unparsedLines: readonly number[];
  readonly head?: AuditHead;
  // Present when an anchor record was given and the chain verified.
  readonly anchor?: AnchorCheck;
}

export interface AuditCheckOptions {
  // "<seq>:<sha256>" saved from an earlier head. Detects tail loss and a changed head line.
  readonly head?: string;
  // A realm anchor record (see anchor.ts). Detects a shorter log and a changed first lineCount lines.
  readonly anchor?: AnchorRecord;
}

export interface AuditCheckpoint {
  readonly seq: number;
  readonly hash: string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// The index of the last newline in fd[0:end), or -1. Scans backward in fixed chunks, so memory
// stays bounded however long the line ending at `end` is.
function lastNewlineBefore(fd: number, end: number): number {
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  let cursor = end;
  while (cursor > 0) {
    const start = Math.max(0, cursor - READ_CHUNK_BYTES);
    const length = cursor - start;
    if (readSync(fd, chunk, 0, length, start) !== length) {
      throw new Error("audit file tail could not be read");
    }
    const boundary = chunk.lastIndexOf(0x0a, length - 1);
    if (boundary >= 0) {
      return start + boundary;
    }
    cursor = start;
  }
  return -1;
}

// Start of the physical line whose content ends at `end` (its terminating newline's index, or the
// end of file for a torn line): one past the previous newline, or 0 for the first line.
function lineStartBefore(fd: number, end: number): number {
  const boundary = lastNewlineBefore(fd, end);
  return boundary < 0 ? 0 : boundary + 1;
}

function readRangeAt(fd: number, start: number, end: number): Buffer {
  const buf = Buffer.alloc(end - start);
  if (buf.length > 0 && readSync(fd, buf, 0, buf.length, start) !== buf.length) {
    throw new Error("audit file tail could not be read");
  }
  return buf;
}

// sha256 of fd[start:end), streamed in fixed chunks: an over-bound tail line is hashed whole
// without ever being buffered (SPE-47106).
function hashRange(fd: number, start: number, end: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  let offset = start;
  while (offset < end) {
    const length = Math.min(READ_CHUNK_BYTES, end - offset);
    if (readSync(fd, chunk, 0, length, offset) !== length) {
      throw new Error("audit file tail could not be read");
    }
    hash.update(chunk.subarray(0, length));
    offset += length;
  }
  return hash.digest("hex");
}

// The newest chained line at or before the line whose content ends at `end`, searching backward
// over at most SEQ_LOOKBACK_LINES lines. Undefined when none is found, which is how a pre-chain
// log continues at seq 1 (D-1702). Throws MalformedAuditTailError on an unparsable or over-bound
// line met before a chained one: only the LAST physical line may be salvaged, and callers skip
// exactly that line before calling this, so deeper damage still refuses the append.
function chainedBefore(fd: number, end: number): { readonly seq: number; readonly hash: string } | undefined {
  for (let seen = 0, lineEnd = end; seen < SEQ_LOOKBACK_LINES && lineEnd >= 0; seen += 1) {
    const start = lineStartBefore(fd, lineEnd);
    if (lineEnd - start > AUDIT_LINE_MAX_BYTES) {
      throw new MalformedAuditTailError();
    }
    if (lineEnd === start) {
      // An empty line carries no seq; the verifier tolerates it as unparsed, so the search
      // steps over it instead of refusing.
      if (start === 0) {
        break;
      }
      lineEnd = start - 1;
      continue;
    }
    const bytes = readRangeAt(fd, start, lineEnd);
    const record = parseObject(bytes);
    if (record === undefined) {
      throw new MalformedAuditTailError();
    }
    if (isChained(record)) {
      return { seq: record["seq"] as number, hash: sha256Hex(bytes) };
    }
    if (start === 0) {
      break;
    }
    lineEnd = start - 1;
  }
  return undefined;
}

// Reads the chain head from an already-open descriptor, for the next append. `prevHash` is the
// sha256 of the last physical line's raw bytes (without its newline); `nextSeq` is one past the
// newest chained seq; `needsNewline` says the file does not end in a newline, so the writer
// terminates the tail in the same call (D-1403). SPE-47106: a malformed LAST line — torn,
// garbage, or over the line bound — is salvaged rather than refused: the head commits to its
// bytes exactly as to a parseable line, with the seq taken from the last chained line before
// it, and the writer's newline prefix (or its existing terminator) keeps it its own physical
// line, preserved verbatim, which the verifier reports as unparsed. Before this, any such tail
// threw and every later append failed with AUDIT_WRITE_FAILED, bricking the log. Damage deeper
// than the last line still throws MalformedAuditTailError. An over-bound last line is hashed by
// streaming (hashRange), never buffered whole.
export function readChainHead(fd: number): ChainHead {
  const size = fstatSync(fd).size;
  if (size === 0) {
    return { nextSeq: 1, prevHash: AUDIT_GENESIS_PREV, needsNewline: false };
  }
  const needsNewline = readRangeAt(fd, size - 1, size)[0] !== 0x0a;
  const end = needsNewline ? size : size - 1;
  const start = lineStartBefore(fd, end);
  if (end - start > AUDIT_LINE_MAX_BYTES) {
    const before = chainedBefore(fd, start - 1);
    return { nextSeq: before === undefined ? 1 : before.seq + 1, prevHash: hashRange(fd, start, end), needsNewline };
  }
  const bytes = readRangeAt(fd, start, end);
  const record = parseObject(bytes);
  if (record !== undefined && isChained(record)) {
    return { nextSeq: (record["seq"] as number) + 1, prevHash: sha256Hex(bytes), needsNewline };
  }
  // A parseable legacy last line, or a malformed one being salvaged: prev commits to the last
  // line's bytes either way; the seq continues from the last chained line before it.
  const before = chainedBefore(fd, start - 1);
  return { nextSeq: before === undefined ? 1 : before.seq + 1, prevHash: sha256Hex(bytes), needsNewline };
}

// The head of the chain read from the file tail alone: the newest chained line's seq and the sha256 of its raw bytes, the pair
// the full verifier reports, without its line count. A torn last line is not a complete line and is never the head. A malformed
// last COMPLETE line is likewise skipped (the salvaged tail readChainHead commits the next line to), so the head is the chained
// line before it; deeper damage throws and the caller reports the file unreadable.
export interface TailHead {
  readonly seq: number;
  readonly hash: string;
}

function readTailHead(fd: number): TailHead | undefined {
  const size = fstatSync(fd).size;
  if (size === 0) {
    return undefined;
  }
  const lineEnd = lastNewlineBefore(fd, size);
  if (lineEnd < 0) {
    return undefined;
  }
  const start = lineStartBefore(fd, lineEnd);
  if (lineEnd - start > AUDIT_LINE_MAX_BYTES || parseObject(readRangeAt(fd, start, lineEnd)) === undefined) {
    return chainedBefore(fd, start - 1);
  }
  return chainedBefore(fd, lineEnd);
}

export type AuditHeadOutcome =
  | { readonly state: "absent" }
  | { readonly state: "none" }
  | { readonly state: "unreadable" }
  | { readonly state: "head"; readonly head: TailHead };

// The head of one audit file, for the daemon's startup and shutdown records. The file is opened read-only without following a
// symlink, as the verifier opens it. A missing file is absent. Never throws.
export function readAuditHead(file: string): AuditHeadOutcome {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: unknown) {
    const missing = error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
    return missing ? { state: "absent" } : { state: "unreadable" };
  }
  try {
    const head = readTailHead(fd);
    return head === undefined ? { state: "none" } : { state: "head", head };
  } catch {
    // The tail could not be read, or its line is over the bound. The caller logs audit.unreadable.
    return { state: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

// The last maxLines entries of one audit file — complete physical lines
// plus any zero-length gap markers between collected segments — returned
// in file order, with the collected lines' total bytes held to maxBytes.
// The scan walks backward from the end like readTailHead, so memory stays
// bounded by the caps however long the file is: a line over
// AUDIT_LINE_MAX_BYTES is dropped (never buffered) and the scan continues
// to older complete lines, so an over-bound newest line cannot wedge the
// window empty. Where a dropped line lies between collected newer and
// older lines, the returned window carries one zero-length gap marker
// between the segments (never first or last): the detector treats the
// marker as a break — seq/prev pairing resets there instead of stitching
// across the seam — and anchors at the first post-gap line. A dropped
// newest line needs no marker: the window simply starts at the older
// segment. The marker counts toward the maxLines cap (F-10: the returned
// array never exceeds maxLines entries) but charges zero bytes toward
// maxBytes; dropped lines charge neither. When the marker plus the next
// older line would exceed maxLines, the window keeps the newest suffix
// and omits both the marker and that older segment — a marker is never
// emitted without a following collected line on both sides. A collected
// line that would exceed maxBytes ends the window with the newest suffix
// kept. A torn last line (no trailing newline) is the newest line, as
// splitAuditLines reads it. Undefined when the file cannot be opened as a
// regular file or read. Never throws. The open is openRegularFile's
// O_NOFOLLOW|O_NONBLOCK plus regular-file check, the same fail-closed
// pattern the seams readers use.
export function readAuditTailLines(file: string, maxLines: number, maxBytes: number): Uint8Array[] | undefined {
  let fd: number;
  try {
    fd = openRegularFile(file);
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0 || maxLines <= 0 || maxBytes <= 0) {
      return [];
    }
    let end = readRangeAt(fd, size - 1, size)[0] === 0x0a ? size - 1 : size;
    const collected: Buffer[] = [];
    let total = 0;
    let pendingBreak = false;
    while (collected.length !== maxLines) {
      const start = lineStartBefore(fd, end);
      const length = end - start;
      if (length > AUDIT_LINE_MAX_BYTES) {
        if (start === 0) {
          break;
        }
        pendingBreak = true;
        end = start - 1;
        continue;
      }
      if (total + length > maxBytes) {
        break;
      }
      const needsMarker = pendingBreak && collected.length > 0;
      if (needsMarker && collected.length + 2 > maxLines) {
        // The marker counts toward maxLines (F-10): with no room for both
        // the marker and this older line, keep the newest suffix as-is —
        // a leading marker with no older segment behind it is never kept.
        break;
      }
      if (needsMarker) {
        collected.push(Buffer.alloc(0));
      }
      pendingBreak = false;
      collected.push(readRangeAt(fd, start, end));
      total += length;
      if (start === 0) {
        break;
      }
      end = start - 1;
    }
    return collected.reverse();
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function parseObject(line: Uint8Array): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(line).toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isChained(record: Record<string, unknown>): boolean {
  const seq = record["seq"];
  const prev = record["prev"];
  return (
    typeof seq === "number" &&
    Number.isInteger(seq) &&
    seq >= 1 &&
    seq <= Number.MAX_SAFE_INTEGER &&
    typeof prev === "string" &&
    HEX64.test(prev)
  );
}

// R3 (OBS-01): a broken link is reported at the SUCCESSOR line, the first line whose `prev`
// does not equal the sha256 of its predecessor. An edit to line N therefore surfaces as
// prev-mismatch on line N+1, not on N. A deletion surfaces as seq-gap on the line after the
// gap; a reorder as seq-gap or seq-regress on the line that arrives out of order. The
// successor rule is pinned by test/audit/chain.test.ts; do not move it to the edited line.
export function verifyAuditFile(file: string): VerifyAuditResult {
  return verifyWithPins(file, []);
}

// Verifies the chain and the optional head pin in one pass. A pinned seq whose line hash differs
// reports prefix-changed at that line (the chain check of its successor still runs first on any
// line that precedes it). A pin whose seq the log never reaches reports tail-loss at the last
// line present.
function verifyWithPins(file: string, pins: readonly AuditCheckpoint[]): VerifyAuditResult {
  const fd = openRegularFile(file);
  try {
    return verifyDescriptor(fd, pins);
  } finally {
    closeSync(fd);
  }
}

// The fields a head-pin mismatch reports: the state at the pinned line, which is where a verifier that stopped at the
// first break would have stopped.
interface PinBreak {
  readonly lines: number;
  readonly chainedLines: number;
  readonly legacyLines: number;
  readonly tornTail: boolean;
  readonly head: AuditHead | undefined;
  readonly broken: ChainBreak;
}

// One pass over the file. Chain and line-bound breaks end the pass. A head-pin mismatch does not: the pass goes on so
// unparsedLines covers the same lines as the plain verifier, and the reported counts, head and break stay at the
// pinned line. Chain links are checked after a pin mismatch only to decide where the plain pass stops.
function verifyDescriptor(fd: number, pins: readonly AuditCheckpoint[]): VerifyAuditResult {
  const unparsedLines: number[] = [];
  let lines = 0;
  let chainedLines = 0;
  let legacyLines = 0;
  let chainStarted = false;
  let lastSeq = 0;
  let prevRaw = AUDIT_GENESIS_PREV;
  let tornTail = false;
  let head: AuditHead | undefined;
  let chainBreak: ChainBreak | undefined;
  let pinBreak: PinBreak | undefined;
  let carry = Buffer.alloc(0);

  const pin = (seq: number, lineNo: number, line: Buffer): void => {
    if (pinBreak !== undefined) {
      return;
    }
    for (const expected of pins) {
      if (expected.seq === seq && expected.hash !== sha256Hex(line)) {
        pinBreak = {
          lines: lineNo,
          chainedLines,
          legacyLines,
          tornTail,
          head,
          broken: { line: lineNo, reason: "prefix-changed" },
        };
        return;
      }
    }
  };

  const accept = (seq: number, lineNo: number, line: Buffer): void => {
    lastSeq = seq;
    chainedLines += 1;
    head = { seq, line: lineNo, hash: sha256Hex(line) };
    pin(seq, lineNo, line);
  };

  const finish = (line: Buffer, atEof: boolean): void => {
    if (line.length === 0 && atEof && !tornTail) {
      return;
    }
    lines += 1;
    const lineNo = lines;
    if (line.length > AUDIT_LINE_MAX_BYTES) {
      chainBreak = { line: lineNo, reason: "line-too-long" };
      return;
    }
    const parsed = parseObject(line);
    const chained = parsed !== undefined && isChained(parsed);
    if (!chainStarted) {
      if (!chained) {
        if (parsed === undefined) {
          unparsedLines.push(lineNo);
        } else {
          legacyLines += 1;
        }
      } else if (!acceptChainStart(parsed, lineNo, prevRaw)) {
        chainBreak = { line: lineNo, reason: "bad-chain-start" };
      } else {
        chainStarted = true;
        accept(parsed["seq"] as number, lineNo, line);
      }
    } else if (parsed === undefined) {
      unparsedLines.push(lineNo);
    } else if (!chained) {
      chainBreak = { line: lineNo, reason: "unchained-line" };
    } else {
      const seq = parsed["seq"] as number;
      const prev = parsed["prev"] as string;
      if (seq !== lastSeq + 1) {
        chainBreak = { line: lineNo, reason: seq > lastSeq ? "seq-gap" : "seq-regress" };
      } else if (prev !== prevRaw) {
        chainBreak = { line: lineNo, reason: "prev-mismatch" };
      } else {
        accept(seq, lineNo, line);
      }
    }
    prevRaw = sha256Hex(line);
  };

  const done = (): VerifyAuditResult => {
    if (pinBreak !== undefined) {
      const pinned = pinBreak;
      return resultOf(
        pinned.lines,
        pinned.chainedLines,
        pinned.legacyLines,
        unparsedLines,
        pinned.tornTail,
        pinned.broken,
        pinned.head,
      );
    }
    let broken = chainBreak;
    if (broken === undefined) {
      for (const expected of pins) {
        if (expected.seq > lastSeq) {
          broken = { line: lines, reason: "tail-loss" };
          break;
        }
      }
    }
    return resultOf(lines, chainedLines, legacyLines, unparsedLines, tornTail, broken, head);
  };

  // An over-bound line is never buffered whole (bounded memory): once the held pieces pass the
  // bound the line is hashed as its pieces arrive and discarded. It cannot be a line the writer
  // produced (the writer refuses over-bound lines), so it is salvaged debris in the same class as
  // a garbage line: counted unparsed, with prevRaw advanced to its hash so the next chained line
  // still commits to it (SPE-47106). A parseable over-bound line is demoted the same way; a head
  // pin on its claimed seq then reports tail-loss, and a tampered successor reports prev-mismatch.
  let overflowHash: Hash | undefined;
  const finishOversized = (hashHex: string): void => {
    lines += 1;
    unparsedLines.push(lines);
    prevRaw = hashHex;
  };
  const appendPiece = (piece: Buffer): void => {
    if (overflowHash !== undefined) {
      overflowHash.update(piece);
      return;
    }
    if (carry.length + piece.length > AUDIT_LINE_MAX_BYTES) {
      overflowHash = createHash("sha256");
      overflowHash.update(carry);
      overflowHash.update(piece);
      carry = Buffer.alloc(0);
      return;
    }
    carry = carry.length === 0 ? Buffer.from(piece) : Buffer.concat([carry, piece]);
  };

  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  for (;;) {
    const read = readSync(fd, chunk, 0, READ_CHUNK_BYTES, null);
    if (read === 0) {
      break;
    }
    let offset = 0;
    while (offset < read) {
      const newlineAt = chunk.indexOf(0x0a, offset);
      const newline = newlineAt >= read ? -1 : newlineAt;
      if (newline < 0) {
        appendPiece(chunk.subarray(offset, read));
        break;
      }
      const piece = chunk.subarray(offset, newline);
      if (overflowHash !== undefined) {
        overflowHash.update(piece);
        finishOversized(overflowHash.digest("hex"));
        overflowHash = undefined;
      } else if (carry.length + piece.length > AUDIT_LINE_MAX_BYTES) {
        const hash = createHash("sha256");
        hash.update(carry);
        hash.update(piece);
        finishOversized(hash.digest("hex"));
        carry = Buffer.alloc(0);
      } else {
        const line = carry.length === 0 ? Buffer.from(piece) : Buffer.concat([carry, piece]);
        carry = Buffer.alloc(0);
        finish(line, false);
        if (chainBreak !== undefined) {
          return done();
        }
      }
      offset = newline + 1;
    }
  }
  if (overflowHash !== undefined) {
    tornTail = true;
    finishOversized(overflowHash.digest("hex"));
  } else if (carry.length > 0) {
    tornTail = true;
    finish(carry, true);
  }
  return done();
}

function acceptChainStart(record: Record<string, unknown>, lineNo: number, prevRaw: string): boolean {
  const expected = lineNo === 1 ? AUDIT_GENESIS_PREV : prevRaw;
  return record["seq"] === 1 && record["prev"] === expected;
}

function resultOf(
  lines: number,
  chainedLines: number,
  legacyLines: number,
  unparsedLines: readonly number[],
  tornTail: boolean,
  broken: ChainBreak | undefined,
  head: AuditHead | undefined,
): VerifyAuditResult {
  return {
    ok: broken === undefined,
    lines,
    chainedLines,
    legacyLines,
    unparsedLines,
    tornTail,
    ...(head === undefined ? {} : { head }),
    ...(broken === undefined ? {} : { broken }),
  };
}

// Renders the head as the checkpoint text a caller stores: "<seq>:<sha256>".
export function formatAuditCheckpoint(head: AuditHead): string {
  return `${String(head.seq)}:${head.hash}`;
}

// Parses "<seq>:<sha256>". Undefined for any other shape or a seq beyond the safe integer range.
export function parseAuditCheckpoint(text: string): AuditCheckpoint | undefined {
  const match = CHECKPOINT.exec(text);
  if (match === null) {
    return undefined;
  }
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq)) {
    return undefined;
  }
  return { seq, hash: match[2] ?? "" };
}

// Checks the chain, then the optional head pin, then the optional anchor record, and returns a typed outcome.
// The anchor is checked only once the chain verifies, so a broken chain names its own line. Malformed checkpoint
// text and an unreadable file are exit 2, never a verification verdict.
export function checkAuditFile(file: string, options: AuditCheckOptions = {}): AuditCheck {
  const pins: AuditCheckpoint[] = [];
  if (options.head !== undefined) {
    const parsed = parseAuditCheckpoint(options.head);
    if (parsed === undefined) {
      return checkError({ reason: "bad-checkpoint" });
    }
    pins.push(parsed);
  }
  let result: VerifyAuditResult;
  try {
    result = verifyWithPins(file, pins);
  } catch {
    return checkError({ reason: "unreadable" });
  }
  let anchor: AnchorCheck | undefined;
  if (result.broken === undefined && options.anchor !== undefined) {
    try {
      anchor = checkAnchor(file, options.anchor, result.lines);
    } catch (error: unknown) {
      // A typed error keeps its own code. Any other failure while reading the file is an unreadable file.
      if (error instanceof AnchorError) {
        return checkError({ code: error.code });
      }
      return checkError({ reason: "unreadable" });
    }
  }
  const broken = result.broken;
  const ok = broken === undefined && (anchor === undefined || anchor.ok);
  return {
    ok,
    exitCode: ok ? 0 : 1,
    ...(broken === undefined ? {} : { line: broken.line, reason: broken.reason }),
    lines: result.lines,
    chainedLines: result.chainedLines,
    unprotected: result.legacyLines,
    unparsedLines: result.unparsedLines,
    tornTail: result.tornTail,
    ...(result.head === undefined ? {} : { head: result.head }),
    ...(anchor === undefined ? {} : { anchor }),
  };
}

type AnchoredPrefix =
  | { readonly complete: true; readonly root: string }
  | { readonly complete: false; readonly lines: number };

// Checks the record against the first lineCount lines. fileLines is the whole file's line count from the chain pass,
// which already read every line in bounded memory; the prefix scan stops at the anchored line, so only a file that
// ends first is read to its end.
function checkAnchor(file: string, record: AnchorRecord, fileLines: number): AnchorCheck {
  const fd = openRegularFile(file);
  try {
    const prefix = scanAnchoredPrefix(fd, record.lineCount);
    if (!prefix.complete) {
      return { ok: false, lines: prefix.lines, lineCount: record.lineCount, reason: "shorter-log" };
    }
    if (prefix.root !== record.rootSha256) {
      return { ok: false, lines: fileLines, lineCount: record.lineCount, reason: "prefix-changed" };
    }
    return { ok: true, lines: fileLines, lineCount: record.lineCount };
  } finally {
    closeSync(fd);
  }
}

// Streams the first lineCount lines into the anchor Merkle root, the same root anchor.ts merkleRoot gives for those
// lines. Fixed-size reads and a line hashed as its bytes arrive keep memory independent of file and line length; the
// scan returns at the anchored line.
function scanAnchoredPrefix(fd: number, lineCount: number): AnchoredPrefix {
  if (lineCount < 1) {
    throw new AnchorError("cannot anchor an empty audit log", "SCHEMA_INVALID");
  }
  const merkle = new StreamingMerkleRoot();
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  let open: Hash | undefined;
  let lines = 0;
  for (;;) {
    const read = readSync(fd, chunk, 0, READ_CHUNK_BYTES, null);
    if (read === 0) {
      break;
    }
    let offset = 0;
    for (;;) {
      const newline = chunk.subarray(offset, read).indexOf(0x0a);
      const end = newline < 0 ? read : offset + newline;
      if (end > offset) {
        if (open === undefined) {
          open = newLeafHash();
        }
        open.update(chunk.subarray(offset, end));
      }
      if (newline < 0) {
        break;
      }
      merkle.add((open ?? newLeafHash()).digest());
      open = undefined;
      lines += 1;
      if (lines === lineCount) {
        return { complete: true, root: merkle.rootHex() };
      }
      offset = end + 1;
    }
  }
  if (open !== undefined) {
    merkle.add(open.digest());
    lines += 1;
  }
  return lines < lineCount ? { complete: false, lines } : { complete: true, root: merkle.rootHex() };
}

// Opens an audit file read-only through a no-follow, non-blocking open. Throws unless the target is a regular file.
function openRegularFile(file: string): number {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("audit file is not a regular file");
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

// Incremental form of anchor.ts merkleRoot: the same leaf and node hashes, folded as leaves arrive. pending[level]
// holds a completed subtree of 2^level leaves that still waits for its right neighbour, so memory is one digest per
// tree level, not one per line.
class StreamingMerkleRoot {
  private readonly pending: (Buffer | undefined)[] = [];

  add(leaf: Buffer): void {
    let node = leaf;
    let level = 0;
    let left = this.pending[level];
    while (left !== undefined) {
      this.pending[level] = undefined;
      node = nodeHash(left, node);
      level += 1;
      left = this.pending[level];
    }
    this.pending[level] = node;
  }

  // Folds the pending subtrees from the lowest level up. A higher level holds earlier leaves, so it is the left
  // operand; an empty level contributes nothing, which is the promote-unpaired rule of merkleRoot.
  rootHex(): string {
    let root: Buffer | undefined;
    for (const node of this.pending) {
      if (node !== undefined) {
        root = root === undefined ? node : nodeHash(node, root);
      }
    }
    if (root === undefined) {
      throw new AnchorError("cannot anchor an empty audit log", "SCHEMA_INVALID");
    }
    return root.toString("hex");
  }
}

// A check that could not run, exit 2. It names a reason (a file or checkpoint failure) or the code of a typed error.
function checkError(failure: { readonly reason: AuditCheckReason } | { readonly code: ErrorCode }): AuditCheck {
  return {
    ok: false,
    exitCode: 2,
    ...failure,
    lines: 0,
    chainedLines: 0,
    unprotected: 0,
    tornTail: false,
    unparsedLines: [],
  };
}
