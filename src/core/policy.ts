// Policy loading, mode decision, and the exec gate (CORE-03, TOOL-02; D-21 to D-24).
//
// Layering (F-1, recorded in 02-02-SUMMARY.md): this module imports validation
// from src/contract/validate.ts. The contract module imports only core/errors and
// core/states, never this file, so the edge is one-way and no cycle exists.
//
// Nothing here executes a command. checkExecPolicy only decides.

import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  SchemaInvalidError,
  validate,
  type ExecParams,
  type Policy,
  type ValidationResult,
} from "../contract/validate.js";
import { breakGlassConfigOf } from "./break-glass.js";
import { directoryGrantCeilingOf } from "./directory-grants.js";
import { compileBrokerRegistry } from "./broker-registry.js";
import { assertTokenFilesOutsideRoots } from "./token-file-location.js";
import {
  confinementGraphDigest,
  isPathInside,
  parseConfinementGraph,
  parseConfinementOverlay,
  type ConfinementOverlay,
} from "./confinement-graph.js";
import { applyConfinementOverlay, inventoryDigest, inventoryOf } from "./confinement-derive.js";
import { parseParityInventory, type ParityInventory } from "./confinement-parity.js";
import { makeRealmError } from "./errors.js";
import type { State } from "./states.js";

// ---- Loader (D-21, D-22) ----------------------------------------------------

// Where the policy's mode came from: the file named it ("explicit"), the file is present but
// names none so the schema default applied ("default"), or there is no file ("no-file").
export type ModeSource = "explicit" | "default" | "no-file";

// A parsed policy and the source its mode was read from.
export interface LoadedPolicy {
  readonly policy: Policy;
  readonly modeSource: ModeSource;
}

// Loads the policy at an explicit caller-supplied path. A missing file yields the
// validated defaults (fail-closed, no roots, shell disabled). An unreadable file, or a
// policy file that resolves inside one of its own workspace roots, fails with
// POLICY_DENIED. Invalid content fails with SchemaInvalidError (SCHEMA_INVALID).
// Returns the plain Policy value; the validation wrapper's ok shape is not exposed.
export function loadPolicyFile(explicitPath: string): Policy {
  return loadPolicyFileDetailed(explicitPath).policy;
}

// As loadPolicyFile, and also reports where the mode came from. When the policy names a confinement overlay
// (confinement.overlayPath), the overlay is read, checked against the base and merged: the result can only be narrower
// than the file's own policy, and the file is never written (Realm 20, E4). A configured overlay that is missing,
// unreadable, malformed or that widens any grant fails the load closed.
export function loadPolicyFileDetailed(explicitPath: string): LoadedPolicy {
  const base = loadBasePolicyDetailed(explicitPath);
  const overlayPath = base.policy.confinement?.overlayPath;
  if (overlayPath === undefined) {
    return base;
  }
  const overlay = readConfinementOverlay(overlayPath, base.policy);
  const canonical = canonicalRoots(overlay, base.policy);
  assertOverlayBinding(overlay, base.policy, canonical.policy);
  const parity = readConfinementParity(base.policy);
  return { policy: applyConfinementOverlay(canonical.policy, canonical.overlay, parity), modeSource: base.modeSource };
}

// The policy exactly as the file states it, before any confinement overlay is merged. The confinement derivation and
// its doctor item compare against this value; every other caller wants loadPolicyFile.
export function loadBasePolicyFile(explicitPath: string): Policy {
  return loadBasePolicyDetailed(explicitPath).policy;
}

function loadBasePolicyDetailed(explicitPath: string): LoadedPolicy {
  const text = readPolicyText(explicitPath);
  if (text === undefined) {
    return { policy: unwrap(validate("policy", {})), modeSource: "no-file" };
  }
  const parsed = parseJson(text);
  const modeSource: ModeSource =
    typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "mode") ? "explicit" : "default";
  const policy = unwrap(validate("policy", parsed));
  assertAbsoluteRoots(policy);
  assertLeaseBounds(policy);
  assertPolicyOutsideRoots(explicitPath, policy);
  // The brokered capability registry (E9) is compiled here to refuse an invalid declaration at load, and to refuse a token
  // file the agent could read through a workspace root; the registry is rebuilt where the broker is composed.
  assertTokenFilesOutsideRoots(compileBrokerRegistry(policy), policy.workspaceRoots);
  // The break-glass ceiling (E20) is read here only to refuse an entry that is neither host:port nor an absolute path.
  breakGlassConfigOf(policy);
  // The directory-grant ceiling is read here only to refuse an out-of-bounds value at load.
  directoryGrantCeilingOf(policy);
  return { policy, modeSource };
}

// Reads the overlay file named by the policy. It must be an absolute path outside the workspace roots, like the policy
// file itself, so the agent cannot rewrite it. An absent file is POLICY_DENIED, not defaults: a configured overlay that
// cannot be read must not silently leave the confinement off. Invalid content is SCHEMA_INVALID.
function readConfinementOverlay(overlayPath: string, policy: Policy): ConfinementOverlay {
  return parseConfinementOverlay(readConfinementInput(overlayPath, policy));
}

// The text of a file a confinement key names (the overlay, the graph, the parity inventory): an absolute path outside the workspace
// roots, present and readable. Anything else is POLICY_DENIED, so a configured input that cannot be read never silently turns a check off.
function readConfinementInput(path: string, policy: Policy): string {
  if (!isAbsolute(path)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const text = readPolicyText(path);
  if (text === undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  assertPolicyOutsideRoots(path, policy);
  return text;
}

// The environment-parity inventory the policy names (confinement.parityPath), or undefined when it names none. A configured file that
// is missing, unreadable, malformed or whose digest does not recompute fails the load closed.
export function readConfinementParity(policy: Policy): ParityInventory | undefined {
  const parityPath = policy.confinement?.parityPath;
  return parityPath === undefined ? undefined : parseParityInventory(readConfinementInput(parityPath, policy));
}

// Binds an overlay to what it claims to be derived from: the grant inventory of the policy file as it reads now (an overlay derived
// against another policy proved nothing about this one), taken with its roots as written or as they resolve, and, when the policy
// names the graph (confinement.graphPath), that graph. A digest that does not match is POLICY_DENIED.
function assertOverlayBinding(overlay: ConfinementOverlay, base: Policy, canonicalBase: Policy): void {
  if (overlay.inventoryDigest !== inventoryDigest(inventoryOf(base)) && overlay.inventoryDigest !== inventoryDigest(inventoryOf(canonicalBase))) {
    throw makeRealmError("POLICY_DENIED");
  }
  const graphPath = base.confinement?.graphPath;
  if (graphPath !== undefined && confinementGraphDigest(parseConfinementGraph(readConfinementInput(graphPath, base))) !== overlay.graphDigest) {
    throw makeRealmError("POLICY_DENIED");
  }
}

function unwrap(result: ValidationResult<Policy>): Policy {
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

// Returns undefined for a missing file. Any other read failure is POLICY_DENIED:
// the policy cannot be verified, so it cannot be trusted to constrain anything.
function readPolicyText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw makeRealmError("POLICY_DENIED");
  }
}

function errnoCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser message can quote file content, so it is discarded.
    throw new SchemaInvalidError("policy file is not valid JSON");
  }
}

// F-3: the frozen schema does not express absoluteness, so the loader checks it
// after validation. The detail names the index, never the value.
function assertAbsoluteRoots(policy: Policy): void {
  for (const [index, root] of policy.workspaceRoots.entries()) {
    if (!isAbsolute(root)) {
      throw new SchemaInvalidError(`/workspaceRoots/${String(index)} must be an absolute path`);
    }
  }
}

// E5: the schema bounds each leases member alone; the cross-member order (a driver heartbeats faster than its lease expires,
// the wedge bound is not shorter than the lease, and a maximum lease life is not shorter than one ttl) is checked here. The detail names the rule, never a value.
function assertLeaseBounds(policy: Policy): void {
  const leases = policy.leases;
  if (leases !== undefined && !(leases.heartbeatMs < leases.ttlMs && leases.ttlMs <= leases.wedgeAfterMs)) {
    throw new SchemaInvalidError("/leases must satisfy heartbeatMs < ttlMs <= wedgeAfterMs");
  }
  if (leases?.maxLifeMs !== undefined && leases.maxLifeMs < leases.ttlMs) {
    throw new SchemaInvalidError("/leases must satisfy ttlMs <= maxLifeMs");
  }
}

// The workspace roots are realpath'd when a workspace is bound (src/fs/root.ts), so "the overlay can only narrow" is decided on
// the same canonical paths: a lexical /ws/proj that is a symlink to somewhere else is judged where it leads, and is then
// outside the base roots and refused as a widening. Every base root already exists (assertPolicyOutsideRoots canonicalises it
// before this runs); an overlay root that cannot be canonicalised is POLICY_DENIED, as a root that cannot be bound would be.
// The effective policy carries the canonical overlay roots, which is what the bind resolves to.
function canonicalRoots(overlay: ConfinementOverlay, policy: Policy): { readonly overlay: ConfinementOverlay; readonly policy: Policy } {
  return {
    overlay: { ...overlay, workspaceRoots: overlay.workspaceRoots.map(canonical) },
    policy: { ...policy, workspaceRoots: policy.workspaceRoots.map(canonical) },
  };
}

// D-22: the policy file must not reside inside any of its own workspace roots,
// because the agent can write there and could rewrite the policy. Both sides are
// canonicalized with realpath, so a symlink into a root counts as inside. A root
// that cannot be canonicalized is POLICY_DENIED.
function assertPolicyOutsideRoots(policyPath: string, policy: Policy): void {
  if (policy.workspaceRoots.length === 0) {
    return;
  }
  const policyReal = canonical(policyPath);
  for (const root of policy.workspaceRoots) {
    if (isPathInside(canonical(root), policyReal)) {
      throw makeRealmError("POLICY_DENIED");
    }
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}

// ---- Mode decision (D-23) ---------------------------------------------------

export type MutationDenyCode = "REALM_UNBOUND" | "REALM_STOPPING" | "REALM_NOT_ACTIVE";

// The outcome of one file mutation under the policy: allowed, allowed with a warning, or denied with its code.
export type MutationDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "allow-with-warning"; readonly warning: string }
  | { readonly decision: "deny"; readonly code: MutationDenyCode };

// Pure. The one mutation decision for file-mutating calls, in both policy modes. An active session
// allows a write.
// Under advisory policy (an explicit opt-in; the default is fail-closed) a write in any other
// non-active state proceeds with a warning.
export function decideMutation(policy: Policy, state: State): MutationDecision {
  if (state === "active") {
    return { decision: "allow" };
  }
  if (policy.mode === "advisory") {
    return {
      decision: "allow-with-warning",
      warning: `realm is ${state}; the write proceeds under advisory policy`,
    };
  }
  return { decision: "deny", code: denyCodeFor(state) };
}

function denyCodeFor(state: Exclude<State, "active">): MutationDenyCode {
  switch (state) {
    case "unbound":
      return "REALM_UNBOUND";
    case "stopping":
      return "REALM_STOPPING";
    case "connecting":
    case "error":
      return "REALM_NOT_ACTIVE";
  }
}

// ---- Exec gate (D-24) -------------------------------------------------------

// Accepts the argv form. The shell form throws SHELL_NOT_ALLOWED unless
// policy.shellEnabled is true. Runs only on input that has already passed
// validate("tools", ...). It decides and never spawns a process.
export function checkExecPolicy(policy: Policy, exec: ExecParams): void {
  if ("argv" in exec) {
    return;
  }
  if (!policy.shellEnabled) {
    throw makeRealmError("SHELL_NOT_ALLOWED");
  }
}
