// Live-evidence gate (SPE-47109). It fails the gates chain while live proof
// is still carried debt, so a milestone cannot look green on hermetic
// evidence alone. Read-only: it edits no planning record.
//
// Failing conditions (exit 1 if any unwaived finding remains):
//   (a) live-debt   — the live-debt register (live-debt.mjs, the Phase 78
//                     generator) has an entry whose status is not
//                     "closed-by-receipt". The generator owns register scope
//                     (SCOPED_PHASES 71/72/73 from the v11.0 audit); those
//                     entries are carried into the current milestone per the
//                     current audit's Accepted limitations and STATE.md, so
//                     the gate fails on every open entry the register emits.
//   (b) audit-status — the current milestone audit frontmatter `status:`
//                     (the current milestone audit file, milestone
//                     from release/milestone.json) contains
//                     "accepted_limitations" or "incomplete".
//                     Missing audit: while .planning/STATE.md frontmatter
//                     status is not "completed" (e.g. in_progress), the
//                     audit is skipped with an INFO line naming the
//                     milestone and STATE status. When STATE status is
//                     "completed", or STATE.md is missing, unreadable or
//                     unparseable, a missing audit fails closed as
//                     LIVE_EVIDENCE_AUDIT_MISSING (exit 2) as before.
//                     While skipped, waivers with condition
//                     "audit-status" count as matched for that run and
//                     are never stale; the stale rule for every other
//                     condition, and for audit-status once a current
//                     audit exists, is unchanged.
//   (c) verification-status — a *-VERIFICATION.md under .planning/phases/ or
//                     .planning/milestones/ (the in-scope trees) has a
//                     frontmatter `status:` of gaps_found or human_needed.
//                     On the current tree that is exactly the STATE.md
//                     verification-gap list (57, 58, archived 03-07).
//   (d) scheduled-receipt — the latest scheduled-lane receipt records
//                     window_open=false or a skipped drill outcome. The only
//                     concrete receipt shape in this repo is the
//                     recovery-drill v1 writer in
//                     .github/workflows/recovery-drill.yml:93-104
//                     ({version:1, workflow:"recovery-drill", window_open,
//                     drill_outcome, ...}, artifact recovery-drill-receipt.json).
//                     No receipt is committed, so (d) is evaluated only when
//                     --receipt <path> is given or recovery-drill-receipt.json
//                     exists at the repo root; otherwise the summary says so.
//
// Waivers: the only escape is a dated, owner-named, expiring entry in
// scripts/check/live-evidence-waivers.json ({"waivers":[...]}; absence means
// no waivers). Each entry needs id, owner, reason, granted and expires
// (YYYY-MM-DD, expires >= granted), a condition, and at least one selector
// (phase, file, or status). An expired waiver fails the gate; a malformed,
// duplicate-id, unknown-field, or stale (matching nothing) waiver also
// fails. There is no boolean flip: no --report-only-style flag exists
// (unknown flags exit 2) and a waiver carrying extra fields such as
// reportOnly is malformed and waives nothing.
//
// Usage: live-evidence-gate.mjs [--now YYYY-MM-DD] [--milestone v12.0]
//          [--waivers <path>] [--receipt <path>]
// Exit 0 no unwaived findings and no waiver failures, 1 otherwise,
// 2 usage or unreadable/unparseable input (named LIVE_EVIDENCE_* code).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDebtError, runGenerator, utcToday } from "./live-debt.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const WAIVERS_FILE = "scripts/check/live-evidence-waivers.json";
export const RECEIPT_FILENAME = "recovery-drill-receipt.json";
export const CONDITIONS = Object.freeze([
  "live-debt",
  "audit-status",
  "verification-status",
  "scheduled-receipt",
]);
export const BAD_AUDIT_SUBSTRINGS = Object.freeze(["accepted_limitations", "incomplete"]);
export const BAD_VERIFICATION_STATUSES = Object.freeze(["gaps_found", "human_needed"]);
const VERIFICATION_TREES = Object.freeze([".planning/phases", ".planning/milestones"]);
const WAIVER_KEYS = new Set([
  "id",
  "owner",
  "reason",
  "granted",
  "expires",
  "condition",
  "phase",
  "file",
  "status",
  "line",
]);

export class LiveEvidenceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "LiveEvidenceError";
  }
}

function parseDay(value, what) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (match === null) {
    throw new LiveEvidenceError("LIVE_EVIDENCE_BAD_DATE", `${what} is not YYYY-MM-DD: ${value}`);
  }
  const epochDays = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000;
  if (new Date(epochDays * 86400000).toISOString().slice(0, 10) !== value) {
    throw new LiveEvidenceError("LIVE_EVIDENCE_BAD_DATE", `${what} is not a real calendar day: ${value}`);
  }
  return value;
}

// First top-level frontmatter `status:` ("status:" at column 0 inside the
// leading --- block), as {status, line} with a 1-based line, or null. Nested
// indented status lines (e.g. under audit_acknowledged:) never match.
export function parseFrontmatterStatus(text) {
  const lines = String(text).split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return null;
  }
  let found = null;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      return found;
    }
    if (found === null) {
      const match = /^status:\s*(.*?)\s*$/.exec(lines[index]);
      if (match !== null) {
        found = { status: match[1].replace(/^["']|["']$/g, ""), line: index + 1 };
      }
    }
  }
  return null;
}

export function isInScopeVerificationPath(path) {
  const normalized = String(path).replaceAll("\\", "/");
  const inTree = VERIFICATION_TREES.some((tree) => normalized.startsWith(`${tree}/`));
  return inTree && /-VERIFICATION\.md$/.test(normalized);
}

function phaseOfVerificationPath(path) {
  const parts = String(path).replaceAll("\\", "/").split("/");
  const base = parts[parts.length - 1];
  const fromBase = /^(\d+(?:\.\d+)?)-VERIFICATION\.md$/.exec(base);
  if (fromBase !== null) {
    return fromBase[1];
  }
  const dir = parts.find((part) => /^\d+(?:\.\d+)?-/.test(part));
  return dir === undefined ? null : dir.split("-")[0];
}

function liveDebtFindings(register) {
  if (register === null || register === undefined) {
    return [];
  }
  const defaultFile = register.source?.audit ?? "live-debt-register";
  return (register.entries ?? [])
    .filter((entry) => entry.status !== "closed-by-receipt")
    .map((entry) => ({
      condition: "live-debt",
      file: entry.file ?? defaultFile,
      line: entry.line ?? 0,
      phase: entry.phase ?? null,
      status: entry.status ?? null,
      message:
        `phase ${entry.phase ?? "?"} live-debt entry is ${entry.status ?? "unproven"} (unproven): ` +
        `${entry.item ?? entry.proof ?? "no item recorded"}`,
    }));
}

function auditFinding(audit) {
  if (audit === null || audit === undefined) {
    return [];
  }
  const path = audit.path ?? "milestone-audit";
  const parsed = parseFrontmatterStatus(audit.text ?? "");
  if (parsed === null) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_AUDIT_UNPARSEABLE",
      `${path} frontmatter has no top-level status: line`,
    );
  }
  const lowered = parsed.status.toLowerCase();
  if (!BAD_AUDIT_SUBSTRINGS.some((bad) => lowered.includes(bad))) {
    return [];
  }
  return [
    {
      condition: "audit-status",
      file: path,
      line: parsed.line,
      phase: null,
      status: parsed.status,
      message: `milestone audit status "${parsed.status}" contains ${BAD_AUDIT_SUBSTRINGS.join("/")} (accepted limitations/incomplete is not proven)`,
    },
  ];
}

function verificationFindings(verifications) {
  const findings = [];
  for (const [path, text] of Object.entries(verifications ?? {})) {
    if (!isInScopeVerificationPath(path)) {
      continue;
    }
    const parsed = parseFrontmatterStatus(text);
    if (parsed === null) {
      continue;
    }
    if (!BAD_VERIFICATION_STATUSES.includes(parsed.status.toLowerCase())) {
      continue;
    }
    findings.push({
      condition: "verification-status",
      file: String(path).replaceAll("\\", "/"),
      line: parsed.line,
      phase: phaseOfVerificationPath(path),
      status: parsed.status,
      message: `verification status is ${parsed.status} (was ${BAD_VERIFICATION_STATUSES.join("/")})`,
    });
  }
  findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return findings;
}

function receiptFinding(receipt) {
  if (receipt === null || receipt === undefined) {
    return [];
  }
  const path = receipt.path ?? RECEIPT_FILENAME;
  const data = receipt.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_RECEIPT_UNPARSEABLE",
      `${path} receipt is not a JSON object (expected recovery-drill receipt v1 shape)`,
    );
  }
  if ("workflow" in data && data.workflow !== "recovery-drill") {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_RECEIPT_UNPARSEABLE",
      `${path} receipt workflow is ${JSON.stringify(data.workflow)}, expected "recovery-drill"`,
    );
  }
  const hasWindow = typeof data.window_open === "boolean";
  const hasOutcome = typeof data.drill_outcome === "string";
  if (!hasWindow && !hasOutcome) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_RECEIPT_UNPARSEABLE",
      `${path} receipt has neither window_open nor drill_outcome (expected recovery-drill receipt v1 shape from .github/workflows/recovery-drill.yml)`,
    );
  }
  let status = null;
  if (data.window_open === false) {
    status = "window_open=false";
  } else if (data.drill_outcome === "skipped") {
    status = "skipped";
  }
  if (status === null) {
    return [];
  }
  return [
    {
      condition: "scheduled-receipt",
      file: path,
      line: receipt.line ?? 1,
      phase: null,
      status,
      message: `scheduled receipt records ${status}${hasOutcome ? ` (drill_outcome ${data.drill_outcome})` : ""}; required live suite did not run`,
    },
  ];
}

function waiverProblems(waiver, now, seenIds) {
  const problems = [];
  if (waiver === null || typeof waiver !== "object" || Array.isArray(waiver)) {
    return ["waiver is not an object"];
  }
  const label = typeof waiver.id === "string" && waiver.id !== "" ? waiver.id : "(no id)";
  const unknown = Object.keys(waiver).filter((key) => !WAIVER_KEYS.has(key));
  if (unknown.length > 0) {
    problems.push(`unknown field(s) ${unknown.join(", ")} (no boolean-flip fields such as reportOnly are accepted)`);
  }
  for (const field of ["id", "owner", "reason"]) {
    if (typeof waiver[field] !== "string" || waiver[field].trim() === "") {
      problems.push(`${field} must be a non-empty string`);
    }
  }
  if (typeof waiver.id === "string" && waiver.id !== "") {
    if (seenIds.has(waiver.id)) {
      problems.push(`duplicate waiver id ${waiver.id}`);
    }
    seenIds.add(waiver.id);
  }
  let granted = null;
  let expires = null;
  try {
    granted = parseDay(waiver.granted, `waiver ${label} granted`);
  } catch {
    problems.push(`granted must be a real YYYY-MM-DD date: ${waiver.granted}`);
  }
  try {
    expires = parseDay(waiver.expires, `waiver ${label} expires`);
  } catch {
    problems.push(`expires must be a real YYYY-MM-DD date: ${waiver.expires}`);
  }
  if (granted !== null && expires !== null && expires < granted) {
    problems.push(`expires ${expires} is before granted ${granted}`);
  }
  if (granted !== null && granted > now) {
    problems.push(`granted ${granted} is after now ${now}`);
  }
  if (!CONDITIONS.includes(waiver.condition)) {
    problems.push(`condition must be one of ${CONDITIONS.join("/")}: ${waiver.condition}`);
  }
  const hasSelector = ["phase", "file", "status"].some(
    (field) => typeof waiver[field] === "string" && waiver[field] !== "",
  );
  if (!hasSelector) {
    problems.push("at least one selector (phase, file, or status) is required; a waiver must not cover a whole condition");
  }
  return problems;
}

function waiverMatches(waiver, finding) {
  if (waiver.condition !== finding.condition) {
    return false;
  }
  if (waiver.phase !== undefined && String(finding.phase) !== String(waiver.phase)) {
    return false;
  }
  if (waiver.file !== undefined && finding.file !== waiver.file) {
    return false;
  }
  if (waiver.status !== undefined && finding.status !== waiver.status) {
    return false;
  }
  return true;
}

function waiverFailureLine(waiver, kind, detail) {
  const line = waiver?.line ?? 0;
  const where = line > 0 ? `${WAIVERS_FILE}:${line}` : WAIVERS_FILE;
  return `${kind} ${where} ${detail}`;
}

// Pure evaluation over injected records. Input: {now, audit:{path,text},
// register, verifications:{path:text}, receipt:{path,line,data}|null,
// waivers:[...]}. Returns {failures, waived, waiverFailures} where failures
// are the unwaived findings and waiverFailures are ready-to-print lines.
// `auditSkipped: true` (set by runGate only when the audit branch was
// skipped for an in-progress milestone) makes audit-status waivers
// count as matched for that run, so they are not stale.
export function evaluate(input = {}) {
  const now = parseDay(input.now ?? utcToday(), "--now");
  const all = [
    ...liveDebtFindings(input.register),
    ...auditFinding(input.audit),
    ...verificationFindings(input.verifications),
    ...receiptFinding(input.receipt),
  ];
  const waiverFailures = [];
  const validWaivers = [];
  const seenIds = new Set();
  for (const waiver of input.waivers ?? []) {
    const problems = waiverProblems(waiver, now, seenIds);
    const label = typeof waiver?.id === "string" && waiver.id !== "" ? waiver.id : "(no id)";
    if (problems.length > 0) {
      waiverFailures.push(
        waiverFailureLine(waiver, "FAIL waiver", `malformed waiver ${label}: ${problems.join("; ")}`),
      );
      continue;
    }
    if (waiver.expires < now) {
      waiverFailures.push(
        waiverFailureLine(
          waiver,
          "FAIL waiver",
          `expired waiver ${label} (owner ${waiver.owner}, expired ${waiver.expires} before ${now}, granted ${waiver.granted}): expired waivers fail the gate`,
        ),
      );
      continue;
    }
    validWaivers.push(waiver);
  }
  const failures = [];
  const waived = [];
  const usedIds = new Set();
  for (const finding of all) {
    const matches = validWaivers.filter((waiver) => waiverMatches(waiver, finding));
    if (matches.length > 0) {
      for (const waiver of matches) {
        usedIds.add(waiver.id);
      }
      waived.push({ ...finding, waivers: matches.map((waiver) => waiver.id) });
    } else {
      failures.push(finding);
    }
  }
  for (const waiver of validWaivers) {
    const auditSkippedMatch = input.auditSkipped === true && waiver.condition === "audit-status";
    if (!usedIds.has(waiver.id) && !auditSkippedMatch) {
      waiverFailures.push(
        waiverFailureLine(
          waiver,
          "FAIL waiver",
          `stale waiver ${waiver.id} (owner ${waiver.owner}, expires ${waiver.expires}): it matches no failing condition; remove it`,
        ),
      );
    }
  }
  return { failures, waived, waiverFailures };
}

export function parseArgs(argv) {
  const options = { now: utcToday(), receipt: undefined, waivers: undefined, milestone: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--now" || arg === "--receipt" || arg === "--waivers" || arg === "--milestone") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new LiveEvidenceError("LIVE_EVIDENCE_ARGS", `${arg} needs a value`);
      }
      index += 1;
      if (arg === "--now") {
        options.now = parseDay(value, "--now");
      } else if (arg === "--milestone") {
        if (!/^v\d+\.\d+$/.test(value)) {
          throw new LiveEvidenceError("LIVE_EVIDENCE_ARGS", `--milestone must look like v12.0: ${value}`);
        }
        options.milestone = value;
      } else {
        options[arg === "--receipt" ? "receipt" : "waivers"] = value;
      }
      continue;
    }
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_ARGS",
      `unknown argument: ${arg} (usage: live-evidence-gate.mjs [--now YYYY-MM-DD] [--milestone v12.0] [--waivers <path>] [--receipt <path>]; there is no report-only/skip escape)`,
    );
  }
  return options;
}

function readInput(path, missingCode, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new LiveEvidenceError(missingCode, `${label} not found: ${path}`);
    }
    throw error;
  }
}

// STATE.md frontmatter status, or null when STATE.md is missing,
// unreadable, or has no top-level status line. Null is fail-closed:
// the caller treats it exactly like "completed".
function readStateStatus(root) {
  let text;
  try {
    text = readFileSync(join(root, ".planning", "STATE.md"), "utf8");
  } catch {
    return null;
  }
  const parsed = parseFrontmatterStatus(text);
  return parsed !== null && parsed.status !== "" ? parsed.status : null;
}

function readMilestone(root) {
  const path = join(root, "release", "milestone.json");
  const text = readInput(path, "LIVE_EVIDENCE_MILESTONE_MISSING", "release milestone file");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LiveEvidenceError("LIVE_EVIDENCE_MILESTONE_UNPARSEABLE", `${path} is not valid JSON`);
  }
  if (typeof parsed?.milestone !== "string" || !/^v\d+\.\d+$/.test(parsed.milestone)) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_MILESTONE_UNPARSEABLE",
      `${path} milestone field must look like v12.0: ${parsed?.milestone}`,
    );
  }
  return parsed.milestone;
}

// The generator owns the register; annotate each entry with its SUMMARY
// deferred-line location so failures carry file+line.
function buildRegister(root, now) {
  let stdout;
  try {
    stdout = runGenerator({
      audit: join(ROOT, ".planning", "v11.0-MILESTONE-AUDIT.md"),
      phasesDir: join(ROOT, ".planning", "phases"),
      now,
      format: "json",
    }).stdout;
  } catch (error) {
    if (error instanceof LiveDebtError) {
      throw new LiveEvidenceError(error.code, error.message);
    }
    throw error;
  }
  const register = JSON.parse(stdout);
  const phasesDir = join(root, ".planning", "phases");
  let dirNames = [];
  try {
    dirNames = readdirSync(phasesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return register;
    }
    throw error;
  }
  const annotated = (register.entries ?? []).map((entry) => {
    const dir = dirNames.filter((name) => name.startsWith(`${entry.phase}-`)).sort()[0];
    if (dir === undefined) {
      return entry;
    }
    const rel = `.planning/phases/${dir}/${entry.phase}-SUMMARY.md`;
    let text;
    try {
      text = readFileSync(join(phasesDir, dir, `${entry.phase}-SUMMARY.md`), "utf8");
    } catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return entry;
      }
      throw error;
    }
    const lines = text.split("\n");
    let line = lines.findIndex((entryLine) => /^\s*(Deferred|Live proof deferred)\b/.test(entryLine)) + 1;
    if (line === 0) {
      const proofIndex = lines.findIndex((entryLine) => entry.proof && entryLine.trim() === entry.proof.trim());
      line = proofIndex + 1 || 1;
    }
    return { ...entry, file: rel, line };
  });
  return { ...register, entries: annotated };
}

function walkFiles(dirAbs) {
  const found = [];
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const abs = join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkFiles(abs));
    } else if (entry.isFile()) {
      found.push(abs);
    }
  }
  return found;
}

function discoverVerifications(root) {
  const files = {};
  let anyTree = false;
  for (const tree of VERIFICATION_TREES) {
    const absTree = join(root, tree);
    if (!existsSync(absTree)) {
      continue;
    }
    anyTree = true;
    const paths = walkFiles(absTree)
      .filter((abs) => isInScopeVerificationPath(relative(root, abs).split(sep).join("/")))
      .sort();
    for (const abs of paths) {
      files[relative(root, abs).split(sep).join("/")] = readFileSync(abs, "utf8");
    }
  }
  if (!anyTree) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_VERIFICATIONS_MISSING",
      `no verification trees found under ${join(root, ".planning")}`,
    );
  }
  return files;
}

function readWaivers(root, waiversPath) {
  const abs = resolve(root, waiversPath ?? WAIVERS_FILE);
  if (!existsSync(abs)) {
    return [];
  }
  const text = readFileSync(abs, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LiveEvidenceError("LIVE_EVIDENCE_WAIVERS_UNPARSEABLE", `${abs} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.waivers)) {
    throw new LiveEvidenceError(
      "LIVE_EVIDENCE_WAIVERS_UNPARSEABLE",
      `${abs} must be {"waivers":[...]} with dated owner-named entries`,
    );
  }
  const lines = text.split("\n");
  return parsed.waivers.map((waiver) => {
    if (waiver !== null && typeof waiver === "object" && typeof waiver.id === "string") {
      const index = lines.findIndex((line) => line.includes(`"${waiver.id}"`));
      if (index >= 0) {
        return { ...waiver, line: index + 1 };
      }
    }
    return waiver;
  });
}

function findReceiptLine(text, needle) {
  const index = text.split("\n").findIndex((line) => new RegExp(`"${needle}"\\s*:`).test(line));
  return index >= 0 ? index + 1 : 1;
}

function readReceiptFile(abs, displayPath) {
  const text = readInput(abs, "LIVE_EVIDENCE_RECEIPT_MISSING", "scheduled receipt");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new LiveEvidenceError("LIVE_EVIDENCE_RECEIPT_UNPARSEABLE", `${displayPath} is not valid JSON`);
  }
  const line = typeof data?.window_open === "boolean"
    ? findReceiptLine(text, "window_open")
    : findReceiptLine(text, "drill_outcome");
  return { path: displayPath, line, data };
}

function discoverReceipt(root, receiptPath) {
  if (receiptPath !== undefined) {
    const abs = resolve(root, receiptPath);
    return readReceiptFile(abs, receiptPath);
  }
  const abs = join(root, RECEIPT_FILENAME);
  if (!existsSync(abs)) {
    return null;
  }
  return readReceiptFile(abs, RECEIPT_FILENAME);
}

// Runs the gate. Every input can be injected (audit, register, verifications,
// waivers, receipt, now, milestone); defaults read the repository tree.
export function runGate(options = {}) {
  const root = options.root ?? ROOT;
  const now = parseDay(options.now ?? utcToday(), "--now");
  const milestone = options.milestone ?? (options.audit === undefined ? readMilestone(root) : null);
  let audit = options.audit;
  let auditSkip = null;
  if (audit === undefined) {
    const path = `.planning/${milestone}-MILESTONE-AUDIT.md`;
    try {
      audit = {
        path,
        text: readInput(join(root, path), "LIVE_EVIDENCE_AUDIT_MISSING", "milestone audit"),
      };
    } catch (error) {
      if (!(error instanceof LiveEvidenceError) || error.code !== "LIVE_EVIDENCE_AUDIT_MISSING") {
        throw error;
      }
      const stateStatus = readStateStatus(root);
      if (stateStatus === null || stateStatus.toLowerCase() === "completed") {
        throw error;
      }
      audit = null;
      auditSkip = { milestone, path, status: stateStatus };
    }
  }
  const register = options.register ?? buildRegister(root, now);
  const verifications = options.verifications ?? discoverVerifications(root);
  const waivers = options.waivers ?? readWaivers(root, options.waiversPath);
  const receipt =
    options.receipt === undefined ? discoverReceipt(root, options.receiptPath) : options.receipt;
  const { failures, waived, waiverFailures } = evaluate({
    now,
    audit,
    register,
    verifications,
    receipt,
    waivers,
    auditSkipped: auditSkip !== null,
  });
  const lines = [];
  for (const finding of failures) {
    lines.push(`FAIL ${finding.condition} ${finding.file}:${finding.line} ${finding.message}`);
  }
  for (const finding of waived) {
    lines.push(
      `WAIVED ${finding.condition} ${finding.file}:${finding.line} ${finding.message} [waiver ${finding.waivers.join(", ")}]`,
    );
  }
  for (const line of waiverFailures) {
    lines.push(line);
  }
  if (auditSkip !== null) {
    lines.push(
      `live-evidence gate: INFO audit-status skipped: ${auditSkip.path} not found for milestone ${auditSkip.milestone} while .planning/STATE.md status is ${auditSkip.status} (milestone in progress)`,
    );
  }
  lines.push(
    `live-evidence gate: ${failures.length} failing condition(s), ${waived.length} waived, ${waiverFailures.length} waiver failure(s)`,
  );
  if (receipt === null || receipt === undefined) {
    lines.push(
      `live-evidence gate: scheduled receipt (d) not evaluated: no --receipt supplied and no ${RECEIPT_FILENAME} at the repo root (expected recovery-drill receipt v1 shape)`,
    );
  }
  const code = failures.length === 0 && waiverFailures.length === 0 ? 0 : 1;
  return { code, output: `${lines.join("\n")}\n`, failures, waived, waiverFailures };
}

export function main(argv = process.argv.slice(2), options = {}) {
  try {
    const parsed = parseArgs(argv);
    const result = runGate({
      now: parsed.now,
      milestone: parsed.milestone,
      waiversPath: parsed.waivers,
      receiptPath: parsed.receipt,
      ...options,
    });
    (result.code === 0 ? process.stdout : process.stderr).write(result.output);
    return result.code;
  } catch (error) {
    if (error instanceof LiveEvidenceError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

