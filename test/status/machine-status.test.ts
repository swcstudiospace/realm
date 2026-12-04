import { test } from "node:test";
import assert from "node:assert/strict";
import { dualHostStatus } from "../../src/status/machine-status.js";
import type { DualHostStatus } from "../../src/status/types.js";
import type { MachineSnapshot } from "../../src/machine/lifecycle.js";

// Snapshot helpers: plain literals in the frozen MachineSnapshot shape
// (src/machine/lifecycle.ts) — the status reader never drives a lifecycle.
function snapshotOf(state: MachineSnapshot["state"]): MachineSnapshot {
  return { machineId: "machine-a", state, failureCode: null };
}

// U6 (SPE-42374): status + diagnostics. The Omp path is realm-active with
// the machine disabled, the Autonogrammer path is realm-active with the
// machine ready, and "disabled" stays distinguishable from
// "not-applicable" (which means only: no active realm, or no host context).

void test("Omp path: realm-active with no machine reports disabled (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, null, "host-a");
  assert.deepEqual(status, { realmActive: true, machineState: "disabled", hostId: "host-a" });
});

void test("Omp path: an undefined snapshot also reports disabled (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, undefined, "host-a");
  assert.deepEqual(status, { realmActive: true, machineState: "disabled", hostId: "host-a" });
});

void test("Autonogrammer path: a ready snapshot reports ready (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, snapshotOf("ready"), "host-a");
  assert.deepEqual(status, { realmActive: true, machineState: "ready", hostId: "host-a" });
});

void test("an active session whose machine never started reports disabled, not not-applicable (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, snapshotOf("disabled"), "host-a");
  assert.deepEqual(status, { realmActive: true, machineState: "disabled", hostId: "host-a" });
  assert.notEqual(status.machineState, "not-applicable");
});

void test("other snapshot states pass through unchanged for an active session (U6)", () => {
  for (const state of ["starting", "failed-to-start", "stopping", "stopped", "orphaned-reaped"] as const) {
    const status: DualHostStatus = dualHostStatus(true, snapshotOf(state), "host-a");
    assert.deepEqual(status, { realmActive: true, machineState: state, hostId: "host-a" });
  }
});

void test("disconnected: an inactive realm reports not-applicable (U6)", () => {
  const status: DualHostStatus = dualHostStatus(false, snapshotOf("ready"), "host-a");
  assert.deepEqual(status, { realmActive: false, machineState: "not-applicable", hostId: "host-a" });
});

void test("no host context: an empty host id reports not-applicable (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, snapshotOf("ready"), "");
  assert.deepEqual(status, { realmActive: true, machineState: "not-applicable", hostId: "" });
});

void test("no host context: an unlabelled session reports not-applicable (U6)", () => {
  const status: DualHostStatus = dualHostStatus(true, snapshotOf("ready"), "unlabelled");
  assert.deepEqual(status, { realmActive: true, machineState: "not-applicable", hostId: "unlabelled" });
});

void test("constructor-only purity: two calls on the same snapshot are equal and nothing is mutated (U6)", () => {
  const snapshot: MachineSnapshot = Object.freeze(snapshotOf("ready"));
  const first: DualHostStatus = dualHostStatus(true, snapshot, "host-a");
  const second: DualHostStatus = dualHostStatus(true, snapshot, "host-a");
  assert.deepEqual(first, second);
  assert.deepEqual(snapshot, { machineId: "machine-a", state: "ready", failureCode: null });
});

void test("distinguishability: Omp disabled and disconnected not-applicable surface as different values (U6)", () => {
  const omp: DualHostStatus = dualHostStatus(true, null, "host-a");
  const disconnected: DualHostStatus = dualHostStatus(false, snapshotOf("ready"), "host-a");
  assert.equal(omp.machineState, "disabled");
  assert.equal(disconnected.machineState, "not-applicable");
  assert.notEqual(omp.machineState, disconnected.machineState);
  assert.equal(omp.realmActive, true);
  assert.equal(disconnected.realmActive, false);
});
