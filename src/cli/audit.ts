// realm audit verify (OBS-01, D-1702; P17 checkpoints). Checks the hash chain of one audit file (--file), of one
// session's file (--session), or of every <stateDir>/audit/*.jsonl (no selector), with optional pins held outside
// the log:
//
//   realm audit verify [--file <path> | --session <id>] [--head <seq>:<sha256>] [--anchor <record.json>]
//   realm audit proof --session <id> --seq <n> [--anchor <record.json>]
//
// --head names a line that must still exist, so a truncated tail is caught. --anchor reads a realm anchor record
// (the record itself, or a realm anchor output whose `record` field holds it) and checks that the log's first
// lineCount lines still hash to its root; lines appended after them are allowed. The pins apply to one file, so
// they need --file or --session. Exit 0: every file verified. 1: a chain, head or anchor check failed, a file is
// missing, a symbolic link, not a regular file or unreadable, or there is no file to verify. 2: usage (a
// conflicting or malformed selector or pin, including a record that is not an anchor record). Paths are never
// printed; each failure names the session and the line, or the anchor's line count.
//
// proof (Phase 92) emits a Merkle inclusion proof for one audit seq against an anchored root:
// the --anchor record when given, else the session's newest anchored queue record covering the
// seq (then its newest pending record). Output is one JSON line
// {sessionId, seq, record:{version,lineCount,rootSha256}, proof}; the proof is self-verified
// against the line before printing. Exit 1 when no record covers the seq or the line is absent.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  checkAuditFile,
  parseAuditCheckpoint,
  type AnchorCheck,
  type AuditCheckOptions,
  type AuditCheckReason,
  type ChainBreakReason,
  sha256Hex,
} from "../audit/chain.js";
import {
  buildMerkleInclusionProof,
  parseAnchorRecord,
  splitAuditLines,
  verifyMerkleInclusionProof,
  type AnchorMismatch,
  type AnchorRecord,
} from "../audit/anchor.js";
import { anchorJobsOf, type AnchorJob } from "../audit/checkpoint-chain.js";
import {
  buildEquivocationEvidence,
  equivocationDigest,
  type EquivocationEvidence,
  type EquivocationSide,
} from "../audit/anchor-digests.js";
import { ERROR_CATALOGUE, type ErrorCode } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import { isSessionId } from "../session/paths.js";

const USAGE =
  "realm audit verify: usage: realm audit verify [--file <path> | --session <id>] [--head <seq>:<sha256>] [--anchor <record.json>]";
const PROOF_USAGE =
  "realm audit proof: usage: realm audit proof --session <id> --seq <n> [--anchor <record.json>]";
const ANCHOR_USAGE =
  "realm audit verify: bad-anchor: --anchor expects a realm anchor record {version, sessionId|pseudonym, lineCount, rootSha256, createdAt}, or a realm anchor output whose record field is one";
const NO_STATE_DIR =
  "realm audit verify: cannot resolve a state directory (the realm config file under an absolute XDG_CONFIG_HOME or HOME must be present and valid)";
const NO_FILE = "realm audit verify: no audit file to verify";
const UNREADABLE_DIR = "realm audit verify: the audit directory cannot be read";
const AUDIT_SUFFIX = ".jsonl";

export interface AuditCommandResult {
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

type Selector =
  | { readonly kind: "file"; readonly file: string }
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "all" };

interface AuditVerifyArgs {
  readonly selector: Selector;
  // "<seq>:<sha256>", already validated.
  readonly head: string | undefined;
  readonly anchorFile: string | undefined;
}

interface Target {
  readonly sessionId: string;
  readonly file: string;
}

type FileFailure = "missing" | "symlink" | "nonregular" | "unreadable";

const FAILURE_TEXT: Record<FileFailure, string> = {
  missing: "audit file is missing",
  symlink: "audit file is a symbolic link; refusing to follow it",
  nonregular: "audit file is not a regular file",
  unreadable: "audit file cannot be read",
};

const linkBreak =
  (reason: ChainBreakReason) =>
  (line: number): string =>
    line === 1
      ? `line 1 does not chain (${reason})`
      : `line ${String(line)} does not chain to line ${String(line - 1)} (${reason})`;

const BREAK_TEXT: Record<ChainBreakReason, (line: number) => string> = {
  "prev-mismatch": linkBreak("prev-mismatch"),
  "seq-gap": linkBreak("seq-gap"),
  "seq-regress": linkBreak("seq-regress"),
  "bad-chain-start": (line) => `line ${String(line)} does not start the chain (bad-chain-start)`,
  "unchained-line": (line) => `line ${String(line)} is not a chained line (unchained-line)`,
  "line-too-long": (line) => `line ${String(line)} exceeds the line bound (line-too-long)`,
  "prefix-changed": (line) => `line ${String(line)} changed after the head checkpoint (prefix-changed)`,
  "tail-loss": (line) => `log ends at line ${String(line)}, before the head checkpoint (tail-loss)`,
};

type AnchorFailure = Pick<AnchorCheck, "lines" | "lineCount">;

const ANCHOR_TEXT: Record<AnchorMismatch, (anchor: AnchorFailure) => string> = {
  "shorter-log": ({ lines, lineCount }) =>
    `log has ${String(lines)} line(s), fewer than the ${String(lineCount)} the anchor covers (shorter-log)`,
  "prefix-changed": ({ lineCount }) =>
    `the anchored prefix of ${String(lineCount)} line(s) changed (prefix-changed)`,
};

interface FileReport {
  readonly sessionId: string;
  readonly ok: boolean;
  readonly failure?: FileFailure;
  // The catalogue code of a typed error that stopped the check, when there is one.
  readonly code?: ErrorCode;
  readonly lines?: number;
  readonly chainedLines?: number;
  readonly unprotected?: number;
  readonly unparsedLines?: readonly number[];
  readonly tornTail?: boolean;
  readonly head?: { readonly seq: number; readonly lineSha256: string };
  readonly broken?: { readonly line: number; readonly reason: ChainBreakReason };
  readonly anchor?: AnchorCheck;
  // Phase 93: present when the broken line has a competing successor at the same seq.
  readonly equivocation?: { readonly evidence: EquivocationEvidence; readonly digest: string };
}

interface FileOutcome {
  readonly report: FileReport;
  readonly stderr: string;
}

type Loaded<T> = { readonly value: T } | { readonly refusal: AuditCommandResult };

// The entry point. resolveStateDir runs only for --session and the selector-less form, so --file never reads the
// realm config. It returns the loader's catalogue code when the config is absent or invalid.
export function runAuditCommand(
  words: readonly string[],
  resolveStateDir: () => { readonly stateDir: string } | { readonly code: ErrorCode },
): AuditCommandResult {
  if (words[0] === "proof") {
    return runAuditProof(words, resolveStateDir);
  }
  const args = parseAuditVerifyArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${USAGE}\n` };
  }
  let targets: readonly Target[];
  if (args.selector.kind === "file") {
    const stem = basename(args.selector.file, AUDIT_SUFFIX);
    targets = [{ sessionId: isSessionId(stem) ? stem : "file", file: args.selector.file }];
  } else {
    const resolved = resolveStateDir();
    if (!("stateDir" in resolved)) {
      return { exitCode: 2, stdout: "", stderr: `${NO_STATE_DIR} (${resolved.code})\n` };
    }
    const auditDir = join(resolved.stateDir, "audit");
    if (args.selector.kind === "session") {
      targets = [{ sessionId: args.selector.sessionId, file: join(auditDir, `${args.selector.sessionId}${AUDIT_SUFFIX}`) }];
    } else {
      const listed = auditFilesIn(auditDir);
      if (listed === "unreadable") {
        return { exitCode: 1, stdout: `${JSON.stringify({ ok: false, files: [] })}\n`, stderr: `${UNREADABLE_DIR}\n` };
      }
      targets = listed;
    }
  }
  let anchor: AnchorRecord | undefined;
  if (args.anchorFile !== undefined) {
    const loaded = loadAnchor(args.anchorFile);
    if ("refusal" in loaded) {
      return loaded.refusal;
    }
    anchor = loaded.value;
  }
  const pins: AuditCheckOptions = {
    ...(args.head === undefined ? {} : { head: args.head }),
    ...(anchor === undefined ? {} : { anchor }),
  };
  if (targets.length === 0) {
    return { exitCode: 1, stdout: `${JSON.stringify({ ok: false, files: [] })}\n`, stderr: `${NO_FILE}\n` };
  }
  const outcomes = targets.map((target) => verifyOne(target, pins));
  const ok = outcomes.every((outcome) => outcome.report.ok);
  return {
    exitCode: ok ? 0 : 1,
    stdout: `${JSON.stringify({ ok, files: outcomes.map((outcome) => outcome.report) })}\n`,
    stderr: outcomes.map((outcome) => outcome.stderr).join(""),
  };
}

// Accepts --file or --session (not both), each at most once, plus --head and --anchor (each at most once), and
// nothing else. The pins need one named file, so the selector-less form refuses them. Undefined for any other shape.
function parseAuditVerifyArgs(words: readonly string[]): AuditVerifyArgs | undefined {
  if (words[0] !== "verify") {
    return undefined;
  }
  let file: string | undefined;
  let sessionId: string | undefined;
  let head: string | undefined;
  let anchorFile: string | undefined;
  for (let index = 1; index < words.length; index += 2) {
    const flag = words[index];
    const value = words[index + 1];
    if (value === undefined || value.length === 0) {
      return undefined;
    }
    if (flag === "--file" && file === undefined) {
      file = value;
    } else if (flag === "--session" && sessionId === undefined) {
      sessionId = value;
    } else if (flag === "--head" && head === undefined) {
      head = value;
    } else if (flag === "--anchor" && anchorFile === undefined) {
      anchorFile = value;
    } else {
      return undefined;
    }
  }
  if (file !== undefined && sessionId !== undefined) {
    return undefined;
  }
  if (sessionId !== undefined && !isSessionId(sessionId)) {
    return undefined;
  }
  const selector: Selector =
    file !== undefined ? { kind: "file", file } : sessionId !== undefined ? { kind: "session", sessionId } : { kind: "all" };
  if (selector.kind === "all" && (head !== undefined || anchorFile !== undefined)) {
    return undefined;
  }
  if (head !== undefined && parseAuditCheckpoint(head) === undefined) {
    return undefined;
  }
  return { selector, head, anchorFile };
}

// Every <stateDir>/audit/*.jsonl in name order. An absent audit directory has no files to verify. Any other failure to
// list it is unreadable: an I/O failure, never an empty log.
function auditFilesIn(auditDir: string): Target[] | "unreadable" {
  let names: string[];
  try {
    names = readdirSync(auditDir);
  } catch (error) {
    return errnoOf(error) === "ENOENT" ? [] : "unreadable";
  }
  return names
    .filter((name) => name.endsWith(AUDIT_SUFFIX))
    .sort()
    .map((name) => ({ sessionId: name.slice(0, -AUDIT_SUFFIX.length), file: join(auditDir, name) }));
}

// Reads the anchor record. Unreadable is an I/O failure (exit 1); content that is not an anchor record, bare or as the
// `record` field of a realm anchor output, is usage (exit 2, reason bad-anchor).
function loadAnchor(file: string): Loaded<AnchorRecord> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { refusal: { exitCode: 1, stdout: "", stderr: "realm audit verify: the anchor record cannot be read\n" } };
  }
  const refusal = { exitCode: 2 as const, stdout: "", stderr: `${ANCHOR_USAGE}\n` };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { refusal };
  }
  const record = parseAnchorRecord(value);
  return record === undefined ? { refusal } : { value: record };
}

// Verifies one file. A missing, symbolic-link, non-regular or unreadable file is an I/O failure, never a pass. The
// symbolic-link check uses lstat, so the file is refused before the checker's O_NOFOLLOW open.
function verifyOne(target: Target, pins: AuditCheckOptions): FileOutcome {
  const label = `realm audit verify: session ${target.sessionId}: `;
  const failure = pathFailure(target.file);
  if (failure !== undefined) {
    return { report: { sessionId: target.sessionId, ok: false, failure }, stderr: `${label}${FAILURE_TEXT[failure]}\n` };
  }
  const check = checkAuditFile(target.file, pins);
  if (check.exitCode === 2) {
    const code = check.code;
    if (code !== undefined) {
      return {
        report: { sessionId: target.sessionId, ok: false, code },
        stderr: `${label}${ERROR_CATALOGUE[code].reason}\n`,
      };
    }
    return {
      report: { sessionId: target.sessionId, ok: false, failure: "unreadable" },
      stderr: `${label}${FAILURE_TEXT.unreadable}\n`,
    };
  }
  const broken =
    check.line !== undefined && check.reason !== undefined && isChainBreak(check.reason)
      ? { line: check.line, reason: check.reason }
      : undefined;
  const report: FileReport = {
    sessionId: target.sessionId,
    ok: check.ok,
    lines: check.lines,
    chainedLines: check.chainedLines,
    unprotected: check.unprotected,
    unparsedLines: check.unparsedLines,
    tornTail: check.tornTail,
    ...(check.head === undefined ? {} : { head: { seq: check.head.seq, lineSha256: check.head.hash } }),
    ...(broken === undefined ? {} : { broken }),
    ...(check.anchor === undefined ? {} : { anchor: check.anchor }),
  };
  if (broken !== undefined) {
    const equivocation = broken.reason === "prev-mismatch" || broken.reason === "seq-regress" ? equivocationOf(target.file, broken.line) : undefined;
    return {
      report: equivocation === undefined ? report : { ...report, equivocation },
      stderr: `${label}${BREAK_TEXT[broken.reason](broken.line)}${equivocation === undefined ? "" : "; possible equivocation (competing successors at one seq in report)"}\n`,
    };
  }
  if (check.anchor !== undefined && !check.anchor.ok) {
    return { report, stderr: `${label}${ANCHOR_TEXT[check.anchor.reason](check.anchor)}\n` };
  }
  if (check.unprotected > 0) {
    return { report, stderr: `${label}${String(check.unprotected)} legacy line(s) are unprotected\n` };
  }
  return { report, stderr: "" };
}

// Phase 93 equivocation evidence at the broken `line` (1-based): two competing
// successors at one seq. The builder's definition (anchor-digests.ts
// EquivocationSide/buildEquivocationEvidence) is seq + distinct line hash:
// each side carries its OWN prev and the sides are ordered by lineSha256, so
// grouping is by seq alone, never by prev — forked successors that diverge
// earlier (different prevs) are still competing successors at that seq. The
// broken line anchors the seq; the first two distinct line hashes at that seq
// are the sides. Undefined when the broken line is not a parsed successor, or
// no second distinct successor shares its seq — a plain tampered predecessor
// is a chain break, not an equivocation.
function equivocationOf(file: string, line: number): { readonly evidence: EquivocationEvidence; readonly digest: string } | undefined {
  try {
    const lines = splitAuditLines(readFileSync(file)).map((bytes) => Buffer.from(bytes));
    const successorOf = (bytes: Buffer): { readonly seq: number; readonly prev: string } | undefined => {
      try {
        const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
        const seq = parsed["seq"];
        const prev = parsed["prev"];
        return typeof seq === "number" && typeof prev === "string" ? { seq, prev } : undefined;
      } catch {
        return undefined;
      }
    };
    const anchorBytes = lines[line - 1];
    const anchor = anchorBytes === undefined ? undefined : successorOf(anchorBytes);
    if (anchor === undefined) {
      return undefined;
    }
    // Single pass (F-2): parse first and hash only seq-matching lines, skip
    // byte-identical repeats of a found side without rehashing, and stop as
    // soon as both sides are found.
    let first: EquivocationSide | undefined;
    let second: EquivocationSide | undefined;
    const sideBytes: Buffer[] = [];
    for (const bytes of lines) {
      const parsed = successorOf(bytes);
      if (parsed === undefined || parsed.seq !== anchor.seq) {
        continue;
      }
      if (sideBytes.some((seen) => seen.equals(bytes))) {
        continue;
      }
      const lineSha256 = sha256Hex(bytes);
      if (lineSha256 === first?.lineSha256 || lineSha256 === second?.lineSha256) {
        continue;
      }
      sideBytes.push(bytes);
      const side: EquivocationSide = { prev: parsed.prev, lineSha256 };
      if (first === undefined) {
        first = side;
      } else {
        second = side;
      }
      if (second !== undefined) {
        break;
      }
    }
    if (first === undefined || second === undefined) {
      return undefined;
    }
    const evidence = buildEquivocationEvidence({ seq: anchor.seq, a: first, b: second });
    return { evidence, digest: equivocationDigest(evidence) };
  } catch {
    return undefined;
  }
}

// Classifies the path without following a symbolic link. A missing file is a failure, not an empty log.
function pathFailure(file: string): FileFailure | undefined {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      return "symlink";
    }
    return stat.isFile() ? undefined : "nonregular";
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

function isChainBreak(reason: AuditCheckReason): reason is ChainBreakReason {
  return reason !== "bad-checkpoint" && reason !== "unreadable";
}

interface AuditProofArgs {
  readonly sessionId: string;
  readonly seq: number;
  readonly anchorFile: string | undefined;
}

// Accepts --session and --seq (both required, each at most once) plus --anchor, nothing else.
// Undefined for any other shape.
function parseAuditProofArgs(words: readonly string[]): AuditProofArgs | undefined {
  let sessionId: string | undefined;
  let seq: number | undefined;
  let anchorFile: string | undefined;
  for (let index = 1; index < words.length; index += 2) {
    const flag = words[index];
    const value = words[index + 1];
    if (value === undefined || value.length === 0) {
      return undefined;
    }
    if (flag === "--session" && sessionId === undefined) {
      sessionId = value;
    } else if (flag === "--seq" && seq === undefined) {
      if (!/^[1-9][0-9]*$/.test(value)) {
        return undefined;
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        return undefined;
      }
      seq = parsed;
    } else if (flag === "--anchor" && anchorFile === undefined) {
      anchorFile = value;
    } else {
      return undefined;
    }
  }
  if (sessionId === undefined || seq === undefined || !isSessionId(sessionId)) {
    return undefined;
  }
  return { sessionId, seq, anchorFile };
}

// The record a proof is built against: the --anchor record when given, else the session's
// queue records — the covering anchored job with the largest lineCount, then the covering
// pending one. Undefined when nothing covers the seq's physical position.
function proofRecordOf(stateDir: string, sessionId: string, position: number, anchorFile: string | undefined): AnchorRecord | { readonly refusal: AuditCommandResult } | undefined {
  if (anchorFile !== undefined) {
    const loaded = loadAnchor(anchorFile);
    return "refusal" in loaded ? loaded : loaded.value;
  }
  let jobs: AnchorJob[];
  try {
    jobs = anchorJobsOf(stateDir, sessionId);
  } catch {
    return undefined;
  }
  const covering = jobs
    .filter((job) => job.record.lineCount >= position)
    .sort((a, b) => b.record.lineCount - a.record.lineCount);
  return covering.find((job) => job.state === "anchored")?.record ?? covering[0]?.record;
}

// realm audit proof (Phase 92): emit the inclusion proof for one seq against its anchored root.
function runAuditProof(
  words: readonly string[],
  resolveStateDir: () => { readonly stateDir: string } | { readonly code: ErrorCode },
): AuditCommandResult {
  const args = parseAuditProofArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${PROOF_USAGE}\n` };
  }
  const resolved = resolveStateDir();
  if (!("stateDir" in resolved)) {
    return { exitCode: 2, stdout: "", stderr: `realm audit proof: cannot resolve a state directory (the realm config file under an absolute XDG_CONFIG_HOME or HOME must be present and valid) (${resolved.code})\n` };
  }
  const label = `realm audit proof: session ${args.sessionId}: `;
  const file = join(resolved.stateDir, "audit", `${args.sessionId}${AUDIT_SUFFIX}`);
  const failure = pathFailure(file);
  if (failure !== undefined) {
    return { exitCode: 1, stdout: "", stderr: `${label}${FAILURE_TEXT[failure]}\n` };
  }
  let content: Buffer;
  try {
    content = readFileSync(file);
  } catch {
    return { exitCode: 1, stdout: "", stderr: `${label}${FAILURE_TEXT.unreadable}\n` };
  }
  const lines = splitAuditLines(content);
  // The audit seq is stamped per appended line from 1, so position usually equals seq; map by
  // the stamped seq when lines carry one, and fall back to the physical position otherwise.
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(lines[i] as Uint8Array).toString("utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && (parsed as Record<string, unknown>)["seq"] === args.seq) {
        index = i;
        break;
      }
    } catch {
      // An unparsed line carries no seq; the physical fallback below covers seq-less logs.
    }
  }
  if (index < 0 && args.seq <= lines.length) {
    index = args.seq - 1;
  }
  if (index < 0) {
    return { exitCode: 1, stdout: "", stderr: `${label}no line with seq ${String(args.seq)}\n` };
  }
  const recordOrRefusal = proofRecordOf(resolved.stateDir, args.sessionId, index + 1, args.anchorFile);
  if (recordOrRefusal === undefined) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${label}no anchor record covers seq ${String(args.seq)}; run realm anchor key --pubkey, airdrop devnet SOL, then realm anchor --publish (or pass --anchor <record.json>)\n`,
    };
  }
  if ("refusal" in recordOrRefusal) {
    return recordOrRefusal.refusal;
  }
  const record = recordOrRefusal;
  if (record.lineCount < index + 1 || record.lineCount > lines.length) {
    return { exitCode: 1, stdout: "", stderr: `${label}the anchor covers ${String(record.lineCount)} line(s) but the log has ${String(lines.length)} (proof prefix unavailable)\n` };
  }
  const proof = buildMerkleInclusionProof(lines.slice(0, record.lineCount), index + 1);
  if (proof.rootSha256 !== record.rootSha256 || !verifyMerkleInclusionProof(proof, lines[index] as Uint8Array)) {
    return { exitCode: 1, stdout: "", stderr: `${label}the anchored prefix of ${String(record.lineCount)} line(s) changed (prefix-changed)\n` };
  }
  const out = {
    sessionId: args.sessionId,
    seq: args.seq,
    record: { version: record.version, lineCount: record.lineCount, rootSha256: record.rootSha256 },
    proof,
  };
  return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: "" };
}
