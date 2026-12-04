// Input path types (Phase 72, SPE-41496): the frozen keyboard/mouse
// injection shapes and the bounded-queue contract.
//
// Frozen interface (this file): KeyboardInput / MouseInput carry the device
// fields (type, button/keys, x/y, modifiers); InputEvent is the queued
// shape every runner sees — { seq, kind: 'key' | 'mouse', pressed, x?, y?,
// modifiers? } with a monotonic seq assigned at enqueue. No other file in
// this unit adds a field to InputEvent.
//
// Error codes: this unit invents none. Every refusal is a RealmError from
// the catalogue (src/core/errors.ts): POLICY_DENIED when the injected U1
// decision (machineAllowed) is false, REALM_NOT_ACTIVE when the machine is
// not ready, TOOL_TIMEOUT when a queued event has waited past its bound,
// SCHEMA_INVALID on a malformed bound or input. InputQueueError names that
// RealmError for input-path callers.
//
// This module imports types only (verbatimModuleSyntax), reads no
// environment and performs no I/O. The U1 decision
// (src/host-context/types.ts, HostContextDecision) and the U6 status
// (src/status/types.ts, DualHostStatus) are consumed as injected signals:
// callers obtain the decision from decideMachineAllowed (U1) and the
// status from dualHostStatus (U6); this unit never re-derives either.

import type { RealmError } from "../core/errors.js";
import type { HostContextDecision } from "../host-context/types.js";
import type { DualHostStatus } from "../status/types.js";

// The error of this unit: always a catalogue RealmError, never a new code.
export type InputQueueError = RealmError;

// The kind of one injected input, on the device and in the queue.
export type InputKind = "key" | "mouse";

// The modifier keys held with one input. Every member is optional: an
// absent member means "not held", never "unknown".
export interface InputModifiers {
  readonly shift?: boolean;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly meta?: boolean;
}

// A keyboard injection: the pressed keys and the modifiers held with them.
// `pressed` defaults to a press (true) at enqueue; a release passes false.
export interface KeyboardInput {
  readonly type: "key";
  readonly keys: readonly string[];
  readonly pressed?: boolean;
  readonly modifiers?: InputModifiers;
}

// The mouse buttons an injection can name.
export type MouseButton = "left" | "middle" | "right";

// A mouse injection: the button, the pointer position in desktop
// coordinates, and the modifiers held with it. `pressed` defaults to a
// press (true) at enqueue; a release passes false.
export interface MouseInput {
  readonly type: "mouse";
  readonly button: MouseButton;
  readonly x: number;
  readonly y: number;
  readonly pressed?: boolean;
  readonly modifiers?: InputModifiers;
}

// One device input as enqueued: keyboard or mouse.
export type DeviceInput = KeyboardInput | MouseInput;

// One queued input event: the frozen apply shape. `seq` is assigned at
// enqueue, starts at 1 per queue and increases monotonically, never reused
// even after a drop or a drain. Keyboard events carry no x/y; mouse events
// carry both. `modifiers` is present only when the input named some.
export interface InputEvent {
  readonly seq: number;
  readonly kind: InputKind;
  readonly pressed: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly modifiers?: InputModifiers;
}

// The bounds of one input queue, injected at creation: `cap` is the
// maximum number of events held (beyond it the oldest is dropped, never a
// throw), and `timeoutMs` is how long an event may wait in the queue
// before an apply refuses it with TOOL_TIMEOUT. Both are positive
// integers; the queue invents no default.
export interface InputBounds {
  readonly cap: number;
  readonly timeoutMs: number;
}

// One queued event with the instant it entered the queue, for the queue
// wait check of the apply path. The instant comes from the injected clock,
// never from a queued field on the event itself.
export interface TimedInputEvent {
  readonly event: InputEvent;
  readonly enqueuedAt: number;
}

// The bounded input queue: FIFO, drop-oldest beyond cap, monotonic seq.
// Enqueue never throws on overflow and never grows past cap. Dequeue,
// drain and clear are queue primitives for the caller; the only
// machine-actuating path is applyQueuedInput (src/input/apply.ts), which
// gates before it dequeues.
export interface InputQueue {
  readonly cap: number;
  readonly timeoutMs: number;
  readonly size: number;
  enqueue(input: DeviceInput, now?: () => number): InputEvent;
  peek(): InputEvent | undefined;
  peekTimed(): TimedInputEvent | undefined;
  dequeue(): InputEvent | undefined;
  drain(): readonly InputEvent[];
  snapshot(): readonly InputEvent[];
  clear(): void;
}

// The injected apply runner, shaped like a U4 execMachine runner: a
// closure the caller supplies, run once per applied event in FIFO order.
// The queue never spawns a process; where the runner is wired to
// src/autonogrammer/session.ts execMachine, that call is the only
// machine-actuating step (input lands only when the session is admitted
// and ready, and exec errors surface there as REALM_NOT_ACTIVE).
export type InputRunner<TValue> = (event: InputEvent) => TValue;

// The injected signals of one apply: the U1 decision (machineAllowed),
// the U6 status (machineState must be "ready"), the optional clock and
// the optional per-apply wait bound (default the queue's timeoutMs).
export interface ApplyInputOptions {
  readonly decision: HostContextDecision;
  readonly status: DualHostStatus;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}
