// The isolation-tier doctor item (v19.0, FAB-01..03). It reports the isolation tier in effect
// for the loaded policy: workspace (the default pinned-root confinement) or standard (the
// air-gapped Dedicated Server's configured roots, public egress deny-all, and the
// operator-configured loopback Substrate MCP bridge as the only door). The item passes for
// both tiers: the policy schema already validates the tier at load, and a policy that did not
// load is the policy-file item's fault. The detail names the tier only, never a policy path,
// root or other value read from the file (the validate.ts privacy rule). Read-only; heal has
// no repair for this item.

import type { Policy } from "../contract/validate.js";
import { isolationStatusOf } from "../core/isolation.js";

export interface IsolationCheckResult {
  readonly id: "isolation";
  readonly status: "pass" | "warn" | "fail";
  readonly detail: string;
  readonly fix: string | null;
}

const ID = "isolation" as const;

// Reports the tier in effect for the policy. WorkspaceRoots is part of the policy input so the
// standard tier's fallback root set is resolved by the same helper status uses; no path value
// reaches the detail.
export function isolationCheck(policy: Pick<Policy, "isolation" | "workspaceRoots">): IsolationCheckResult {
  const { tier } = isolationStatusOf(policy);
  if (tier === "standard") {
    return {
      id: ID,
      status: "pass",
      detail:
        "isolation tier standard: the configured server roots are admitted under air-gapped egress (public egress is deny-all; only the operator-configured loopback Substrate MCP bridge is a door)",
      fix: null,
    };
  }
  return {
    id: ID,
    status: "pass",
    detail: "isolation tier workspace (default): the session is confined to its pinned workspace root",
    fix: null,
  };
}
