// Phase 75 (SPE-41499): every n6 R1-R7 threat row carries a threat, a
// mitigation, and a well-formed evidence file:line; the table has 19 rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { THREAT_ROWS, isThreatRowComplete, threatRowsOfGroup } from "../../src/harden/threat-rows.js";
import type { ThreatRow } from "../../src/harden/threat-rows.js";

void test("table has exactly 19 rows covering R1-R7", () => {
  assert.equal(THREAT_ROWS.length, 19);
  const groups: readonly ThreatRow["group"][] = ["R1", "R2", "R3", "R4", "R5", "R6", "R7"];
  for (const group of groups) {
    assert.ok(threatRowsOfGroup(group).length >= 1, `group ${group} has no rows`);
  }
});

void test("row ids are unique and R5-1..R5-4 plus R6-3/R6-4 are present", () => {
  const ids = THREAT_ROWS.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ["R5-1", "R5-2", "R5-3", "R5-4", "R6-3", "R6-4"]) {
    assert.ok(ids.includes(id), `missing row ${id}`);
  }
});

// One predicate test per n6 row: the row is complete and its evidence
// points at a repository file with a positive line number.
for (const row of THREAT_ROWS) {
  void test(`${row.id}: evidence fields present (predicate)`, () => {
    assert.equal(isThreatRowComplete(row), true, `row ${row.id} is incomplete`);
    assert.ok(row.evidenceFile.startsWith("src/"), `evidence file is not under src/: ${row.evidenceFile}`);
    assert.ok(row.evidenceLine >= 1, `evidence line must be >= 1`);
    assert.equal(row.evidence, `${row.evidenceFile}:${String(row.evidenceLine)}`);
    assert.ok(row.threat.length > 0 && row.mitigation.length > 0, "threat and mitigation must be non-empty");
  });
}

void test("an incomplete row fails the predicate", () => {
  const good = THREAT_ROWS[0];
  assert.ok(good !== undefined);
  assert.equal(isThreatRowComplete({ ...good, evidenceLine: 0 }), false);
  assert.equal(isThreatRowComplete({ ...good, threat: "" }), false);
  assert.equal(isThreatRowComplete({ ...good, evidence: "elsewhere:1" }), false);
});
