// Isolation tiers (v19.0, FAB-01..03). Every helper here is pure: it reads no environment, no
// clock and no file system. The policy key isolation.tier is workspace (the default, today's
// pinned-root confinement) or standard (the air-gapped Dedicated Server's configured roots are
// admitted, public egress stays deny-all, and only the operator-configured loopback Substrate
// MCP bridge is a door). The schema fills the default at load; these readers apply the same
// default to hand-built Policy values (src/contract/validate.ts).
//
// The v15 Substrate bridge shape is mirrored as a plain { url, token? } value resolved by the
// entry edge (resolveSubstrateConfig in src/knowledge/substrate.ts); no module here reads
// process.env. A bridge whose URL is not an http(s) loopback URL without userinfo is not a
// door: the standard tier keeps its deny-all public egress and reports no bridge.

import type { EgressRule, IsolationPolicy, IsolationTier } from "../contract/validate.js";
import { makeRealmError } from "./errors.js";

// A policy literal, a validated policy or a hand-built object with only the isolation key.
export interface IsolationSource {
  readonly isolation?: Partial<IsolationPolicy> | undefined;
}

// The isolation key plus the policy roots the standard tier falls back to when standardRoots is empty.
export interface IsolationRootsSource extends IsolationSource {
  readonly workspaceRoots?: readonly string[] | undefined;
}

// The isolation key plus the policy egress list; standard tier never renders that list.
export interface IsolationEgressSource extends IsolationSource {
  readonly egressAllow?: readonly EgressRule[] | undefined;
}

// The operator-configured loopback Substrate MCP bridge. SubstrateConfig from
// src/knowledge/substrate.ts is assignable to this shape.
export interface IsolationBridgeConfig {
  readonly url: string;
  readonly token?: string | undefined;
}

// The one network door a standard-tier session may use: the exact loopback host and port of
// the configured Substrate MCP bridge. The token is deliberately absent from this value.
export interface IsolationBridgeEndpoint {
  readonly host: string;
  readonly port: number;
}

// The egress contract of a session. egressAllow is the list rendered into the sandbox network
// policy: the policy's rules for workspace tier, empty (deny-all, S-20) for standard tier.
// bridge is the standard tier's only allowed door, present only when a valid loopback bridge
// was configured by the operator.
export interface IsolationEgress {
  readonly tier: IsolationTier;
  readonly egressAllow: readonly EgressRule[];
  readonly bridge?: IsolationBridgeEndpoint;
}

// What status reports for a session's isolation: the tier in effect and the roots admitted.
export interface IsolationStatus {
  readonly tier: IsolationTier;
  readonly roots: readonly string[];
}

const DEFAULT_ISOLATION: IsolationPolicy = Object.freeze({
  tier: "workspace",
  standardRoots: Object.freeze([]),
});

// The isolation policy of a loaded or hand-built policy, with the schema defaults applied: an
// absent key is the workspace tier with no standard roots.
export function isolationPolicyOf(policy: IsolationSource): IsolationPolicy {
  const declared = policy.isolation;
  if (declared === undefined) {
    return DEFAULT_ISOLATION;
  }
  return {
    tier: declared.tier ?? "workspace",
    standardRoots: [...(declared.standardRoots ?? [])],
  };
}

// The roots a session of this policy admits. Workspace tier: only the session's pinned root.
// Standard tier: the configured standardRoots when policy names any; otherwise the policy
// workspaceRoots plus the pinned workspace root. The pinned root is added once, in order.
export function isolationRootsOf(policy: IsolationRootsSource, pinnedWorkspaceRoot: string): readonly string[] {
  const { tier, standardRoots } = isolationPolicyOf(policy);
  if (tier === "workspace") {
    return [pinnedWorkspaceRoot];
  }
  if (standardRoots.length > 0) {
    return [...standardRoots];
  }
  const roots = [...(policy.workspaceRoots ?? [])];
  if (!roots.includes(pinnedWorkspaceRoot)) {
    roots.push(pinnedWorkspaceRoot);
  }
  return roots;
}

// Refuses a request that would widen a workspace-tier policy to the standard tier: standard is
// only available when the policy itself sets isolation.tier standard (POLICY_DENIED otherwise).
// Narrowing a standard policy to workspace is allowed.
export function admitIsolationTier(policy: IsolationSource, requestedTier: IsolationTier): void {
  const { tier } = isolationPolicyOf(policy);
  if (requestedTier === "standard" && tier !== "standard") {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The loopback hosts a Substrate bridge URL may name, matching resolveSubstrateConfig's v15
// validation: anything else is not a bridge, so the token is never sent off this machine.
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = Object.freeze({
  "127.0.0.1": true,
  localhost: true,
  "::1": true,
  "[::1]": true,
});

function bridgeEndpointOf(bridge: IsolationBridgeConfig | undefined): IsolationBridgeEndpoint | undefined {
  if (bridge === undefined) {
    return undefined;
  }
  const raw = bridge.url.trim();
  if (raw === "") {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || LOOPBACK_HOSTS[parsed.hostname] !== true) {
    return undefined;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return { host: parsed.hostname, port };
}

// The egress contract of a session for its isolation tier. Workspace tier keeps the policy's
// egress rules unchanged. Standard tier is air-gapped: public egress is deny-all (the empty
// list), and the only door is the operator-configured loopback Substrate MCP bridge when its
// URL passes the v15 loopback rules; no bridge configured or an invalid URL denies all.
export function isolationEgressOf(
  policy: IsolationEgressSource,
  bridge?: IsolationBridgeConfig,
): IsolationEgress {
  const { tier } = isolationPolicyOf(policy);
  if (tier !== "standard") {
    return { tier, egressAllow: [...(policy.egressAllow ?? [])] };
  }
  const endpoint = bridgeEndpointOf(bridge);
  return {
    tier,
    egressAllow: [],
    ...(endpoint === undefined ? {} : { bridge: endpoint }),
  };
}

// The isolation status of a session: the tier in effect and the roots admitted. With a pinned
// workspace root the root list is the exact enforcement list; without one it is the policy's
// configured list for the tier (status replies pass the bound root, so the list is exact).
export function isolationStatusOf(policy: IsolationRootsSource, pinnedWorkspaceRoot?: string): IsolationStatus {
  const { tier, standardRoots } = isolationPolicyOf(policy);
  if (pinnedWorkspaceRoot !== undefined) {
    return { tier, roots: isolationRootsOf(policy, pinnedWorkspaceRoot) };
  }
  if (tier === "standard") {
    return { tier, roots: standardRoots.length > 0 ? [...standardRoots] : [...(policy.workspaceRoots ?? [])] };
  }
  return { tier, roots: [...(policy.workspaceRoots ?? [])] };
}
