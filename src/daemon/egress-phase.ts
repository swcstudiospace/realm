// The egress-phase control method (Realm 20, E10): read the confinement phase a session is in, or switch it to the next
// phase of the graph. The channel has already checked the frame (selection, optional phase id); this module only picks
// the session's PhaseEgressContracts (src/runtime/egress-contract.ts) and answers, with `appliedToSandbox` and `sandboxPhase`
// on every reply: whether the running sandbox's network policy is the phase in force's, or still the rules of the phase it was
// created in (a switch does not rewrite a running sandbox's policy; realm down and realm up render the phase in force). A
// session whose policy merged no confinement overlay has no contracts, and the request is refused with POLICY_DENIED: there is nothing to switch.

import { makeRealmError } from "../core/errors.js";
import type { RealmHandle } from "../realm/compose.js";
import { isRecord, type ControlId, type ControlReply } from "./channel.js";
import { refusalReply } from "./seams.js";

export function runEgressPhase(id: ControlId, handle: Pick<RealmHandle, "egress">, params: unknown): ControlReply {
  try {
    const { egress } = handle;
    if (egress === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    const phase = isRecord(params) ? params["phase"] : undefined;
    const view = typeof phase === "string" ? egress.switchTo(phase) : egress.current();
    return { id, result: { ...view, ...egress.sandboxState() } };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
