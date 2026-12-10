// The seccomp confinement guard (2026-12-10 live incident): a daemon under an inherited filter loses every
// file-mutation syscall to ENOSYS when the filter's external supervisor exits, so the guard refuses proven
// confinement and passes unknown. The reader is the seam; no test reads the real /proc/self/status of this process.

import assert from "node:assert/strict";
import { test } from "node:test";
import { refuseWhenConfined } from "../../src/daemon/confinement.js";
import { RealmError } from "../../src/core/errors.js";

// A realistic /proc/self/status body around the Seccomp field.
function statusWith(mode: string): string {
  return `Name:\tnode\nUmask:\t0022\nState:\tR (running)\nTgid:\t1234\nNgid:\t0\nPid:\t1234\nPPid:\t1\nTracerPid:\t0\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nFDSize:\t256\nGroups:\t0 \nNStgid:\t1234\nNSpid:\t1234\nSeccomp:\t${mode}\nSeccomp_filters:\t1\nCpus_allowed:\tff\n`;
}

function confined(error: unknown): boolean {
  return error instanceof RealmError && error.code === "DAEMON_CONFINED" && !error.retryable;
}

void test("a filter mode (Seccomp: 2) refuses with DAEMON_CONFINED, not retryable", () => {
  assert.throws(() => {
    refuseWhenConfined(() => statusWith("2"));
  }, confined);
});

void test("a strict mode (Seccomp: 1) refuses with DAEMON_CONFINED", () => {
  assert.throws(() => {
    refuseWhenConfined(() => statusWith("1"));
  }, confined);
});

void test("a disabled mode (Seccomp: 0) passes", () => {
  refuseWhenConfined(() => statusWith("0"));
});

void test("a status without a Seccomp field is unknown and passes", () => {
  refuseWhenConfined(() => "Name:\tnode\nState:\tR (running)\nPid:\t1234\n");
});

void test("a malformed Seccomp value is unknown and passes", () => {
  refuseWhenConfined(() => statusWith("x"));
  refuseWhenConfined(() => statusWith("-1"));
  refuseWhenConfined(() => statusWith(""));
});

void test("a reader that throws is unknown and passes", () => {
  refuseWhenConfined(() => {
    throw new Error("no /proc on this platform");
  });
});

void test("the refusal carries the actionable catalogue reason", () => {
  try {
    refuseWhenConfined(() => statusWith("2"));
    assert.fail("expected DAEMON_CONFINED");
  } catch (error) {
    assert.ok(confined(error));
    assert.match((error as RealmError).reason, /unconfined context/);
  }
});
