import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDebtError, parseArgs, parseAudit, parseSummary, runGenerator } from "./live-debt.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLOSED_AT = "2026-12-04";

function fixtureDir(auditText, summaries) {
  const dir = mkdtempSync(join(tmpdir(), "live-debt-"));
  const audit = join(dir, "audit.md");
  writeFileSync(audit, auditText);
  const phasesDir = join(dir, "phases");
  for (const [phase, text] of Object.entries(summaries)) {
    const phaseDir = join(phasesDir, `${phase}-display-transport`);
    mkdirSync(phaseDir, { recursive: true });
    writeFileSync(join(phaseDir, `${phase}-SUMMARY.md`), text);
  }
  return { audit, phasesDir, now: CLOSED_AT, format: "json" };
}

const AUDIT = [
  "---",
  "milestone: v11.0",
  `closed_at: ${CLOSED_AT}`,
  "---",
  "",
  "## Per-phase verdict",
  "",
  "| Phase | Verdict | Evidence |",
  "|---|---|---|",
  "| 71 Display transport | **hermetic passed; live U5 carried** | evidence |",
  "| 72 Input path | **hermetic passed** | evidence |",
  "| 73 Autonogrammer interface | **hermetic passed** | evidence |",
  "",
].join("\n");

const SUMMARY_71 = "Deferred: U5 single live attach with versioned receipt + denied-attach probe (needs merged code on the live line + shared live lock + quiet host).\n";
const SUMMARY_72 = "Live proof deferred: re-run hermetic suite + live session after merge/deploy on the live stack (serialised live lock).\n";
const SUMMARY_73 = "Live proof deferred to merged tree (serialised live lock).\n";

test("real-tree corpus shape: 71/72/73 entries carry proof, needs, and age", () => {
  const result = runGenerator({
    audit: join(ROOT, ".planning", "v11.0-MILESTONE-AUDIT.md"),
    phasesDir: join(ROOT, ".planning", "phases"),
    now: CLOSED_AT,
    format: "json",
  });
  assert.equal(result.code, 0);
  const register = JSON.parse(result.stdout);
  assert.equal(register.kind, "live-debt-register");
  assert.equal(register.source.closedAt, CLOSED_AT);
  assert.deepEqual(register.entries.map((entry) => entry.phase), ["71", "72", "73"]);
  for (const entry of register.entries) {
    assert.notEqual(entry.item, "");
    assert.notEqual(entry.proof, "");
    assert.notEqual(entry.needs, "");
    assert.equal(entry.ageDays, 0);
    assert.equal(entry.lane, "operator");
    assert.equal(entry.status, "open");
  }
  assert.deepEqual(register.totals, { open: 3, closed: 0 });
});

test("fixture records produce exact register entries with computed age", () => {
  const options = fixtureDir(AUDIT, { 71: SUMMARY_71, 72: SUMMARY_72, 73: SUMMARY_73 });
  options.now = "2026-12-09";
  const result = runGenerator(options);
  assert.equal(result.code, 0);
  const register = JSON.parse(result.stdout);
  assert.equal(register.generatedAt, "2026-12-09");
  assert.deepEqual(
    register.entries.map((entry) => [entry.phase, entry.item, entry.needs, entry.ageDays]),
    [
      ["71", "Display transport", "merged code on the live line + shared live lock + quiet host", 5],
      ["72", "Input path", "serialised live lock", 5],
      ["73", "Autonogrammer interface", "serialised live lock", 5],
    ],
  );
  assert.match(register.entries[0].proof, /^Deferred: U5 single live attach/);
  assert.match(register.entries[1].proof, /^Live proof deferred:/);
  assert.match(register.entries[2].proof, /^Live proof deferred to merged tree/);
});

test("malformed fixture inputs exit 2 with a named error, never an empty register", () => {
  const missingAudit = { ...fixtureDir(AUDIT, { 71: SUMMARY_71, 72: SUMMARY_72, 73: SUMMARY_73 }), audit: join(tmpdir(), "live-debt-no-such-audit.md") };
  assert.throws(
    () => runGenerator(missingAudit),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_AUDIT_MISSING",
  );

  const unparseableAudit = fixtureDir("---\nmilestone: v11.0\n---\n", { 71: SUMMARY_71, 72: SUMMARY_72, 73: SUMMARY_73 });
  assert.throws(
    () => runGenerator(unparseableAudit),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_AUDIT_UNPARSEABLE",
  );

  const unparseableSummary = fixtureDir(AUDIT, { 71: "# Phase 71\n\nNothing about the live proof.\n", 72: SUMMARY_72, 73: SUMMARY_73 });
  assert.throws(
    () => runGenerator(unparseableSummary),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_SUMMARY_UNPARSEABLE",
  );

  const missingSummary = fixtureDir(AUDIT, { 71: SUMMARY_71, 72: SUMMARY_72 });
  assert.throws(
    () => runGenerator(missingSummary),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_SUMMARY_MISSING",
  );

  const badNow = { ...fixtureDir(AUDIT, { 71: SUMMARY_71, 72: SUMMARY_72, 73: SUMMARY_73 }), now: "2026-13-40" };
  assert.throws(
    () => runGenerator(badNow),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_BAD_NOW",
  );
  assert.throws(
    () => parseArgs(["--bogus"]),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_ARGS",
  );
});

test("a summary recording the live proof as proven closes its entry without vanishing it", () => {
  const proven = "Live proof proven: receipt landed 2026-12-05 (attached, versioned receipt + sidecar verdict pass).\n";
  const options = fixtureDir(AUDIT, { 71: SUMMARY_71, 72: proven, 73: SUMMARY_73 });
  const result = runGenerator(options);
  assert.equal(result.code, 0);
  const register = JSON.parse(result.stdout);
  assert.equal(register.entries.length, 3);
  const closed = register.entries.find((entry) => entry.phase === "72");
  assert.equal(closed.status, "closed-by-receipt");
  assert.match(closed.proof, /receipt landed 2026-12-05/);
  assert.equal(register.entries.find((entry) => entry.phase === "71").status, "open");
  assert.equal(register.entries.find((entry) => entry.phase === "73").status, "open");
  assert.deepEqual(register.totals, { open: 2, closed: 1 });
});

test("parseSummary keeps a deferred entry open when both a deferred and a proven line are present", () => {
  const text = `${SUMMARY_71}Live proof proven: receipt landed 2026-12-05 (attached).\n`;
  const parsed = parseSummary("71", text);
  assert.equal(parsed.status, "open");
  assert.match(parsed.proof, /^Deferred:/);
});

test("parseAudit refuses an audit with no closed_at and one with a missing verdict row", () => {
  assert.throws(
    () => parseAudit("## Per-phase verdict\n\n| 71 Display transport | x | y |\n| 72 Input path | x | y |\n| 73 Autonogrammer interface | x | y |\n"),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_AUDIT_UNPARSEABLE",
  );
  assert.throws(
    () => parseAudit(`---\nclosed_at: ${CLOSED_AT}\n---\n| 72 Input path | x | y |\n| 73 Autonogrammer interface | x | y |\n`),
    (error) => error instanceof LiveDebtError && error.code === "LIVE_DEBT_AUDIT_UNPARSEABLE",
  );
});
