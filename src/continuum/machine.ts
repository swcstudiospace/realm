// The estate Graph Phase Continuum phase machine (kernel 1.0.0, machine 1.1.0) as a pure function: five states, nine
// events, and no I/O or clock. One addition: a hold may carry a not-before instant, and no event leaves that hold
// earlier. See docs/continuum.md.

export type PhaseState = "proposed" | "active" | "gated" | "held" | "landed";

export type PhaseEvent =
  | { readonly type: "ACTIVATE" }
  | { readonly type: "GATE"; readonly question: string }
  | { readonly type: "GATE_APPROVE"; readonly note?: string }
  | { readonly type: "GATE_REJECT"; readonly reason: string }
  | { readonly type: "HOLD"; readonly reason: string; readonly notBefore?: string }
  | { readonly type: "BLOCK"; readonly reason: string; readonly notBefore?: string }
  | { readonly type: "RESUME" }
  | { readonly type: "REPROPOSE"; readonly note?: string }
  | { readonly type: "LAND"; readonly evidenceRef: string };

export interface NodePhase {
  readonly state: PhaseState;
  readonly gateQuestion?: string;
  readonly holdReason?: string;
  /** The state a hold was entered from, the only state RESUME returns to. */
  readonly holdOrigin?: "active" | "gated";
  readonly notBefore?: string;
  readonly evidenceRef?: string;
}

// Gate questions, reasons and notes stay short so every ledger line and mirrored snapshot stays small.
const TEXT_MAX_CHARS = 1024;
const EVIDENCE_REF_MAX_CHARS = 512;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isBoundedText(value: unknown, max: number = TEXT_MAX_CHARS): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= max;
}

export function isInstant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value));
}

/** A well-formed event holding only its own fields, or undefined. Used for caller input and for ledger lines. */
export function parseEvent(raw: unknown): PhaseEvent | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const { type, question, reason, note, evidenceRef, notBefore } = raw as {
    readonly type?: PhaseEvent["type"];
    readonly question?: unknown;
    readonly reason?: unknown;
    readonly note?: unknown;
    readonly evidenceRef?: unknown;
    readonly notBefore?: unknown;
  };
  switch (type) {
    case "ACTIVATE":
    case "RESUME":
      return { type };
    case "GATE":
      return isBoundedText(question) ? { type, question } : undefined;
    case "GATE_APPROVE":
    case "REPROPOSE":
      if (note === undefined) {
        return { type };
      }
      return isBoundedText(note) ? { type, note } : undefined;
    case "GATE_REJECT":
      return isBoundedText(reason) ? { type, reason } : undefined;
    case "HOLD":
    case "BLOCK":
      if (!isBoundedText(reason) || (notBefore !== undefined && !isInstant(notBefore))) {
        return undefined;
      }
      return { type, reason, ...(notBefore === undefined ? {} : { notBefore }) };
    case "LAND":
      return isBoundedText(evidenceRef, EVIDENCE_REF_MAX_CHARS) ? { type, evidenceRef } : undefined;
    default:
      return undefined;
  }
}

function held(phase: NodePhase, origin: "active" | "gated", reason: string, notBefore: string | undefined): NodePhase {
  return {
    state: "held",
    holdReason: reason,
    holdOrigin: origin,
    ...(notBefore === undefined ? {} : { notBefore }),
    // A hold out of a gate keeps the question, so RESUME returns to the same gate.
    ...(phase.gateQuestion === undefined ? {} : { gateQuestion: phase.gateQuestion }),
  };
}

/** The phase after `event` at instant `at`, or undefined when the machine refuses it. */
export function transition(phase: NodePhase, event: PhaseEvent, at: string): NodePhase | undefined {
  switch (phase.state) {
    case "proposed":
      return event.type === "ACTIVATE" ? { state: "active" } : undefined;
    case "active":
      if (event.type === "GATE") {
        return { state: "gated", gateQuestion: event.question };
      }
      if (event.type === "LAND") {
        return { state: "landed", evidenceRef: event.evidenceRef };
      }
      return event.type === "HOLD" || event.type === "BLOCK"
        ? held(phase, "active", event.reason, event.notBefore)
        : undefined;
    case "gated":
      if (event.type === "GATE_APPROVE") {
        return { state: "active" };
      }
      if (event.type === "GATE_REJECT") {
        return held(phase, "gated", event.reason, undefined);
      }
      return event.type === "HOLD" || event.type === "BLOCK"
        ? held(phase, "gated", event.reason, event.notBefore)
        : undefined;
    case "held":
      if (phase.notBefore !== undefined && Date.parse(at) < Date.parse(phase.notBefore)) {
        return undefined;
      }
      if (event.type === "REPROPOSE") {
        return { state: "proposed" };
      }
      if (event.type !== "RESUME") {
        return undefined;
      }
      return phase.holdOrigin === "gated"
        ? { state: "gated", ...(phase.gateQuestion === undefined ? {} : { gateQuestion: phase.gateQuestion }) }
        : { state: "active" };
    case "landed":
    default:
      // "landed" is terminal; the default also covers a state read from untyped JavaScript.
      return undefined;
  }
}
