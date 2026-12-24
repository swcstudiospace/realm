// The egress-phase control method (Realm 20, E10): read the confinement phase a session is in, or switch it to the next
// phase of the graph. The channel has already checked the frame (selection, optional phase id); this module only picks
// the session's PhaseEgressContracts (src/runtime/egress-contract.ts) and answers, with `appliedToSandbox` and `sandboxPhase`
// on every reply: whether the running sandbox's network policy is the phase in force's, or still the rules of the phase it was
// created in (a switch does not rewrite a running sandbox's policy; realm down and realm up render the phase in force). A
// session whose policy merged no confinement overlay has no contracts, and the request is refused with POLICY_DENIED: there is nothing to switch.

import { makeRealmError } from "../core/errors.js";
import type { RealmHandle } from "../realm/compose.js";
import type { PhaseEgressContracts } from "../runtime/egress-contract.js";
import type { PhaseScope } from "../runtime/phase-scope.js";
import { isRecord, type ControlId, type ControlReply } from "./channel.js";
import { refusalReply } from "./seams.js";

// The `scope` member of a reply: the limits the phase in force puts on the other dimensions (paths, tools, brokers). Absent when the phase
// scopes none of them, so a reply for an overlay without per-phase scopes is what it was before.
function scopeMember(egress: Pick<PhaseEgressContracts, "scope">): { readonly scope?: PhaseScope } {
  const scope = egress.scope();
  return Object.keys(scope).length === 0 ? {} : { scope };
}

export function runEgressPhase(id: ControlId, handle: Pick<RealmHandle, "egress">, params: unknown): ControlReply {
  try {
    const { egress } = handle;
    if (egress === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    const phase = isRecord(params) ? params["phase"] : undefined;
    const view = typeof phase === "string" ? egress.switchTo(phase) : egress.current();
    return { id, result: { ...view, ...egress.sandboxState(), ...scopeMember(egress) } };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}

// The `egressPhase` member of a status reply: the phase in force and what the running sandbox applies, so an operator sees a switch
// that has not reached the sandbox (and a phase that survived a restart) without a control call of its own. Empty for a session
// with no confinement overlay.
export function egressStatusFragment(
  egress: (Pick<PhaseEgressContracts, "current" | "sandboxState"> & { readonly scope?: PhaseEgressContracts["scope"] }) | undefined,
): {
  readonly egressPhase?: { readonly phase: string; readonly sandboxPhase: string | null; readonly appliedToSandbox: boolean; readonly scope?: PhaseScope };
} {
  if (egress === undefined) {
    return {};
  }
  const { sandboxPhase, appliedToSandbox } = egress.sandboxState();
  // The scope shows only when the phase in force scopes paths, tools or brokers (FF-C-5).
  const scope = egress.scope?.();
  return {
    egressPhase: {
      phase: egress.current().phase,
      sandboxPhase,
      appliedToSandbox,
      ...(scope === undefined || Object.keys(scope).length === 0 ? {} : { scope }),
    },
  };
}
