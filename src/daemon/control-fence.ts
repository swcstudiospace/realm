// The fence and the capability gate on the mutating control methods that are not `tool` frames (Realm 20, E5 and E10, FF-L-4,
// FF-C-3). A tool call is checked against the session's lease and its capability token before the dispatcher runs; the control
// methods egress-phase (a switch), snapshot-boundary and verify-clean change the session just as much and ran with neither, so a
// stale or second driver, or any process that could open the socket, could switch the leased session's egress phase, take
// boundary snapshots or run a clean room without ever holding the fencing token.
//
// Each guarded method stands for the tool it is equivalent to at the fence and at the gate (what the call can do, mapped by
// src/capability/admit.ts): a phase switch replaces the egress contract and a boundary snapshot writes the checkpoint tree, both
// destructive-tier capabilities; a clean room executes an argv. A frame may carry the optional members the `tool` frame carries:
//
//   fence  the fencing token of the session's lease holder. A session with a live lease admits the call only under the holder's
//          current token, as for a tool call; a session that was never leased (or whose lease expired) is unaffected.
//   token  a capability token. When the daemon has a capability gate the token is verified against the session and the stand-in
//          tool's capability (POLICY_DENIED otherwise, with the gate's own refusal audit line), and its verified principal is
//          written into the admission line. A frame without a token is the owner's own CLI call: it is not refused for lacking one
//          (the CLI holds no token), so a same-user process that can open the socket and presents no token is held only by the
//          fence. That residual is the control socket's trust boundary (user-only directory and socket), documented in
//          docs/leases.md.
//   bindingReceipt  a binding receipt (src/core/binding-receipt.ts), read only for a phase switch and only when the policy asks
//          for it (confinement.requireBindingReceipt): it must verify at the seam like every other phase seam, and its digest is
//          written into the admission line. Without the policy key the member is ignored.
//
// Every admitted call leaves one `control.<method>` audit line (a result line, as the lease reject lines are), carrying the
// verified principal when there is one. A line that cannot be written refuses the call (fail closed).

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import type { CapabilityGate, CapabilityPrincipal } from "../capability/gate.js";
import { makeRealmError } from "../core/errors.js";
import type { LeaseService } from "./lease-service.js";
import type { SwitchReceiptCheck } from "./switch-receipt.js";

// The control methods this module guards.
export type GuardedControlMethod = "egress-phase" | "snapshot-boundary" | "verify-clean" | "dataplane";

export interface ControlAdmissionDeps {
  readonly stateDir: string;
  readonly leases: Pick<LeaseService, "guard">;
  // Absent when capabilityTokens.mode is off: a token member is then ignored, as on the tool path.
  readonly gate: Pick<CapabilityGate, "check"> | undefined;
  // Present only when the policy asks (confinement.requireBindingReceipt, FF-C-3): a phase switch must then carry a `bindingReceipt`
  // member this check accepts (src/daemon/switch-receipt.ts), else it is refused POLICY_DENIED and the refusal is audited.
  readonly bindingReceipt?: SwitchReceiptCheck | undefined;
  // Test seam. Production writes the real audit chain.
  readonly audit?: (stateDir: string, entry: AuditEntryInput) => void;
}

export interface ControlAdmission {
  // Admits one call of a guarded method for a session, or throws the typed refusal (POLICY_DENIED for a token that does not
  // verify; LEASE_HELD, LEASE_STALE_TOKEN, SESSION_FENCED or LEASE_STORE_FAILED from the fence; AUDIT_WRITE_FAILED when the
  // admission line cannot be written). An egress-phase request with no phase only reads and is always admitted.
  admit(input: { readonly method: GuardedControlMethod; readonly sessionId: string; readonly params: unknown }): void;
}

// The tool a guarded method stands for. A fresh object per call: the gate and the fence read it and keep nothing.
function standInTool(method: GuardedControlMethod): Readonly<Record<string, object>> {
  switch (method) {
    case "egress-phase":
      return { rollback: {} };
    case "snapshot-boundary":
      return { checkpoint_create: {} };
    case "verify-clean":
      return { run_code: {} };
    // It steers a running command or declares one to run.
    case "dataplane":
      return { exec: {} };
  }
}

function attributionOf(principal: CapabilityPrincipal | undefined): Pick<AuditEntryInput, "host" | "kid" | "did"> {
  return principal === undefined
    ? {}
    : { host: principal.host, kid: principal.kid, ...(principal.did === undefined ? {} : { did: principal.did }) };
}

export function createControlAdmission(deps: ControlAdmissionDeps): ControlAdmission {
  const write = deps.audit ?? appendAudit;
  return {
    admit: ({ method, sessionId, params }) => {
      const frame: Readonly<Record<string, unknown>> =
        typeof params === "object" && params !== null && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
      if (method === "egress-phase" && typeof frame["phase"] !== "string") {
        return;
      }
      let principal: CapabilityPrincipal | undefined;
      const token = frame["token"];
      if (token !== undefined && deps.gate !== undefined) {
        const verdict = deps.gate.check({ tool: standInTool(method), token, sessionId });
        if (!verdict.ok) {
          throw makeRealmError("POLICY_DENIED");
        }
        principal = verdict.principal;
      }
      const fence = frame["fence"];
      deps.leases.guard({
        sessionId,
        tool: standInTool(method),
        fence: typeof fence === "number" ? fence : undefined,
        ...(principal === undefined ? {} : { principal }),
      });
      let receiptDigest: string | undefined;
      if (method === "egress-phase" && deps.bindingReceipt !== undefined) {
        receiptDigest = deps.bindingReceipt({ receipt: frame["bindingReceipt"], sessionId });
        if (receiptDigest === undefined) {
          write(deps.stateDir, { sessionId, tool: `control.${method}`, outcome: "POLICY_DENIED", phase: "result", path: `method:${method}`, ...attributionOf(principal) });
          throw makeRealmError("POLICY_DENIED");
        }
      }
      write(deps.stateDir, {
        sessionId,
        tool: `control.${method}`,
        outcome: "ok",
        phase: "result",
        path: `method:${method}`,
        ...(receiptDigest === undefined ? {} : { sha256: receiptDigest }),
        ...attributionOf(principal),
      });
    },
  };
}
