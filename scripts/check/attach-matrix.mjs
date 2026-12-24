// Phase 78 U3 attach-latency drill runner (hermetic; live execution is
// register debt). It computes the cold/warm x with/without-desktop attach
// matrix from recorded latency baselines and emits ONE versioned receipt
// JSON to stdout. It writes no file, reads no environment variable, and
// performs no live execution: live runs happen in the operator lane
// (D78-2) with a real image digest, and their receipts live outside the
// repo, cited by date/run-id (D78-3).
//
//   node scripts/check/attach-matrix.mjs --baseline <latency/baseline.json>
//       [--with-desktop <desktop-baseline.json>] [--now <iso-8601>]
//
// Inputs (both are the LatencyBaseline shape of
// src/doctor/latency-slo-check.ts: {version: 1, recordedAt, realmVersion,
// cold: LatencySummaryMs, warm: LatencySummaryMs} with
// LatencySummaryMs {count, p50Ms, p95Ms}):
//   --baseline     the Omp attach baseline written by
//                  test/integration/attach-latency-live.test.ts:205; it
//                  fills the without-desktop column.
//   --with-desktop the operator-lane desktop attach baseline (same shape,
//                  recorded by the live drill outside the repo); it fills
//                  the with-desktop column. When absent, both with-desktop
//                  cells are NOT_MEASURED.
// The receipt envelope is generalized from the Phase 71 attach receipt
// (DesktopAttachRecord, src/runtime/desktop-attach.ts:69; D78-3).
//
// Matrix cells carry p50Ms/p95Ms/count only where data exists. A cell with
// no data is flagged NOT_MEASURED and never carries zeroes: a count of 0 is
// "no data", not a fast run (the summarizeLatencies posture of
// src/doctor/latency-slo-check.ts).
//
// Exit 0: every cell measured. Exit 2: missing or malformed inputs, named
// on stderr (the receipt on stdout still flags those cells NOT_MEASURED).
// The SLO posture stays warn-only (latencySloCheck): this runner reports
// p50/p95 now and freezes no budget (D78-4, measure-then-freeze).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const RECEIPT_VERSION = 1;
export const RECEIPT_KIND = "attach-matrix";
export const NOT_MEASURED = "NOT_MEASURED";
export const COLUMNS = Object.freeze(["with-desktop", "without-desktop"]);
export const ROWS = Object.freeze(["cold", "warm"]);

const USAGE =
  "usage: node scripts/check/attach-matrix.mjs --baseline <baseline.json> [--with-desktop <baseline.json>] [--now <iso-8601>]";

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function isSummary(value) {
  if (!isRecord(value)) return false;
  return (
    Number.isInteger(value.count) &&
    value.count >= 0 &&
    typeof value.p50Ms === "number" &&
    Number.isFinite(value.p50Ms) &&
    value.p50Ms >= 0 &&
    typeof value.p95Ms === "number" &&
    Number.isFinite(value.p95Ms) &&
    value.p95Ms >= 0
  );
}

// Mirrors isLatencyBaseline in src/doctor/latency-slo-check.ts: version 1,
// recordedAt/realmVersion strings, cold and warm summaries. Extra keys are
// tolerated here (a recorded baseline may carry budgetMs); the matrix only
// reads cold and warm.
export function isLatencyBaseline(value) {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (typeof value.recordedAt !== "string") return false;
  if (typeof value.realmVersion !== "string") return false;
  return isSummary(value.cold) && isSummary(value.warm);
}

export function parseBaseline(text, name) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, detail: `${name}: not valid JSON` };
  }
  if (!isLatencyBaseline(parsed)) {
    return { ok: false, detail: `${name}: malformed LatencyBaseline (version must be 1 with cold/warm {count, p50Ms, p95Ms})` };
  }
  return { ok: true, baseline: parsed };
}

function cell(summary) {
  if (summary === undefined || summary.count === 0) {
    return { status: NOT_MEASURED };
  }
  return { status: "measured", count: summary.count, p50Ms: summary.p50Ms, p95Ms: summary.p95Ms };
}

export function buildMatrix(baseline, withDesktop) {
  const withoutDesktop = baseline ?? undefined;
  const withDesktopBaseline = withDesktop ?? undefined;
  return {
    cold: {
      "with-desktop": cell(withDesktopBaseline?.cold),
      "without-desktop": cell(withoutDesktop?.cold),
    },
    warm: {
      "with-desktop": cell(withDesktopBaseline?.warm),
      "without-desktop": cell(withoutDesktop?.warm),
    },
  };
}

export function missingCells(matrix) {
  const missing = [];
  for (const row of ROWS) {
    for (const column of COLUMNS) {
      if (matrix[row][column].status !== "measured") {
        missing.push(`${row}/${column}`);
      }
    }
  }
  return missing;
}

export function buildReceipt({ matrix, baseline, withDesktop, generatedAt }) {
  const notes = [
    "hermetic drill runner: no live execution; live runs are operator lane (D78-2)",
    "receipts live outside the repo and are cited by date/run-id (D78-3); envelope generalized from DesktopAttachRecord (src/runtime/desktop-attach.ts:69)",
    "SLO posture is warn-only (latencySloCheck); measure-then-freeze, no budget frozen (D78-4)",
    "NOT_MEASURED cells carry no p50/p95 values and are never zeroes",
  ];
  if (baseline !== null && baseline !== undefined) {
    notes.push(`without-desktop baseline recordedAt ${baseline.recordedAt} realmVersion ${baseline.realmVersion}`);
  }
  if (withDesktop !== null && withDesktop !== undefined) {
    notes.push(`with-desktop baseline recordedAt ${withDesktop.recordedAt} realmVersion ${withDesktop.realmVersion}`);
  }
  return {
    version: RECEIPT_VERSION,
    kind: RECEIPT_KIND,
    generatedAt,
    matrix,
    notes,
  };
}

export function parseArgs(argv) {
  const options = { baseline: undefined, withDesktop: undefined, now: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--baseline" || arg === "--with-desktop" || arg === "--now") {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ok: false, detail: `${USAGE} (missing value for ${arg})` };
      }
      if (arg === "--baseline") options.baseline = value;
      if (arg === "--with-desktop") options.withDesktop = value;
      if (arg === "--now") options.now = value;
      i += 1;
    } else {
      return { ok: false, detail: `${USAGE} (unknown argument ${arg})` };
    }
  }
  return { ok: true, options };
}

function loadBaseline(path, name, readFile) {
  if (path === undefined) {
    return { baseline: null, detail: null };
  }
  let text;
  try {
    text = readFile(path, "utf8");
  } catch {
    return { baseline: null, detail: `${name}: unreadable file ${path}` };
  }
  const parsed = parseBaseline(text, name);
  if (!parsed.ok) {
    return { baseline: null, detail: parsed.detail };
  }
  return { baseline: parsed.baseline, detail: null };
}

/**
 * @param {string[]} [argv]
 * @param {{ writeOut?: (line: string) => unknown, writeErr?: (line: string) => unknown, readFile?: (path: string, encoding: "utf8") => string, now?: () => string }} [io]
 */
export function main(
  argv = process.argv.slice(2),
  { writeOut = (line) => process.stdout.write(line), writeErr = (line) => process.stderr.write(line), readFile = readFileSync, now = () => new Date().toISOString() } = {},
) {
  const parsedArgs = parseArgs(argv);
  if (!parsedArgs.ok) {
    writeErr(`${parsedArgs.detail}\n`);
    return 2;
  }
  const { options } = parsedArgs;
  const problems = [];
  const loadedBaseline = loadBaseline(options.baseline, "baseline", readFile);
  if (loadedBaseline.detail !== null) problems.push(loadedBaseline.detail);
  const loadedWithDesktop = loadBaseline(options.withDesktop, "with-desktop", readFile);
  if (loadedWithDesktop.detail !== null) problems.push(loadedWithDesktop.detail);

  const matrix = buildMatrix(loadedBaseline.baseline, loadedWithDesktop.baseline);
  const receipt = buildReceipt({
    matrix,
    baseline: loadedBaseline.baseline,
    withDesktop: loadedWithDesktop.baseline,
    generatedAt: options.now ?? now(),
  });
  writeOut(`${JSON.stringify(receipt, null, 2)}\n`);
  const missing = missingCells(matrix);
  if (problems.length > 0) {
    for (const problem of problems) writeErr(`${problem}\n`);
  }
  if (missing.length > 0) {
    writeErr(`missing inputs for cells: ${missing.join(", ")}\n`);
    return 2;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
