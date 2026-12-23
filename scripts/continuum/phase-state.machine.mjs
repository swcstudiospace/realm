// Vendored from the estate Graph Phase Continuum kernel (@continuum/kernel 1.0.0): the phase machine, transpiled.
// Loaded only by send.mjs. Vendored snapshot: no upstream integrity/version check exists, so before
// upgrading, diff this file against the upstream 1.1.0 machine (guards/transitions) and bump
// PHASE_MACHINE_VERSION in lockstep. Behaviour is pinned by the conformance vectors in mapping.test.mjs. The gated branch is unreachable via mapping.mjs (which never
// plans GATE events) but retained for upstream fidelity and snapshot replay.
import { assign, setup } from "xstate";
export const PHASE_MACHINE_VERSION = "1.1.0";
export const phaseStateMachine = setup({
  types: {
    context: {},
    events: {},
    input: {}
  },
  guards: {
    hasEvidence: ({ event }) => event.type === "LAND" && typeof event.evidenceRef === "string" && event.evidenceRef.length > 0,
    holdOriginIsGated: ({ context }) => context.holdOrigin === "gated",
    hasAt: ({ event }) => typeof event.at === "string" && event.at !== ""
  },
  actions: {
    recordActivate: assign(({ context, event }) => ({
      history: [
        ...context.history,
        { from: "proposed", to: "active", event: event.type, at: event.type === "ACTIVATE" ? event.at : "", ref: event.ref ?? "" }
      ]
    })),
    recordGate: assign(({ context, event }) => ({
      gateQuestion: event.type === "GATE" ? event.question : context.gateQuestion,
      history: [
        ...context.history,
        {
          from: "active",
          to: "gated",
          event: event.type,
          at: event.type === "GATE" ? event.at : "",
          ref: event.ref ?? "",
          ...(event.type === "GATE" ? { note: event.question } : {})
        }
      ]
    })),
    recordGateApprove: assign(({ context, event }) => ({
      gateQuestion: undefined,
      history: [
        ...context.history,
        {
          from: "gated",
          to: "active",
          event: event.type,
          at: event.type === "GATE_APPROVE" ? event.at : "",
          ref: event.ref ?? "",
          ...(event.type === "GATE_APPROVE" && event.note ? { note: event.note } : {})
        }
      ]
    })),
    recordGateReject: assign(({ context, event }) => ({
      holdReason: event.type === "GATE_REJECT" ? event.reason : context.holdReason,
      holdOrigin: "gated",
      gateQuestion: undefined,
      history: [
        ...context.history,
        {
          from: "gated",
          to: "held",
          event: event.type,
          at: event.type === "GATE_REJECT" ? event.at : "",
          origin: "gated",
          ref: event.ref ?? "",
          ...(event.type === "GATE_REJECT" ? { note: event.reason } : {})
        }
      ]
    })),
    recordLand: assign(({ context, event }) => ({
      evidenceRef: event.type === "LAND" ? event.evidenceRef : context.evidenceRef,
      history: [
        ...context.history,
        {
          from: "active",
          to: "landed",
          event: event.type,
          at: event.type === "LAND" ? event.at : "",
          ref: event.ref ?? "",
          ...(event.type === "LAND" ? { note: event.evidenceRef } : {})
        }
      ]
    })),
    recordHoldFromActive: assign(({ context, event }) => ({
      holdReason: event.type === "HOLD" || event.type === "BLOCK" ? event.reason : context.holdReason,
      holdOrigin: "active",
      history: [
        ...context.history,
        {
          from: "active",
          to: "held",
          event: event.type,
          at: event.type === "HOLD" || event.type === "BLOCK" ? event.at : "",
          origin: "active",
          ref: event.ref ?? "",
          ...((event.type === "HOLD" || event.type === "BLOCK") ? { note: event.reason } : {})
        }
      ]
    })),
    recordHoldFromGated: assign(({ context, event }) => ({
      holdReason: event.type === "HOLD" || event.type === "BLOCK" ? event.reason : context.holdReason,
      holdOrigin: "gated",
      history: [
        ...context.history,
        {
          from: "gated",
          to: "held",
          event: event.type,
          at: event.type === "HOLD" || event.type === "BLOCK" ? event.at : "",
          origin: "gated",
          ref: event.ref ?? "",
          ...((event.type === "HOLD" || event.type === "BLOCK") ? { note: event.reason } : {})
        }
      ]
    })),
    recordResumeToActive: assign(({ context, event }) => ({
      holdReason: undefined,
      holdOrigin: undefined,
      history: [
        ...context.history,
        {
          from: "held",
          to: "active",
          event: event.type,
          at: event.at,
          origin: context.holdOrigin ?? "active",
          ref: event.ref ?? "",
          ...(event.note ? { note: event.note } : {})
        }
      ]
    })),
    recordResumeToGated: assign(({ context, event }) => ({
      holdReason: undefined,
      holdOrigin: undefined,
      history: [
        ...context.history,
        {
          from: "held",
          to: "gated",
          event: event.type,
          at: event.at,
          origin: context.holdOrigin ?? "gated",
          ref: event.ref ?? "",
          ...(event.note ? { note: event.note } : {})
        }
      ]
    })),
    recordRepropose: assign(({ context, event }) => ({
      holdReason: undefined,
      holdOrigin: undefined,
      gateQuestion: undefined,
      history: [
        ...context.history,
        {
          from: "held",
          to: "proposed",
          event: event.type,
          at: event.type === "REPROPOSE" ? event.at : "",
          ref: event.ref ?? "",
          ...(event.type === "REPROPOSE" && event.note ? { note: event.note } : {})
        }
      ]
    }))
  }
}).createMachine({
  id: "continuum-phase",
  initial: "proposed",
  context: ({ input }) => ({
    nodeId: input.nodeId,
    title: input.title,
    owner: input.owner,
    history: []
  }),
  states: {
    proposed: {
      on: {
        ACTIVATE: { target: "active", guard: "hasAt", actions: "recordActivate" }
      }
    },
    active: {
      on: {
        GATE: { target: "gated", guard: "hasAt", actions: "recordGate" },
        LAND: { target: "landed", guard: ["hasEvidence", "hasAt"], actions: "recordLand" },
        HOLD: { target: "held", guard: "hasAt", actions: "recordHoldFromActive" },
        BLOCK: { target: "held", guard: "hasAt", actions: "recordHoldFromActive" }
      }
    },
    gated: {
      on: {
        GATE_APPROVE: { target: "active", guard: "hasAt", actions: "recordGateApprove" },
        GATE_REJECT: { target: "held", guard: "hasAt", actions: "recordGateReject" },
        HOLD: { target: "held", guard: "hasAt", actions: "recordHoldFromGated" },
        BLOCK: { target: "held", guard: "hasAt", actions: "recordHoldFromGated" }
      }
    },
    held: {
      on: {
        RESUME: [
          // hasAt: a RESUME without a timestamp records nothing (refused) instead of a
          // history row with at='' that replay/consumers cannot order or verify.
          { target: "gated", guard: ["holdOriginIsGated", "hasAt"], actions: "recordResumeToGated" },
          { target: "active", guard: "hasAt", actions: "recordResumeToActive" }
        ],
        REPROPOSE: { target: "proposed", guard: "hasAt", actions: "recordRepropose" }
      }
    },
    landed: {
      type: "final"
    }
  }
});
