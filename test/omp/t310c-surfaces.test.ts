import { test } from "node:test";
import assert from "node:assert/strict";
import {
  T310C_BOOT_BUDGET_MS,
  T310C_FOCUS_ORDER,
  T310C_PROBE_BUDGET,
  T310C_PROOF_IMAGE,
  T310C_TARGETS,
  T310C_TOKENS,
  T310C_WIDGET_KEYS,
  defaultProgramRows,
  paintSurface,
  renderBootDisconnected,
  renderDesktopAttach,
  renderDesktopStateLine,
  renderHitlPrompt,
  renderProgramStatus,
  type BootDisconnectedState,
  type DesktopAttachState,
  type HitlPromptState,
  type ProgramStatusState,
  type T310cPaintUi,
} from "../../src/omp/t310c-surfaces.js";
import { attachProbeOk, desktopState, refuseAttach, refuseInput } from "../../src/runtime/desktop-attach.js";
// Every rendered line is plain text: no ANSI escapes, so NO_COLOR pipes keep
// every label and code (a11y sheet, text-first).
function assertTextOnly(lines: string[]): void {
  for (const line of lines) {
    assert.equal(line.includes(String.fromCharCode(27)), false, `ANSI escape in: ${line}`);
    assert.equal(line.trim().length > 0, true, "blank line rendered");
  }
}

// Blocked and refusal lines are never green- or pass-adjacent. Whole-word
// match only: catalogue prose such as "bypass" legitimately contains "pass".
const PASS_ADJACENT_WORDS = ["PASS", "GREEN", "SUCCESS"];
const PASS_ADJACENT_MARKS = ["✓", "✔"];
function assertNeverPassAdjacent(lines: string[]): void {
  for (const line of lines) {
    const upper = line.toUpperCase();
    const isSuccessLine = upper.startsWith("ANSWER RECORDED") || upper.startsWith("WRITE-PROBE: 1 OK");
    if (isSuccessLine) {
      continue;
    }
    for (const token of PASS_ADJACENT_WORDS) {
      assert.equal(new RegExp(`\\b${token}\\b`).test(upper), false, `${token} in blocked line: ${line}`);
    }
    for (const mark of PASS_ADJACENT_MARKS) {
      assert.equal(line.includes(mark), false, `${mark} in blocked line: ${line}`);
    }
  }
}

function makeUi(): { ui: T310cPaintUi; widgets: Array<{ key: string; text: string | string[] }>; notices: string[] } {
  const widgets: Array<{ key: string; text: string | string[] }> = [];
  const notices: string[] = [];
  const ui: T310cPaintUi = {
    setWidget(key, text) {
      widgets.push({ key, text });
    },
    notify(message) {
      notices.push(message);
    },
  };
  return { ui, widgets, notices };
}

void test("tokens bind docs/ux/tokens.json v1.2.0 values (A04 floor)", () => {
  assert.equal(T310C_TOKENS.version, "1.2.0");
  assert.equal(T310C_TOKENS.error, "#b91c1c");
  assert.equal(T310C_TOKENS.primary, "#111827");
  assert.equal(T310C_TOKENS.muted, "#4b5563");
  assert.equal(T310C_TOKENS.focusRing, "#2563eb");
  assert.equal(T310C_TOKENS.link, "#1d4ed8");
});

void test("interactive targets meet WCAG 2.2 SC 2.5.8 minimum 24 px", () => {
  for (const target of Object.values(T310C_TARGETS)) {
    assert.equal(target.widthPx >= 24, true);
    assert.equal(target.heightPx >= 24, true);
  }
});

void test("focus order matches ux.spec per screen", () => {
  assert.deepEqual([...T310C_FOCUS_ORDER.hitlPrompt], ["question-heading", "hitl-acknowledge", "hitl-answer-ref-link"]);
  assert.deepEqual([...T310C_FOCUS_ORDER.desktopAttach], ["attach-status", "attach-retry", "probe-detail"]);
  assert.deepEqual([...T310C_FOCUS_ORDER.bootDisconnected], ["boot-status", "boot-retry-connect", "desktop-state"]);
  assert.deepEqual([...T310C_FOCUS_ORDER.programStatus], ["board-heading", "program-phase-link", "waiver-row"]);
});

void test("HITL prompt covers default/loading/error/empty/success (AC-112..AC-114)", () => {
  const states: HitlPromptState[] = [
    { kind: "default", questionId: "Q-001", question: "proceed without credentials?", context: "facts only" },
    { kind: "loading" },
    { kind: "error-blocked-unanswered", questionId: "Q-001" },
    { kind: "error-guess-refused", refusalCode: "POLICY_DENIED" },
    { kind: "empty-no-questions" },
    { kind: "success", answerId: "A-77" },
  ];
  assert.equal(states.length, 6);
  const def = renderHitlPrompt(states[0] ?? { kind: "empty-no-questions" });
  assert.ok(def[0]?.startsWith("BLOCKED"));
  assert.equal(def.some((line) => line.includes("Q-001")), true);
  assert.equal(def.some((line) => line.includes("hitl-acknowledge 44x120")), true);
  assert.equal(def.some((line) => line.includes("hitl-answer-ref-link 24x200")), true);
  assertTextOnly(def);
  assertNeverPassAdjacent(def);

  const loading = renderHitlPrompt({ kind: "loading" });
  assert.deepEqual(loading, ["question: recording …"]);

  const unanswered = renderHitlPrompt({ kind: "error-blocked-unanswered", questionId: "Q-001" });
  assert.equal(unanswered.some((line) => line.includes("0 guessed actions taken")), true);
  assertNeverPassAdjacent(unanswered);

  const refused = renderHitlPrompt({ kind: "error-guess-refused", refusalCode: "POLICY_DENIED" });
  assert.equal(refused.some((line) => line.includes("1 logged refusal")), true);
  assertNeverPassAdjacent(refused);

  const empty = renderHitlPrompt({ kind: "empty-no-questions" });
  assert.deepEqual(empty, ["no open questions"]);

  const done = renderHitlPrompt({ kind: "success", answerId: "A-77" });
  assert.equal(done.some((line) => line.includes("A-77") && line.includes("0 guessed defaults open")), true);
});

void test("desktop attach covers all six states with shape cues (AC-117/AC-118/AC-120)", () => {
  const states: DesktopAttachState[] = [
    { kind: "default", attached: false, probesOk: 1 },
    { kind: "loading" },
    { kind: "error-attach-failed", cause: "REALM_NOT_ACTIVE" },
    { kind: "error-probe-timeout" },
    { kind: "empty-no-machine" },
    { kind: "success" },
  ];
  assert.equal(states.length, 6);
  const detached = renderDesktopAttach({ kind: "default", attached: false, probesOk: 1 });
  assert.equal(detached[0]?.includes("[DETACHED] ○"), true);
  assert.equal(detached.some((line) => line.includes(T310C_PROOF_IMAGE)), true);
  assert.equal(detached.some((line) => line.includes("probe 1/3 within 30 s")), true);
  assertTextOnly(detached);
  assertNeverPassAdjacent(detached);

  const attached = renderDesktopAttach({ kind: "default", attached: true, probesOk: 3 });
  assert.equal(attached[0]?.includes("[ATTACHED] ●"), true);

  assert.deepEqual(renderDesktopAttach({ kind: "loading" }), ["attach: probing transport …"]);

  const failed = renderDesktopAttach({ kind: "error-attach-failed", cause: "REALM_NOT_ACTIVE" });
  assert.equal(failed[0]?.includes("[DETACHED] ○"), true);
  assert.equal(failed.some((line) => line.includes("REALM_NOT_ACTIVE")), true);
  assert.equal(failed.some((line) => line.includes("0 out-of-phase files")), true);
  assertNeverPassAdjacent(failed);

  const timeout = renderDesktopAttach({ kind: "error-probe-timeout" });
  assert.equal(timeout.some((line) => line.includes("30 s") && line.includes("no partial attach")), true);

  const noMachine = renderDesktopAttach({ kind: "empty-no-machine" });
  assert.equal(noMachine.some((line) => line.includes("no desktop machine loaded")), true);

  const ok = renderDesktopAttach({ kind: "success" });
  assert.equal(ok.some((line) => line.includes("probe 3/3 within 30 s")), true);
  assert.equal(ok.some((line) => line.includes("1 ok") && line.includes("0 bypass")), true);

  assert.equal(T310C_PROBE_BUDGET.attempts, 3);
  assert.equal(T310C_PROBE_BUDGET.timeoutMs, 30000);
});

void test("desktop state line answers without a machine (scoped loading, AC-119)", () => {
  const line = renderDesktopStateLine({
    admission: "refused-until-phase-71",
    label: "desktop disconnected",
    correlationId: "c-1",
  });
  assert.equal(line.includes("○"), true);
  assert.equal(line.includes("desktop disconnected"), true);
  assert.equal(line.includes("refused-until-phase-71"), true);
  const connected = renderDesktopStateLine({
    admission: "admitted",
    label: "desktop connected",
    correlationId: "c-2",
  });
  assert.equal(connected.includes("●"), true);
});

void test("boot disconnected covers all six states (AC-119/AC-124)", () => {
  const states: BootDisconnectedState[] = [
    { kind: "default" },
    { kind: "loading" },
    { kind: "error-startup-blocked", code: "REALM_NOT_ACTIVE" },
    { kind: "error-refusal-logged", code: "POLICY_DENIED" },
    { kind: "empty-no-machine" },
    { kind: "success" },
  ];
  assert.equal(states.length, 6);
  const def = renderBootDisconnected({ kind: "default" });
  assert.equal(def.some((line) => line.includes("STARTED") && line.includes("≤60 s")), true);
  assert.equal(def.some((line) => line.includes("DISCONNECTED ○")), true);
  assert.equal(def.some((line) => line.includes("boot-retry-connect 44x140")), true);
  assertTextOnly(def);

  assert.deepEqual(renderBootDisconnected({ kind: "loading" }), ["boot: starting without machine …"]);

  const blocked = renderBootDisconnected({ kind: "error-startup-blocked", code: "REALM_NOT_ACTIVE" });
  assert.equal(blocked.some((line) => line.includes("no partial write")), true);

  const logged = renderBootDisconnected({ kind: "error-refusal-logged", code: "POLICY_DENIED" });
  assert.equal(logged.some((line) => line.includes("1 logged refusal within 60 s")), true);

  const empty = renderBootDisconnected({ kind: "empty-no-machine" });
  assert.equal(empty.some((line) => line.includes("not failure")), true);

  const ok = renderBootDisconnected({ kind: "success" });
  assert.equal(ok.some((line) => line.includes("0 machine dependency")), true);
  assert.equal(T310C_BOOT_BUDGET_MS, 60000);
});

void test("program board covers all six states with waiver + safety rows (AC-109..AC-123)", () => {
  const states: ProgramStatusState[] = [
    { kind: "default", rows: defaultProgramRows() },
    { kind: "loading" },
    { kind: "error-ci-red", check: "verify", retries: 2 },
    { kind: "error-merge-attempt" },
    { kind: "empty-no-phases" },
    { kind: "success" },
  ];
  assert.equal(states.length, 6);
  const rows = defaultProgramRows();
  assert.equal(rows.length, 5);
  const def = renderProgramStatus({ kind: "default", rows });
  assert.equal(def.length, 5);
  assert.equal(def.some((line) => line.includes("Slice A quality: PASS")), true);
  assert.equal(def.some((line) => line.includes("0 dupes")), true);
  assert.equal(def.some((line) => line.includes("0 auto-merges")), true);
  const waiver = def.find((line) => line.includes("QF-001"));
  assert.ok(waiver !== undefined && waiver.startsWith("BLOCKED"));
  assertNeverPassAdjacent([waiver]);
  assert.equal(def.some((line) => line.includes("0 findings") && line.includes("24x200")), true);
  assertTextOnly(def);

  assert.deepEqual(renderProgramStatus({ kind: "loading" }), ["board: collecting slice status …"]);

  const red = renderProgramStatus({ kind: "error-ci-red", check: "verify", retries: 2 });
  assert.equal(red.some((line) => line.includes("verify") && line.includes("2/3")), true);
  assert.equal(red.some((line) => line.includes("review-skip conflict flagged")), true);

  const merge = renderProgramStatus({ kind: "error-merge-attempt" });
  assert.equal(merge.some((line) => line.includes("Main") && line.includes("0 merged-by-automation")), true);

  assert.deepEqual(renderProgramStatus({ kind: "empty-no-phases" }), ["no programmed phases"]);

  const ok = renderProgramStatus({ kind: "success" });
  assert.equal(ok.some((line) => line.includes("0 automation merges")), true);
  assert.equal(ok.some((line) => line.includes("QF-001/QF-002") && line.includes("carried open")), true);
});

void test("paint funnel dedups per key and never touches the under-bar", () => {
  const { ui, widgets } = makeUi();
  const lines = renderBootDisconnected({ kind: "default" });
  assert.equal(paintSurface(ui, T310C_WIDGET_KEYS.bootDisconnected, lines), true);
  assert.equal(widgets.length, 1);
  assert.equal(widgets[0]?.key, T310C_WIDGET_KEYS.bootDisconnected);
  // Identical poll repaints nothing.
  assert.equal(paintSurface(ui, T310C_WIDGET_KEYS.bootDisconnected, lines), true);
  assert.equal(widgets.length, 1);
  // Null and empty paint nothing; a host without a widget paints nothing.
  assert.equal(paintSurface(ui, T310C_WIDGET_KEYS.bootDisconnected, null), false);
  assert.equal(paintSurface(ui, T310C_WIDGET_KEYS.bootDisconnected, []), false);
  const noWidget: T310cPaintUi = { notify() {} };
  assert.equal(paintSurface(noWidget, T310C_WIDGET_KEYS.hitlPrompt, ["BLOCKED — owner decision required"]), false);
  // Keys are additional-UI only.
  assert.deepEqual(Object.values(T310C_WIDGET_KEYS).length, 4);
  for (const key of Object.values(T310C_WIDGET_KEYS)) {
    assert.equal(key.startsWith("realm-t310c-"), true);
  }
});

// WS4 (Phase 71 U3): attach/state rows join the backend refusal codes with
// 0-byte scope notes (AC-117 denied attach, AC-118 probe window, AC-120
// capability-less input, AC-119 disconnected state).
void test("desktop attach/state rows join refusal codes with 0-byte notes (AC-117/AC-118/AC-120)", () => {
  const attach = refuseAttach("corr-t310c-attach");
  const input = refuseInput("corr-t310c-input");
  assert.equal(attach.code, "REALM_NOT_ACTIVE");
  assert.equal(attach.retryable, true);
  assert.equal(input.code, "POLICY_DENIED");
  assert.equal(input.retryable, false);
  const failed = renderDesktopAttach({ kind: "error-attach-failed", cause: attach.code });
  assert.equal(failed.some((line) => line.includes("REALM_NOT_ACTIVE")), true);
  assert.equal(failed.some((line) => line.includes("0 out-of-phase files")), true);
  assert.equal(failed.some((line) => line.includes("[DETACHED] ○")), true);
  assertTextOnly(failed);
  assertNeverPassAdjacent(failed);
  assert.equal(attachProbeOk([true, true, true], 30000), true);
  const timeout = renderDesktopAttach({ kind: "error-probe-timeout" });
  assert.equal(timeout.some((line) => line.includes("30 s") && line.includes("no partial attach")), true);
  assertNeverPassAdjacent(timeout);
  const ok = renderDesktopAttach({ kind: "success" });
  assert.equal(ok.some((line) => line.includes("probe 3/3 within 30 s")), true);
  assert.equal(ok.some((line) => line.includes("0 bypass")), true);
  const line = renderDesktopStateLine(desktopState({ admitted: false, machinePresent: false }, "corr-t310c-state"));
  assert.equal(line.includes("○"), true);
  assert.equal(line.includes("desktop disconnected"), true);
  assert.equal(line.includes("refused-until-phase-71"), true);
  const connected = renderDesktopStateLine(desktopState({ admitted: true, machinePresent: true }, "corr-t310c-state"));
  assert.equal(connected.includes("●"), true);
  assert.equal(connected.includes("desktop connected"), true);
});
