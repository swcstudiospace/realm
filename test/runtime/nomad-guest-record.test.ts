import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiptAuthorityOver } from "../../src/cli/receipt-authority.js";
import { RealmError } from "../../src/core/errors.js";
import {
  clearNomadGuestRecords,
  nomadGuestEpochOf,
  readNomadGuestRecord,
  removeNomadGuestRecord,
  writeNomadGuestRecord,
} from "../../src/runtime/nomad-guest-record.js";

const SESSION = "p0123456789ab";
const JOB = "realm-0123456789abcdef01234567";

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-nomad-guest-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test("Nomad guest identity: write, read, replace and remove; malformed input refuses", (t) => {
  const stateDir = scratch(t);
  writeNomadGuestRecord(stateDir, SESSION, JOB, "alloc-1");
  const first = readNomadGuestRecord(stateDir, SESSION);
  assert.deepEqual(first, { schema: 1, jobId: JOB, allocationId: "alloc-1" });

  writeNomadGuestRecord(stateDir, SESSION, JOB, "alloc-2");
  const second = readNomadGuestRecord(stateDir, SESSION);
  assert.deepEqual(second, { schema: 1, jobId: JOB, allocationId: "alloc-2" });
  assert.notEqual(nomadGuestEpochOf(first), nomadGuestEpochOf(second));

  removeNomadGuestRecord(stateDir, SESSION);
  assert.equal(readNomadGuestRecord(stateDir, SESSION), null);
  removeNomadGuestRecord(stateDir, SESSION);

  assert.throws(
    () => {
      writeNomadGuestRecord(stateDir, "bad/session", JOB, "alloc-1");
    },
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.throws(
    () => {
      writeNomadGuestRecord(stateDir, SESSION, "foreign-job", "alloc-1");
    },
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("Nomad guest identity: a malformed record is absent and reap clears every record", (t) => {
  const stateDir = scratch(t);
  writeNomadGuestRecord(stateDir, SESSION, JOB, "alloc-1");
  const other = "pabcdef012345";
  writeNomadGuestRecord(stateDir, other, JOB, "alloc-2");
  clearNomadGuestRecords(stateDir);
  assert.equal(readNomadGuestRecord(stateDir, SESSION), null);
  assert.equal(readNomadGuestRecord(stateDir, other), null);

  mkdirSync(join(stateDir, "nomad-guests"), { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "nomad-guests", `${SESSION}.json`), JSON.stringify({ schema: 1, jobId: JOB, allocationId: "" }));
  assert.equal(readNomadGuestRecord(stateDir, SESSION), null);
});

void test("Nomad guest identity: receipt authority uses the guest allocation epoch for a Nomad session", (t) => {
  const stateDir = scratch(t);
  const leases = join(stateDir, "leases");
  mkdirSync(leases, { recursive: true, mode: 0o700 });
  writeFileSync(join(leases, ".sealed"), "");
  const source = receiptAuthorityOver(stateDir, () => new Date("2027-01-02T00:00:00Z"));
  assert.equal(source.instanceOf(SESSION), undefined);

  writeNomadGuestRecord(stateDir, SESSION, JOB, "alloc-1");
  const first = source.instanceOf(SESSION);
  assert.ok(first !== undefined);
  assert.equal(first.epoch, nomadGuestEpochOf({ schema: 1, jobId: JOB, allocationId: "alloc-1" }));
  assert.equal(first.fencingCounter, 0);

  writeNomadGuestRecord(stateDir, SESSION, JOB, "alloc-2");
  const second = source.instanceOf(SESSION);
  assert.ok(second !== undefined);
  assert.notEqual(second.epoch, first.epoch);

  removeNomadGuestRecord(stateDir, SESSION);
  assert.equal(source.instanceOf(SESSION), undefined);
});
