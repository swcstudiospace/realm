// Realm perf harness (QF-002). Harness split: every test below the live gate
// is hermetic — pure functions, injected baselines, and the compiled-module
// constants, so it runs in CI always and is green or skips cleanly. No
// container, no daemon, no network, no child process, no wall-clock
// threshold: live wall-clock numbers stay recorded evidence and are never
// asserted here. The live leg at the bottom runs only under
// REALM_LIVE_PERF=1 with Podman 5.x and skips with a named reason otherwise,
// exactly like the existing integration suites.
//
// Coverage: startup-budget compliance (BOOT_BUDGET_MS 200000 via the policy
// schema default, CONTROL_TIMEOUT_MS up 230000) and probe-window compliance
// (DESKTOP_BOOT_BUDGET_MS 60000, DESKTOP_PROBE_BUDGET 3 attempts in a 30 s
// window), plus the warn-only latency-SLO posture the gate enforces.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { CONTROL_TIMEOUT_MS, SOCKET_TIMEOUT_MS } from "../../src/daemon/channel.js";
import {
  DESKTOP_ATTACH_PROBE_ATTEMPTS,
  DESKTOP_ATTACH_TIMEOUT_MS,
} from "../../src/runtime/desktop-transport.js";
import { validate } from "../../src/contract/validate.js";
import {
  attachProbeOk,
  bootWithoutMachineOk,
  desktopState,
  DESKTOP_BOOT_BUDGET_MS,
  DESKTOP_PROBE_BUDGET,
  refuseAttach,
  refuseInput,
} from "../../src/runtime/desktop-attach.js";
import {
  DEFAULT_LATENCY_BUDGET_MS,
  latencySloCheck,
  summarizeLatencies,
  type LatencyBaseline,
} from "../../src/doctor/latency-slo-check.js";
import { probePodman } from "../support/production-live.js";
import { perfSkipReason } from "../support/realm-harness-gate.js";

// Live gate: opt-in plus a local `podman --version` probe (no network, no
// socket). Absent prerequisites skip with a named reason; nothing below runs.
const livePodman = await probePodman();
const liveGate = perfSkipReason({ env: process.env, podman: livePodman });

// The hermetic gate contract, pinned without I/O: the skip names the cause.
void test("harness gate: without the opt-in the live perf run skips as REALM_LIVE_PERF_SKIP", () => {
  const reason = perfSkipReason({ env: {}, podman: { kind: "unavailable" } });
  assert.match(String(reason), /REALM_LIVE_PERF_SKIP/);
});

void test("harness gate: with the opt-in a missing binary skips as PODMAN_MISSING", () => {
  const reason = perfSkipReason({ env: { REALM_LIVE_PERF: "1" }, podman: { kind: "unavailable" } });
  assert.match(String(reason), /PODMAN_MISSING/);
});

void test("harness gate: with the opt-in Podman 4.x skips as PODMAN_UNSUPPORTED_VERSION", () => {
  const reason = perfSkipReason({
    env: { REALM_LIVE_PERF: "1" },
    podman: { kind: "output", stdout: "podman version 4.9.3\n" },
  });
  assert.match(String(reason), /PODMAN_UNSUPPORTED_VERSION/);
});

void test("harness gate: with the opt-in Podman 5.x lets the live perf run proceed", () => {
  assert.equal(
    perfSkipReason({
      env: { REALM_LIVE_PERF: "1" },
      podman: { kind: "output", stdout: "podman version 5.7.1\n" },
    }),
    false,
  );
});

void test("perf startup budget: the schema default is BOOT_BUDGET_MS 200000", () => {
  const policy = validate("policy", {});
  if (!policy.ok) {
    assert.fail("an empty policy resolves to the schema defaults");
  }
  assert.ok(policy.value.startupBudgetMs === 200_000, "BOOT_BUDGET_MS is 200000");
});

void test("perf startup budget: CONTROL_TIMEOUT_MS up 230000 covers the boot budget with the reply margin", () => {
  const policy = validate("policy", {});
  if (!policy.ok) {
    assert.fail("an empty policy resolves to the schema defaults");
  }
  assert.ok(
    CONTROL_TIMEOUT_MS.up > policy.value.startupBudgetMs,
    "an up request must not time out inside the startup budget",
  );
  assert.equal(CONTROL_TIMEOUT_MS.up, 230_000, "up is the 200000 budget plus the 30000 reply margin");
  assert.equal(CONTROL_TIMEOUT_MS.status, 5_000);
});

void test("perf budget chain: the default cold p95 ceiling fits inside the boot budget", () => {
  const policy = validate("policy", {});
  if (!policy.ok) {
    assert.fail("an empty policy resolves to the schema defaults");
  }
  assert.ok(
    DEFAULT_LATENCY_BUDGET_MS.coldP95Ms <= policy.value.startupBudgetMs,
    "the default cold p95 ceiling must fit inside the boot budget it is measured against",
  );
  assert.ok(
    DEFAULT_LATENCY_BUDGET_MS.warmP95Ms < DEFAULT_LATENCY_BUDGET_MS.coldP95Ms,
    "a warm attach reuses the live session, so its ceiling stays below the cold one",
  );
});

void test("perf desktop boot budget: Omp starts with no machine within DESKTOP_BOOT_BUDGET_MS 60000", () => {
  assert.equal(DESKTOP_BOOT_BUDGET_MS, 60000);
  assert.equal(bootWithoutMachineOk(59999), true);
  assert.equal(bootWithoutMachineOk(60000), true);
  assert.equal(bootWithoutMachineOk(60001), false);
});

void test("perf probe window: completion needs DESKTOP_PROBE_BUDGET 3 attempts in the 30 s window", () => {
  assert.deepEqual(DESKTOP_PROBE_BUDGET, { attempts: 3, timeoutMs: 30000 });
  assert.equal(attachProbeOk([true, true, true], 30000), true);
  assert.equal(attachProbeOk([false, true, true, true], 12000), true);
  assert.equal(attachProbeOk([true, true], 5000), false, "two landings are not a completion");
  assert.equal(attachProbeOk([true, true, false], 5000), false, "the last 3 must all land");
  assert.equal(attachProbeOk([true, true, true], 30001), false, "a window over 30 s is not a completion");
});

void test("perf latency math: nearest-rank p50/p95 keep caller order, empty reports zeros", () => {
  const samples = [50, 10, 30, 20, 40];
  const summary = summarizeLatencies(samples);
  assert.equal(summary.count, 5);
  assert.equal(summary.p50Ms, 30);
  assert.equal(summary.p95Ms, 50);
  assert.deepEqual(samples, [50, 10, 30, 20, 40]);
  assert.deepEqual(summarizeLatencies([]), { count: 0, p50Ms: 0, p95Ms: 0 });
});

function perfBaseline(overrides: Partial<LatencyBaseline> = {}): LatencyBaseline {
  return {
    version: 1,
    recordedAt: "2026-11-29T00:00:00.000Z",
    realmVersion: "0.10.0",
    cold: { count: 20, p50Ms: 41_000, p95Ms: 58_000 },
    warm: { count: 20, p50Ms: 900, p95Ms: 1_700 },
    budgetMs: { ...DEFAULT_LATENCY_BUDGET_MS },
    ...overrides,
  };
}

void test("perf latency SLO stays warn-only: an over-budget cold p95 warns, never fails", async () => {
  const result = await latencySloCheck({
    stateDir: "state",
    readBaseline: () =>
      Promise.resolve(perfBaseline({ cold: { count: 20, p50Ms: 41_000, p95Ms: 181_000 } })),
  });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "warn");
  assert.match(result.detail, /over budget/);
});

void test("perf latency SLO stays warn-only: a missing baseline warns, never fails", async () => {
  const result = await latencySloCheck({
    stateDir: "state",
    readBaseline: () => Promise.resolve(null),
  });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "warn");
  assert.match(result.detail, /no attach-latency baseline is recorded/);
});

void test("live perf: the timing evidence pipeline is present and the budgets hold", { skip: liveGate }, async () => {
  const recheck = perfSkipReason({ env: process.env, podman: await probePodman() });
  assert.equal(recheck, false, "the live run re-checks its gate fail-closed before touching anything");
  assert.equal(livePodman.kind, "output", "the gate ran with a successful podman probe");
  // Mirrors HERMETIC_TIMING_SUITES in scripts/check/attach-timing-gate.mjs
  // (Phase 61 U2): the compiled hermetic suites the CI perf gate enforces.
  for (const suite of ["../../doctor/latency-slo-check.test.js", "./realm-perf.test.js"]) {
    assert.ok(
      existsSync(new URL(suite, import.meta.url)),
      `the timing suite the gate enforces exists: ${suite}`,
    );
  }
  assert.ok(CONTROL_TIMEOUT_MS.up === 230_000, "the live run is bounded by the same up bound");
  assert.equal(DESKTOP_BOOT_BUDGET_MS, 60000, "the live run is bounded by the same desktop boot budget");
});

// WS4 (Phase 71 U3): desktop refusal/state pins hold the boot/probe budgets by
// symbol with 0-byte shapes (AC-117/AC-119/AC-120). Additive only; the budget
// assertions above stay untouched.
void test("perf desktop refusal pin: denied attach and disconnected state hold budgets with 0 bytes", () => {
  assert.equal(DESKTOP_BOOT_BUDGET_MS, 60000);
  assert.deepEqual(DESKTOP_PROBE_BUDGET, { attempts: 3, timeoutMs: 30000 });
  assert.equal(bootWithoutMachineOk(60000), true);
  assert.equal(bootWithoutMachineOk(60001), false);
  assert.equal(attachProbeOk([true, true, true], 30000), true);
  assert.equal(attachProbeOk([true, true, true], 30001), false);
  const refused = refuseAttach("corr-perf-attach");
  assert.equal(refused.code, "REALM_NOT_ACTIVE");
  assert.equal(refused.retryable, true);
  assert.deepEqual(Object.keys(refused).sort(), ["code", "correlationId", "retryable"]);
  const denied = refuseInput("corr-perf-input");
  assert.equal(denied.code, "POLICY_DENIED");
  assert.equal(denied.retryable, false);
  assert.deepEqual(Object.keys(denied).sort(), ["code", "correlationId", "retryable"]);
  const state = desktopState({ admitted: false, machinePresent: false }, "corr-perf-state");
  assert.equal(state.admission, "refused-until-phase-71");
  assert.equal(state.label, "desktop disconnected");
  assert.deepEqual(Object.keys(state).sort(), ["admission", "correlationId", "label"]);
});

// Phase 71 U2/U4 pin (Refs: phase 71 U2/U3/U4): the allow-path timeout and
// probe count are the probe-budget symbols, and the client bound covers only
// the socket round trip. Budget assertions only; no I/O, no wall-clock.
void test("perf desktop attach pin: the allow-path timeout and probe count are the probe-budget symbols", () => {
  assert.equal(DESKTOP_ATTACH_TIMEOUT_MS, DESKTOP_PROBE_BUDGET.timeoutMs);
  assert.equal(DESKTOP_ATTACH_TIMEOUT_MS, 30000);
  assert.equal(DESKTOP_ATTACH_PROBE_ATTEMPTS, DESKTOP_PROBE_BUDGET.attempts);
  assert.equal(DESKTOP_ATTACH_PROBE_ATTEMPTS, 3);
  assert.equal(SOCKET_TIMEOUT_MS, 5_000);
  assert.equal(CONTROL_TIMEOUT_MS["desktop-attach"], SOCKET_TIMEOUT_MS);
  assert.equal(attachProbeOk([true, true, true], DESKTOP_ATTACH_TIMEOUT_MS), true);
  assert.equal(attachProbeOk([true, true, true], DESKTOP_ATTACH_TIMEOUT_MS + 1), false);
  assert.equal(attachProbeOk([true, true, false], DESKTOP_ATTACH_TIMEOUT_MS), false);
  assert.equal(bootWithoutMachineOk(DESKTOP_BOOT_BUDGET_MS), true);
  assert.equal(bootWithoutMachineOk(DESKTOP_BOOT_BUDGET_MS + 1), false);
});
