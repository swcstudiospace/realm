// Host-context gate types (dual-host plan Step 3, n2 Unit U1, SPE-42375).
//
// The gate consumes the same credential-free verdict fields the capability
// gate (src/capability/gate.ts) and its log lines carry — host, kid,
// refusalClass — plus the session metadata host/session id. It never handles
// a token value: a ValidatedHostIdentity has no token, key or payload field,
// and logGateDecision (src/host-context/gate.ts) reads only the fields
// declared here, following the redactForLog allowlist rule
// (src/validate/redact.ts): a line names only host, session id, reason code,
// opt-in on/off and refusal class, so no token/key/payload value can reach a
// log line whether it is shaped like a known credential or not. The redactor
// itself is not imported here; the rule is followed, not reused, so this
// unit stays a leaf with no redaction dependency.
//
// The gate composes with the capability gate, never replaces or bypasses it:
// a `true` decision here says nothing about capability admission, and a
// consumer must still pass src/capability/gate.ts before any actuation.

import type { RefusalClass } from "../capability/token.js";

// A validated session host identity: the credential-free verdict fields of a
// capability verdict (host, kid, refusalClass — src/capability/token.ts,
// TokenPrincipal carries host + kid) plus the session metadata host
// (sessionId). `host` is a claim to be checked against the closed 22-host
// table (src/host/types.ts, HOST_IDS) at decision time: null or absent means
// the session is unlabelled. A host value outside that table is either an
// unknown host or a forged claim, depending on the opt-in; the gate decides.
// No member carries a token, key or payload value, by construction.
export interface ValidatedHostIdentity {
  readonly host?: string | null;
  readonly kid?: string;
  readonly sessionId?: string;
  readonly refusalClass?: RefusalClass;
}

// The gate's decision. `machineAllowed` is true only when a table host and
// the explicit opt-in are both present (n3 option (C)); every other outcome
// is machine-off. `reasonCode` names the machine-context state: "admitted"
// (allowed), "unlabelled" (no host label, or no opt-in label on a table
// host) or "unknown-host" (a host not in the closed table, with no opt-in to
// forge against). A forged host presented with the opt-in on is not a
// decision at all: it throws POLICY_DENIED (src/host-context/gate.ts).
export interface HostContextDecision {
  readonly machineAllowed: boolean;
  readonly reasonCode: "admitted" | "unlabelled" | "unknown-host";
}
