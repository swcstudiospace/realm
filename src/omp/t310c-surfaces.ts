// T310c operator surfaces (SCR-T310cHitlPrompt, SCR-T310cDesktopAttach,
// SCR-T310cBootDisconnected, SCR-T310cProgramStatus; AC-109..AC-124).
// API-DesktopAttach 1.0.0 (`docs/architecture/contracts/api-desktop-attach.yaml`),
// tokens `docs/ux/tokens.json` (unchanged, v1.2.0), spec `docs/ux/spec-T310c-ux.md`.
//
// This module is the frontend surface for the T310c program: pure text rendering
// of the four operator screens. Text first, color second (NFR-A1): every state is
// a self-describing text label plus a shape cue (`●`/`○`, brackets); the host
// paints with the design tokens below and the status lines are role="status"
// aria-live="polite", never in tab order (a11y sheet). Blocked rows are never
// rendered green or pass-adjacent. Refusals carry catalogue codes only
// (src/core/errors.ts, NFR-I1); no daemon or host text enters a line.
// NON-ADMISSION (ADR-0019) is preserved: attach/input refuse fail-closed until a
// Phase 71+/72 change admits them; only /desktop/state answers. Scoped loading
// (slice F): Omp starts without a machine; the machine loads only on desktop
// connect in the same Realm, capability-driven. Fail-closed default (D4) holds
// on every path below: a violation stops closed with one logged refusal and no
// partial write (AC-124).

/** Design tokens bound to `docs/ux/tokens.json` v1.2.0 (unchanged this task). */
export const T310C_TOKENS = Object.freeze({
  version: "1.2.0",
  /** color.text.primary — headings and primary lines. */
  primary: "#111827",
  /** color.text.secondary — secondary lines. */
  secondary: "#374151",
  /** color.text.muted — muted lines (7.55 on white). */
  muted: "#4b5563",
  /** color.status.error — fail-closed and refusal lines (6.47 on white). */
  error: "#b91c1c",
  /** color.status.success — success lines only; never on blocked rows. */
  success: "#166534",
  /** color.status.warning — warning lines. */
  warning: "#92400e",
  /** color.focus.ring — focus indicator (lowest pair 4.7, ≥ 3). */
  focusRing: "#2563eb",
  /** color.link.primary — answer-ref and phase-link references. */
  link: "#1d4ed8",
});

/** API-DesktopAttach 1.0.0 `DesktopStateResponse` (GET /desktop/state). */
export interface DesktopStateResponse {
  readonly admission: "refused-until-phase-71" | "admitted";
  readonly label: "desktop disconnected" | "desktop connected";
  readonly correlationId: string;
}

/** API-DesktopAttach 1.0.0 `AttachResponse` (POST /desktop/attach, 200). */
export interface AttachResponse {
  readonly attached: boolean;
  readonly policyDecision: string;
  readonly timeoutMs?: number;
  readonly correlationId: string;
}

/** API-DesktopAttach 1.0.0 `ToolResult` (refusal shape, 409). */
export interface ToolResult {
  readonly code: string;
  readonly retryable: boolean;
  readonly correlationId: string;
}

/** Focus order per screen, in spec tab order (never in tab order for status lines). */
export const T310C_FOCUS_ORDER = Object.freeze({
  hitlPrompt: ["question-heading", "hitl-acknowledge", "hitl-answer-ref-link"] as const,
  desktopAttach: ["attach-status", "attach-retry", "probe-detail"] as const,
  bootDisconnected: ["boot-status", "boot-retry-connect", "desktop-state"] as const,
  programStatus: ["board-heading", "program-phase-link", "waiver-row"] as const,
});

/** Interactive target sizes in CSS px (WCAG 2.2 SC 2.5.8, minimum 24). */
export const T310C_TARGETS = Object.freeze({
  hitlAcknowledge: { widthPx: 44, heightPx: 120 },
  hitlAnswerRefLink: { widthPx: 24, heightPx: 200 },
  attachRetry: { widthPx: 44, heightPx: 120 },
  bootRetryConnect: { widthPx: 44, heightPx: 140 },
  programPhaseLink: { widthPx: 24, heightPx: 200 },
});

/** Proof image this program advances (Phase 70 proof; slice E scope only). */
export const T310C_PROOF_IMAGE = "localhost/realm-desktop-proof:phase70";

/** Transport probe budget: 3 consecutive attempts within 30 s (AC-118). */
export const T310C_PROBE_BUDGET = Object.freeze({ attempts: 3, timeoutMs: 30000 });

/** Scoped-loading boot budget: start without a machine within 60 s (AC-119). */
export const T310C_BOOT_BUDGET_MS = 60000;

// ---- SCR-T310cHitlPrompt (AC-112, AC-113, AC-114) ----

export type HitlPromptState =
  | { readonly kind: "default"; readonly questionId: string; readonly question: string; readonly context: string }
  | { readonly kind: "loading" }
  | { readonly kind: "error-blocked-unanswered"; readonly questionId: string }
  | { readonly kind: "error-guess-refused"; readonly refusalCode: string }
  | { readonly kind: "empty-no-questions" }
  | { readonly kind: "success"; readonly answerId: string };

/**
 * Renders the blocking-question prompt (ds/BlockedNotice). The blocked block is
 * a `BLOCKED — owner decision required` heading: never green, never pass. A
 * guessed action is refused and logged (1 refusal); resumption cites the answer
 * id and leaves 0 guessed defaults open.
 */
export function renderHitlPrompt(state: HitlPromptState): string[] {
  switch (state.kind) {
    case "default":
      return [
        "BLOCKED — owner decision required",
        `${state.questionId} ${state.question}`,
        `context: ${state.context}`,
        "acknowledge: hitl-acknowledge 44x120",
        "answer ref: hitl-answer-ref-link 24x200",
      ];
    case "loading":
      return ["question: recording …"];
    case "error-blocked-unanswered":
      return [
        "BLOCKED — owner decision required",
        `${state.questionId} open — work paused, 0 guessed actions taken`,
      ];
    case "error-guess-refused":
      return [`guessed action refused, closed — 1 logged refusal (${state.refusalCode})`];
    case "empty-no-questions":
      return ["no open questions"];
    case "success":
      return [`answer recorded — resumption cites ${state.answerId}, 0 guessed defaults open`];
  }
}

// ---- SCR-T310cDesktopAttach (AC-117, AC-118, AC-120) ----

export type DesktopAttachState =
  | { readonly kind: "default"; readonly attached: boolean; readonly probesOk: number }
  | { readonly kind: "loading" }
  | { readonly kind: "error-attach-failed"; readonly cause: string }
  | { readonly kind: "error-probe-timeout" }
  | { readonly kind: "empty-no-machine" }
  | { readonly kind: "success" };


/**
 * Renders the attach/transport status (ds/StatusReadout + ds/NoticeBanner).
 * The label line carries text plus a shape cue (`●`/`○`); color is never the
 * sole cue. Failures render DETACHED with a cause code, never green, with
 * 0 out-of-phase files implied by the scope note. Success needs 3/3 probes
 * within 30 s plus 1 write probe ok (AC-118, AC-120).
 */
export function renderDesktopAttach(state: DesktopAttachState): string[] {
  switch (state.kind) {
    case "default": {
      const label = state.attached ? "[ATTACHED] ●" : "[DETACHED] ○";
      return [
        `${label} ${T310C_PROOF_IMAGE}`,
        `transport: probe ${String(state.probesOk)}/${String(T310C_PROBE_BUDGET.attempts)} within 30 s`,
        "write-probe: 0 bypass",
        "retry: attach-retry 44x120",
      ];
    }
    case "loading":
      return ["attach: probing transport …"];
    case "error-attach-failed":
      return [`[DETACHED] ○ ${T310C_PROOF_IMAGE} — attach failed (${state.cause}); 0 out-of-phase files`];
    case "error-probe-timeout":
      return ["[DETACHED] ○ round-trip exceeded 30 s — closed refusal, no partial attach"];
    case "empty-no-machine":
      return [`[DETACHED] ○ no desktop machine loaded — ${T310C_PROOF_IMAGE} proof only`];
    case "success":
      return [
        `[ATTACHED] ● ${T310C_PROOF_IMAGE}`,
        "transport: probe 3/3 within 30 s",
        "write-probe: 1 ok, fail-closed holds, 0 bypass",
      ];
  }
}

/** Renders a /desktop/state answer as its disconnected/connected label line. */
export function renderDesktopStateLine(response: DesktopStateResponse): string {
  const marker = response.label === "desktop connected" ? "●" : "○";
  return `${marker} ${response.label} (admission: ${response.admission})`;
}

// ---- SCR-T310cBootDisconnected (AC-119, AC-124) ----

export type BootDisconnectedState =
  | { readonly kind: "default" }
  | { readonly kind: "loading" }
  | { readonly kind: "error-startup-blocked"; readonly code: string }
  | { readonly kind: "error-refusal-logged"; readonly code: string }
  | { readonly kind: "empty-no-machine" }
  | { readonly kind: "success" };

/**
 * Renders the scoped-loading boot without a machine (ds/StatusReadout +
 * ds/NoticeBanner). Startup completes with 0 machine dependency and reports
 * desktop disconnected; the machine loads only on Autonogrammer connect in
 * the same Realm. A violation stops closed with 1 logged refusal (AC-124).
 */
export function renderBootDisconnected(state: BootDisconnectedState): string[] {
  switch (state.kind) {
    case "default":
      return [
        "STARTED Omp, no machine (≤60 s)",
        "desktop: DISCONNECTED ○ (machine loads only on Autonogrammer connect, same Realm)",
        "connect: boot-retry-connect 44x140",
      ];
    case "loading":
      return ["boot: starting without machine …"];
    case "error-startup-blocked":
      return [`startup refused closed (${state.code}) — no partial write`];
    case "error-refusal-logged":
      return [`1 logged refusal within 60 s (${state.code}) — no partial write`];
    case "empty-no-machine":
      return ["DISCONNECTED ○ machine not loaded (normal cold state, not failure)"];
    case "success":
      return ["STARTED Omp in ≤60 s — desktop reported disconnected, 0 machine dependency"];
  }
}

// ---- SCR-T310cProgramStatus (AC-109..AC-111, AC-115, AC-116, AC-121..AC-123) ----

export interface ProgramSliceRow {
  readonly slice: string;
  readonly text: string;
  readonly blocked: boolean;
}

export type ProgramStatusState =
  | { readonly kind: "default"; readonly rows: readonly ProgramSliceRow[] }
  | { readonly kind: "loading" }
  | { readonly kind: "error-ci-red"; readonly check: string; readonly retries: number }
  | { readonly kind: "error-merge-attempt" }
  | { readonly kind: "empty-no-phases" }
  | { readonly kind: "success" };

/**
 * Renders the program status board (ds/StatusReadout; blocked rows use
 * ds/BlockedNotice styling, never green). Waiver rows carry QF-001/QF-002 as
 * 2 open blockers awaiting owner waiver (AC-122, carried not relitigated);
 * merge control stays with Main alone (AC-116); every PR body flags the
 * standing review-skip conflict (AC-115).
 */
export function renderProgramStatus(state: ProgramStatusState): string[] {
  switch (state.kind) {
    case "default":
      return state.rows.map((row) =>
        row.blocked ? `BLOCKED ${row.slice}: ${row.text}` : `${row.slice}: ${row.text}`,
      );
    case "loading":
      return ["board: collecting slice status …"];
    case "error-ci-red":
      return [
        `failing slice ${state.check} — retry ${String(state.retries)}/3, review-skip conflict flagged`,
      ];
    case "error-merge-attempt":
      return ["automation merge refused — merge control remains with Main, 0 merged-by-automation"];
    case "empty-no-phases":
      return ["no programmed phases"];
    case "success":
      return ["all slices green-ready, 0 automation merges, 2 waiver blockers (QF-001/QF-002) carried open"];
  }
}

/** The default board rows for the T310c slices (AC-109..AC-111, AC-121..AC-123). */
export function defaultProgramRows(): readonly ProgramSliceRow[] {
  return Object.freeze([
    { slice: "Slice A quality", text: "PASS (touched modules only)", blocked: false },
    { slice: "Slice B Linear/Notion", text: "1 parent/phase, 0 dupes", blocked: false },
    { slice: "Slice D PRs", text: "green ≤3 retries, 0 auto-merges", blocked: false },
    { slice: "Waiver QF-001/QF-002", text: "2 open blockers", blocked: true },
    { slice: "Safety AGENTS.md", text: "0 findings (program-phase-link 24x200 per row)", blocked: false },
  ]);
}

// ---- Paint funnel (mirrors paintAdvisory dedup) ----

/** The minimal host surface a T310c paint needs: the widget region plus notices. */
export interface T310cPaintUi {
  setWidget?: (key: string, text: string | string[]) => void;
  notify(message: string): void;
}

/** Widget keys for the four screens (additional-UI region only, never under-bar). */
export const T310C_WIDGET_KEYS = Object.freeze({
  hitlPrompt: "realm-t310c-hitl",
  desktopAttach: "realm-t310c-attach",
  bootDisconnected: "realm-t310c-boot",
  programStatus: "realm-t310c-board",
});

const t310cPainted = new WeakMap<object, string>();

/**
 * Paints one screen's lines once per content change. Null or empty paints
 * nothing; an unchanged poll repaints nothing; a host without the widget
 * region paints nothing. Returns true while the screen is on screen.
 */
export function paintSurface(ui: T310cPaintUi, key: string, lines: string[] | null): boolean {
  if (lines === null || lines.length === 0) {
    return false;
  }
  if (typeof ui.setWidget !== "function") {
    return false;
  }
  const text = lines.join("\n");
  if (t310cPainted.get(ui) === `${key}\n${text}`) {
    return true;
  }
  ui.setWidget(key, lines);
  t310cPainted.set(ui, `${key}\n${text}`);
  return true;
}
