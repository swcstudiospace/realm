// The bounded input queue (Phase 72, SPE-41496): createInputQueue plus the
// gated enqueue of the capability-gated input path.
//
// Rules (frozen): the queue holds at most `cap` events, FIFO. Enqueue
// assigns the monotonic seq at enqueue time (1, 2, 3, ... per queue, never
// reused) and never throws on overflow — beyond cap the oldest event is
// dropped instead, so the queue is never unbounded. Bounds are validated
// at creation (positive integers, function clock) and malformed inputs are
// refused with SCHEMA_INVALID; overflow is not a refusal.
//
// enqueueInput is the gated door: it takes the U1 decision
// (machineAllowed, src/host-context/gate.ts) as an injected signal and
// throws POLICY_DENIED before the queue is touched when the decision is
// false. Ungated queue.enqueue stays a plain queue primitive; the
// machine-actuating path is applyQueuedInput (src/input/apply.ts).
//
// No process.env, no I/O, no async, no spawn. The clock is injected
// (creation or per-enqueue) so tests are deterministic.

import { makeRealmError } from "../core/errors.js";
import type {
  DeviceInput,
  InputBounds,
  InputEvent,
  InputModifiers,
  InputQueue,
  KeyboardInput,
  MouseButton,
  MouseInput,
  TimedInputEvent,
} from "./types.js";
import type { HostContextDecision } from "../host-context/types.js";

export type {
  DeviceInput,
  InputBounds,
  InputEvent,
  InputKind,
  InputModifiers,
  InputQueue,
  InputRunner,
  KeyboardInput,
  MouseButton,
  MouseInput,
  TimedInputEvent,
} from "./types.js";

const MOUSE_BUTTONS: readonly MouseButton[] = ["left", "middle", "right"];
const MODIFIER_KEYS = ["shift", "ctrl", "alt", "meta"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A frozen copy of the modifiers the input named, or undefined when it
// named none. A non-object modifiers value, or a non-boolean held key,
// is malformed.
function copyModifiers(value: unknown): InputModifiers | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const copied: { -readonly [K in (typeof MODIFIER_KEYS)[number]]?: boolean } = {};
  for (const key of MODIFIER_KEYS) {
    const held = value[key];
    if (held !== undefined) {
      if (typeof held !== "boolean") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      copied[key] = held;
    }
  }
  return Object.freeze(copied);
}

// The pressed flag of the input: an explicit boolean, or a press when the
// input named none. A non-boolean pressed is malformed.
function pressedOf(input: KeyboardInput | MouseInput): boolean {
  if (input.pressed === undefined) {
    return true;
  }
  if (typeof input.pressed !== "boolean") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return input.pressed;
}

// Validates one device input and builds its queued event with the given
// seq. Keyboard events carry no x/y; mouse events carry both. Anything
// malformed throws SCHEMA_INVALID and queues nothing.
function toEvent(input: DeviceInput, seq: number): InputEvent {
  if (!isPlainObject(input)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const modifiers = copyModifiers((input as DeviceInput).modifiers);
  // The kind is read through a plain string: callers pass untrusted
  // values cast as DeviceInput, so each branch below is the real
  // runtime check of the value they actually supplied.
  const type: string = input.type;
  if (type === "key") {
    const keyboard = input as KeyboardInput;
    if (
      !Array.isArray(keyboard.keys) ||
      keyboard.keys.length === 0 ||
      keyboard.keys.some((key) => typeof key !== "string" || key.length === 0)
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return Object.freeze({
      seq,
      kind: "key" as const,
      pressed: pressedOf(keyboard),
      ...(modifiers === undefined ? {} : { modifiers }),
    });
  }
  if (type === "mouse") {
    const mouse = input as MouseInput;
    if (
      !(MOUSE_BUTTONS as readonly string[]).includes(mouse.button) ||
      typeof mouse.x !== "number" ||
      !Number.isFinite(mouse.x) ||
      typeof mouse.y !== "number" ||
      !Number.isFinite(mouse.y)
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return Object.freeze({
      seq,
      kind: "mouse" as const,
      pressed: pressedOf(mouse),
      x: mouse.x,
      y: mouse.y,
      ...(modifiers === undefined ? {} : { modifiers }),
    });
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// Creates a bounded input queue over the injected bounds. Throws
// SCHEMA_INVALID on a malformed bound or clock — never on enqueue
// overflow, which drops the oldest event instead.
export function createInputQueue(bounds: InputBounds, now?: () => number): InputQueue {
  if (!isPlainObject(bounds)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (
    typeof bounds.cap !== "number" ||
    !Number.isInteger(bounds.cap) ||
    bounds.cap < 1 ||
    typeof bounds.timeoutMs !== "number" ||
    !Number.isInteger(bounds.timeoutMs) ||
    bounds.timeoutMs < 1
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (now !== undefined && typeof now !== "function") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const clock: () => number = now ?? Date.now;
  const cap = bounds.cap;
  const timeoutMs = bounds.timeoutMs;
  const entries: { event: InputEvent; enqueuedAt: number }[] = [];
  let nextSeq = 1;

  return Object.freeze({
    cap,
    timeoutMs,
    get size(): number {
      return entries.length;
    },
    enqueue(input: DeviceInput, enqueueNow?: () => number): InputEvent {
      if (enqueueNow !== undefined && typeof enqueueNow !== "function") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const event = toEvent(input, nextSeq);
      nextSeq += 1;
      if (entries.length === cap) {
        entries.shift();
      }
      entries.push({ event, enqueuedAt: (enqueueNow ?? clock)() });
      return event;
    },
    peek(): InputEvent | undefined {
      return entries[0]?.event;
    },
    peekTimed(): TimedInputEvent | undefined {
      const oldest = entries[0];
      if (oldest === undefined) {
        return undefined;
      }
      return Object.freeze({ event: oldest.event, enqueuedAt: oldest.enqueuedAt });
    },
    dequeue(): InputEvent | undefined {
      return entries.shift()?.event;
    },
    drain(): readonly InputEvent[] {
      const drained = entries.splice(0, entries.length);
      return Object.freeze(drained.map((entry) => entry.event));
    },
    snapshot(): readonly InputEvent[] {
      return Object.freeze(entries.map((entry) => entry.event));
    },
    clear(): void {
      entries.length = 0;
    },
  });
}

// The gated enqueue: the U1 decision first. When machineAllowed is false
// the call throws POLICY_DENIED (retryable false, per the catalogue)
// before the queue is touched — nothing is enqueued, no seq is consumed.
// When it is true the input is enqueued and the event is returned.
export function enqueueInput(
  queue: InputQueue,
  decision: HostContextDecision,
  input: DeviceInput,
  now?: () => number,
): InputEvent {
  if (!decision.machineAllowed) {
    throw makeRealmError("POLICY_DENIED");
  }
  return queue.enqueue(input, now);
}
