// Capability mapping and the per-host profile (CAPT-02, CAPT-04, D-32-09). Pure: this module reads the raw tool
// object and the policy and decides nothing about admission. The token is a gate in front of the unchanged
// dispatcher; it never grants what the policy refuses (D-32-07).

import type { CapabilityTokenPolicy, Policy } from "../contract/validate.js";
import type { HostId } from "../host/types.js";
import { TOKEN_CAPABILITIES, type TokenCapability } from "./token.js";
import { gitClassOf } from "../tools/git.js";

// What a call needs: a capability, nothing (status: a valid token for the session is enough), or the marker for a
// call the mapping does not know (a valid token is still required, and the dispatcher then refuses the call).
export type RequiredCapability = TokenCapability | "none" | "unmapped";

// The default for code that does not go through the schema: a hand-built Policy literal that omits capabilityTokens, and
// the doctor when no policy file is configured. For a validated policy the schema (src/core/policy.schema.json) is the
// source of the default; a test pins the two equal so they cannot drift (D34-1).
export const DEFAULT_CAPABILITY_POLICY: CapabilityTokenPolicy = Object.freeze({
  mode: "enforce",
  format: "rcap1",
  auth: "label",
  ttlSeconds: 3600,
  profiles: Object.freeze({}),
});

// The capability a raw tool object needs. Reads only the single own key of a plain object and, for exec, the shell
// member (as an own data property, so no getter runs). Validates nothing else and never throws.
export function requiredCapability(rawTool: unknown): RequiredCapability {
  if (typeof rawTool !== "object" || rawTool === null || Array.isArray(rawTool)) {
    return "unmapped";
  }
  const prototype: unknown = Object.getPrototypeOf(rawTool);
  if (prototype !== Object.prototype && prototype !== null) {
    return "unmapped";
  }
  const names = Object.keys(rawTool);
  const name = names[0];
  if (names.length !== 1 || name === undefined) {
    return "unmapped";
  }
  switch (name) {
    case "read":
    case "kb_search":
      return "fs.read";
    case "list":
      return "fs.list";
    case "skills_list":
    case "skills_read":
    case "lessons_search":
    case "lessons_read":
      return "knowledge.read";
    case "write":
      return "fs.write";
    case "edit":
      return "fs.write";
    case "checkpoint_create":
    case "checkpoint_restore":
    case "rollback":
      return "fs.destructive";
    case "heal":
      return "realm.heal";
    case "checkpoint_list":
      return "fs.list";
    case "retry":
      return "daemon.attach";
    case "status":
      return "none";
    case "run_code":
      return "exec.argv";
    case "exec":
      return execCapability(Reflect.getOwnPropertyDescriptor(rawTool, name)?.value);
    case "git":
      return gitCapability(Reflect.getOwnPropertyDescriptor(rawTool, name)?.value);
    default:
      return "unmapped";
  }
}

// The git tool's capability follows its op (P-SPE-26, ruling B), read from the params the same
// way as the exec shell form: the op class comes from the tool's own mapping (gitClassOf) —
// reads take fs.read, branch_list fs.list, local writes fs.write, and network ops
// fs.destructive (the highest tier: egress plus mutation). An op the mapping does not know
// classifies as network, so an unrecognised shape never maps low.
function gitCapability(params: unknown): TokenCapability {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return "fs.destructive";
  }
  const op: unknown = Reflect.getOwnPropertyDescriptor(params, "op")?.value;
  if (op === "branch_list") {
    return "fs.list";
  }
  switch (gitClassOf(typeof op === "string" ? op : "")) {
    case "read":
      return "fs.read";
    case "write":
      return "fs.write";
    case "network":
      return "fs.destructive";
  }
}

// The shell form is exactly shell equal to the boolean true; anything else, a malformed exec included, is argv.
function execCapability(params: unknown): TokenCapability {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return "exec.argv";
  }
  const shell: unknown = Reflect.getOwnPropertyDescriptor(params, "shell")?.value;
  return shell === true ? "exec.shell" : "exec.argv";
}

// The policy's capabilityTokens, or the default (mode enforce, ttlSeconds 3600, no profiles). The only reader of the
// member: a validated policy always has it, a hand-built literal may not.
export function capabilityPolicyOf(policy: Policy): CapabilityTokenPolicy {
  return policy.capabilityTokens ?? DEFAULT_CAPABILITY_POLICY;
}

// The sorted capabilities a host's token carries: the configured list, all nine when the host has no entry, none
// when its entry is empty. A confinement overlay's ceiling (set only by the overlay merge) narrows every list; it
// never adds a capability.
export function profileFor(policy: Policy, host: HostId): readonly TokenCapability[] {
  const { profiles, ceiling } = capabilityPolicyOf(policy);
  const profile = profiles[host];
  // The schema admits only the nine names, so narrowing the configured list through the known set drops nothing.
  const granted = profile === undefined ? TOKEN_CAPABILITIES : TOKEN_CAPABILITIES.filter((known) => profile.includes(known)).sort();
  return ceiling === undefined ? granted : granted.filter((known) => ceiling.includes(known));
}
