// The validated host-context gate (dual-host plan Step 3, n2 Unit U1,
// SPE-42375): the q1 gate as a standalone unit, machine-off by default.
//
// Decision rule (n3 option (C): the q1 identity pass AND the explicit opt-in
// `1` are both required before any machine reference):
//   - opt-in parsing follows the fd173ef pattern (pluginEnabledOf,
//     src/omp/extension.ts): only "1" opts in; unset, empty and "0" opt out;
//     any other non-empty value is a bad setting and fails closed with
//     SCHEMA_INVALID, before any identity check.
//   - an unlabelled identity (no host) is machineAllowed false with
//     reasonCode "unlabelled", with or without the opt-in.
//   - a host outside the closed 22-host table (src/host/types.ts, HOST_IDS,
//     imported here — the id list is not copied) presented with the opt-in
//     on is a forged claim: POLICY_DENIED, never SCHEMA_INVALID, and no
//     actuation is reachable from this module (it exports no start/attach
//     surface). With the opt-in off the same host is simply unknown:
//     machineAllowed false with reasonCode "unknown-host".
//   - a table host with the opt-in on is machineAllowed true, reasonCode
//     "admitted"; a table host with the opt-in off is machine-off, reported
//     as "unlabelled" (the machine context carries no opt-in label).
//
// This composes with the capability gate (src/capability/gate.ts,
// src/capability/admit.ts): it reads the same credential-free verdict fields
// (host, kid, refusalClass; session metadata sessionId) and never replaces
// or bypasses that gate, and it never handles token values — the identity
// type has no token/key/payload member, and logGateDecision reads only the
// allowlisted fields, following the redactForLog rule
// (src/validate/redact.ts) without importing the redactor. The opt-in is an
// argument, never process.env: this module reads no environment.
//
// Pure: no async, no I/O. logGateDecision returns the single line it emits
// to the optional sink, so a caller can capture or forward it.

import { makeRealmError } from "../core/errors.js";
import { HOST_IDS } from "../host/types.js";
import type { HostContextDecision, ValidatedHostIdentity } from "./types.js";

export type { HostContextDecision, ValidatedHostIdentity } from "./types.js";

// The fd173ef opt-in parse (pluginEnabledOf, src/omp/extension.ts): only an
// explicit "1" opts in; unset, empty and "0" leave it off; any other
// non-empty value fails the caller closed with SCHEMA_INVALID.
function optInEnabledOf(optIn: string | undefined): boolean {
  if (optIn === "1") {
    return true;
  }
  if (optIn === undefined || optIn === "" || optIn === "0") {
    return false;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The claimed host, or undefined when the session is unlabelled. An empty
// string carries no label and is unlabelled too.
function hostOf(identity: ValidatedHostIdentity | null | undefined): string | undefined {
  const host = identity?.host;
  return host === null || host === undefined || host === "" ? undefined : host;
}

function isTableHost(host: string): boolean {
  return (HOST_IDS as readonly string[]).includes(host);
}

// The machine gate: a validated host identity in the closed table AND the
// explicit opt-in, or machine-off. Throws SCHEMA_INVALID on an invalid
// opt-in and POLICY_DENIED on a forged (outside-table) host presented with
// the opt-in on; every other refusal is a machineAllowed false decision.
export function decideMachineAllowed(
  identity: ValidatedHostIdentity | null | undefined,
  optIn: string | undefined,
): HostContextDecision {
  const optedIn = optInEnabledOf(optIn);
  const host = hostOf(identity);
  if (!optedIn) {
    // Machine-off without an opt-in, whatever the identity claims: a host
    // outside the table is unknown, everything else carries no machine
    // label. No claim is validated, so nothing here can forge an admission.
    if (host !== undefined && !isTableHost(host)) {
      return { machineAllowed: false, reasonCode: "unknown-host" };
    }
    return { machineAllowed: false, reasonCode: "unlabelled" };
  }
  if (host === undefined) {
    return { machineAllowed: false, reasonCode: "unlabelled" };
  }
  if (!isTableHost(host)) {
    // A host id outside the closed table, presented as validated with the
    // opt-in on: a forged claim. Policy denies it; the schema was fine.
    throw makeRealmError("POLICY_DENIED");
  }
  return { machineAllowed: true, reasonCode: "admitted" };
}

// One allowlisted scalar for a log line, following the redactForLog rule
// (src/validate/redact.ts): a non-empty value as a single-line scalar, or
// "unknown" when absent. Whitespace runs flatten to one space so a value
// cannot forge a second log line.
function scalarOf(value: unknown): string {
  if (typeof value !== "string") {
    return "unknown";
  }
  const flattened = value.replace(/\s+/g, " ").trim();
  return flattened === "" ? "unknown" : flattened;
}

// Emits the one gate decision line: host, session id, reason code, opt-in
// on/off and refusal class — the redactForLog allowlist rule
// (src/validate/redact.ts, the privacy rule at
// src/capability/gate.ts:7-8), so no token, key or payload value can reach
// the line; only the five named fields are read, and any other member of
// the identity (even a smuggled one) is never touched. Calls the sink once
// when one is given and returns the line either way.
export function logGateDecision(
  identity: ValidatedHostIdentity | null | undefined,
  decision: HostContextDecision,
  optIn: string | undefined,
  log?: (line: string) => void,
): string {
  const line =
    `host=${scalarOf(identity?.host)} sessionId=${scalarOf(identity?.sessionId)} ` +
    `reason=${decision.reasonCode} optIn=${optIn === "1" ? "on" : "off"} ` +
    `refusalClass=${scalarOf(identity?.refusalClass)}`;
  log?.(line);
  return line;
}
