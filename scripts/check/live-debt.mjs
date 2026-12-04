// Phase 78 live-debt register generator: reads the live-debt inputs and emits
// the machine-readable register to stdout (operators redirect; this tool
// never writes the register to a file, D78-5 "generated, never hand-kept").
//
//   node scripts/check/live-debt.mjs [--audit <path>] [--phases-dir <dir>]
//       [--now <YYYY-MM-DD>] [--format json|markdown]
//
// Inputs (read-only):
//   - .planning/v11.0-MILESTONE-AUDIT.md — frontmatter `closed_at` (the age
//     anchor) and the "## Per-phase verdict" table rows for the scoped
//     phases (the item name comes from the row's second cell).
//   - .planning/phases/{71,72,73}-*/{71,72,73}-SUMMARY.md — the deferred
//     live-proof line. The proof is that line's text; the needs are the
//     parenthetical of that line (a leading "needs " is stripped); a
//     summary whose live-proof line records the proof as proven (a
//     "live proof" line carrying "proven" or "receipt landed") instead of
//     a deferred line closes its entry (it does not vanish). If both a
//     deferred and a proven line are present, the deferred record still
//     governs: the receipt must replace the deferred line.
// Scope: phases 71, 72, 73 (the v11.0 live-carried halves recorded in
// .planning/phases/78-live-proof-scheduled/78-CONTEXT.md). Lane is the
// operator lane (78-CONTEXT.md D78-2): CI is GitHub-hosted and live gates
// skip there by design, so no CI lane exists.
// Output (stdout only): a versioned JSON register with one entry per debt
// { phase, item, proof, needs, ageDays, lane, status } plus totals, or a
// rendered markdown table of the same register (--format markdown).
// Exit 0 writes the register. Exit 2 refuses with a named error on stderr
// (LIVE_DEBT_ARGS | LIVE_DEBT_BAD_NOW | LIVE_DEBT_INVALID_DATES |
// LIVE_DEBT_AUDIT_MISSING | LIVE_DEBT_AUDIT_UNPARSEABLE |
// LIVE_DEBT_SUMMARY_MISSING | LIVE_DEBT_SUMMARY_UNPARSEABLE |
// LIVE_DEBT_EMPTY_REGISTER): a missing or unparseable input record, or a
// register with no entries, is never emitted silently. Age is the whole
// days from the audit `closed_at` to --now (default: today, UTC).
//
// Refs: phase 78 U1; 78-CONTEXT.md D78-2/D78-5; v11.0 milestone audit.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCOPED_PHASES = Object.freeze(["71", "72", "73"]);
export const LANE = "operator";
export const REGISTER_VERSION = 1;

export class LiveDebtError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "LiveDebtError";
  }
}

export function utcToday(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function parseDay(value, errorCode, what) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    throw new LiveDebtError(errorCode, `${what} is not YYYY-MM-DD: ${value}`);
  }
  const epochDays = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000;
  if (new Date(epochDays * 86400000).toISOString().slice(0, 10) !== value) {
    throw new LiveDebtError(errorCode, `${what} is not a real calendar day: ${value}`);
  }
  return epochDays;
}

export function parseAudit(text) {
  const closedAt = /^closed_at:\s*(\d{4}-\d{2}-\d{2})\s*$/m.exec(text)?.[1];
  if (closedAt === undefined) {
    throw new LiveDebtError("LIVE_DEBT_AUDIT_UNPARSEABLE", "milestone audit frontmatter has no closed_at date");
  }
  parseDay(closedAt, "LIVE_DEBT_AUDIT_UNPARSEABLE", "audit closed_at");
  const items = new Map();
  for (const phase of SCOPED_PHASES) {
    const row = new RegExp(`^\\|\\s*${phase}\\s+(.+?)\\s*\\|`, "m").exec(text);
    if (row === null) {
      throw new LiveDebtError("LIVE_DEBT_AUDIT_UNPARSEABLE", `milestone audit per-phase verdict table has no row for phase ${phase}`);
    }
    items.set(phase, row[1].trim());
  }
  return { closedAt, items };
}

function needsOf(line) {
  const paren = /\(([^()]*)\)\.?\s*$/.exec(line);
  if (paren === null) {
    return "";
  }
  return paren[1].trim().replace(/^needs\s+/i, "");
}

export function parseSummary(phase, text) {
  const lines = text.split("\n");
  const deferred = lines.find((line) => /^\s*(Deferred|Live proof deferred)\b/.test(line));
  const proven = lines.find(
    (line) => /live proof/i.test(line) && /\b(proven|receipt landed)\b/i.test(line),
  );
  if (proven !== undefined && deferred === undefined) {
    const proof = proven.trim();
    return { phase, proof, needs: needsOf(proof), status: "closed-by-receipt" };
  }
  if (deferred === undefined) {
    throw new LiveDebtError(
      "LIVE_DEBT_SUMMARY_UNPARSEABLE",
      `phase ${phase} summary has no deferred live-proof line and no proven live-proof line`,
    );
  }
  const proof = deferred.trim();
  return { phase, proof, needs: needsOf(proof), status: "open" };
}

export function parseArgs(argv) {
  const options = { audit: join(ROOT, ".planning", "v11.0-MILESTONE-AUDIT.md"), phasesDir: join(ROOT, ".planning", "phases"), now: utcToday(), format: "json" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--audit" || arg === "--phases-dir" || arg === "--now" || arg === "--format") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new LiveDebtError("LIVE_DEBT_ARGS", `${arg} needs a value`);
      }
      index += 1;
      if (arg === "--format") {
        if (value !== "json" && value !== "markdown") {
          throw new LiveDebtError("LIVE_DEBT_ARGS", `--format must be json or markdown: ${value}`);
        }
        options.format = value;
      } else {
        options[arg === "--audit" ? "audit" : arg === "--phases-dir" ? "phasesDir" : "now"] = value;
      }
      continue;
    }
    throw new LiveDebtError("LIVE_DEBT_ARGS", `unknown argument: ${arg}`);
  }
  return options;
}

function readInput(path, missingCode, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new LiveDebtError(missingCode, `${label} not found: ${path}`);
    }
    throw error;
  }
  return text;
}

function discoverSummaries(phasesDir) {
  let entries;
  try {
    entries = readdirSync(phasesDir, { withFileTypes: true });
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new LiveDebtError("LIVE_DEBT_SUMMARY_MISSING", `phases directory not found: ${phasesDir}`);
    }
    throw error;
  }
  return SCOPED_PHASES.map((phase) => {
    const dir = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${phase}-`))
      .map((entry) => entry.name)
      .sort()[0];
    if (dir === undefined) {
      throw new LiveDebtError("LIVE_DEBT_SUMMARY_MISSING", `no phase directory for phase ${phase} under ${phasesDir}`);
    }
    const path = join(phasesDir, dir, `${phase}-SUMMARY.md`);
    return { phase, text: readInput(path, "LIVE_DEBT_SUMMARY_MISSING", `phase ${phase} summary`) };
  });
}

export function buildRegister({ closedAt, items, summaries, now }) {
  const closedEpochDays = parseDay(closedAt, "LIVE_DEBT_AUDIT_UNPARSEABLE", "audit closed_at");
  const nowEpochDays = parseDay(now, "LIVE_DEBT_BAD_NOW", "--now");
  if (nowEpochDays < closedEpochDays) {
    throw new LiveDebtError("LIVE_DEBT_INVALID_DATES", `--now ${now} is before the audit closed_at ${closedAt}`);
  }
  const entries = summaries.map(({ phase, text }) => {
    const parsed = parseSummary(phase, text);
    return {
      phase,
      item: items.get(phase),
      proof: parsed.proof,
      needs: parsed.needs,
      ageDays: nowEpochDays - closedEpochDays,
      lane: LANE,
      status: parsed.status,
    };
  });
  if (entries.length === 0) {
    throw new LiveDebtError("LIVE_DEBT_EMPTY_REGISTER", "no live-debt entries parsed from the input records");
  }
  return {
    kind: "live-debt-register",
    version: REGISTER_VERSION,
    generatedAt: now,
    source: { audit: ".planning/v11.0-MILESTONE-AUDIT.md", closedAt },
    entries,
    totals: {
      open: entries.filter((entry) => entry.status === "open").length,
      closed: entries.filter((entry) => entry.status !== "open").length,
    },
  };
}

export function renderMarkdown(register) {
  const lines = [
    `# Live-debt register (generated ${register.generatedAt}, audit closed ${register.source.closedAt})`,
    "",
    `Open: ${register.totals.open}; closed-by-receipt: ${register.totals.closed}.`,
    "",
    "| phase | item | status | age (days) | needs | proof |",
    "|---|---|---|---|---|---|",
  ];
  for (const entry of register.entries) {
    lines.push(`| ${entry.phase} | ${entry.item} | ${entry.status} | ${entry.ageDays} | ${entry.needs} | ${entry.proof} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function runGenerator(options) {
  const { closedAt, items } = parseAudit(
    readInput(resolve(ROOT, options.audit), "LIVE_DEBT_AUDIT_MISSING", "milestone audit"),
  );
  const summaries = discoverSummaries(resolve(ROOT, options.phasesDir));
  const register = buildRegister({ closedAt, items, summaries, now: options.now });
  const stdout = options.format === "markdown" ? renderMarkdown(register) : `${JSON.stringify(register, null, 2)}\n`;
  return { code: 0, stdout, stderr: "" };
}


function main(argv) {
  try {
    const options = parseArgs(argv);
    const result = runGenerator(options);
    process.stdout.write(result.stdout);
    return result.code;
  } catch (error) {
    if (error instanceof LiveDebtError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
