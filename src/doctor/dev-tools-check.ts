// The dev-tools doctor item (Phase 99), appended last, after workspace-traversable. Inside the
// realm, git and pnpm need two things the host cannot fully prove: the tools baked into the
// sandbox image (git, pnpm, curl, jq, ripgrep, openssh-client; pnpm pinned through corepack's
// offline cache), and egress permission for pnpm's first installs and fetches. The image tools
// cannot be probed host-side: the host knows only the digest-pinned image reference in
// config.json, not its contents, so this item evaluates the half the host can prove — the policy
// template state, namely whether egressAllow covers registry.npmjs.org:443 and github.com:443
// (the HITL 2026-12-14 template defaults realm init now writes) — and its pass detail names the
// image requirement instead of claiming the tools are present. A missing rule warns rather than
// fails: existing installs predate the template change, and warn is the legacy shape (as on
// policy-file absent and workspace-traversable unbound). An unreadable or invalid policy warns
// that it was not evaluated; the policy-file item already fails that fault, so this item does
// not restate it. Read-only and manual-only: heal has no repair for this item and never edits
// the policy file (see CHECK_REPAIRS in heal.ts), so the fix text is an operator step. Details
// name only the required hosts, never a value read from the policy file. See
// docs/integration/tool-adoption-runbook.md.

import { existsSync } from "node:fs";
import type { EgressRule } from "../contract/validate.js";
import { loadPolicyFileDetailed } from "../core/policy.js";
import type { CheckResult } from "./checks.js";

const ID = "dev-tools" as const;

// The two destinations in-sandbox development needs (Phase 99, HITL 2026-12-14): the npm
// registry for pnpm installs and github.com for git fetches. Both are exact DNS hostnames of at
// least two labels at port 443, so each satisfies validateEgressAllow (src/runtime/egress.ts);
// egress rules admit no wildcard or IPv6 form, and this item matches exact hosts only,
// case-insensitively, as the supervisor resolves them. realm init writes this same pair in its
// policy template (src/cli/init.ts); the init and doctor tests pin both to these literals.
const REQUIRED_EGRESS: readonly EgressRule[] = [
  { host: "registry.npmjs.org", port: 443 },
  { host: "github.com", port: 443 },
];

const IMAGE_REQUIREMENT =
  "the dev tools themselves (git, pnpm, curl, jq, ripgrep) are baked into the sandbox image and cannot be probed host-side, so an image built before they were baked in still reports the tool missing inside the realm: rebuild the image (npm run build:image), re-pin its digest in config.json image, then realm down and realm up";
const MANUAL_EGRESS_FIX =
  "add the missing egressAllow host:port rules to the policy file yourself (heal never edits the policy file), then realm down and realm up; and " +
  IMAGE_REQUIREMENT +
  ".";

// What the probe reports: present false when no policy file is configured or none exists at the
// configured path (an existing install that predates the template), otherwise the validated
// egressAllow the policy loader returns (the schema default [] when the file names none).
export type DevToolsReading =
  | { readonly present: false }
  | { readonly present: true; readonly egressAllow: readonly EgressRule[] };
export type DevToolsProbe = () => DevToolsReading;

export interface DevToolsCheckOptions {
  // The configured policy path the default probe loads. Absent, or pointing at no file, the
  // item warns that dev-tools egress was not evaluated.
  readonly policyPath?: string;
  // Test seam, as the other appended checks take: inject a reading so no policy file is read.
  readonly probe?: DevToolsProbe;
}

function defaultReading(policyPath: string | undefined): DevToolsReading {
  if (policyPath === undefined || !existsSync(policyPath)) {
    return { present: false };
  }
  return { present: true, egressAllow: loadPolicyFileDetailed(policyPath).policy.egressAllow };
}

function covers(rules: readonly EgressRule[], required: EgressRule): boolean {
  const host = required.host.toLowerCase();
  return rules.some((rule) => rule.host.toLowerCase() === host && rule.port === required.port);
}

export function devToolsCheck(options: DevToolsCheckOptions): CheckResult {
  const probe = options.probe ?? ((): DevToolsReading => defaultReading(options.policyPath));
  let reading: DevToolsReading;
  try {
    reading = probe();
  } catch {
    return {
      id: ID,
      status: "warn",
      detail:
        "dev-tools egress was not evaluated: the policy file cannot be loaded on this run (the policy-file item names the fault)",
      fix: "Correct the policy file as the policy-file item directs, then rerun doctor.",
    };
  }
  if (!reading.present) {
    return {
      id: ID,
      status: "warn",
      detail:
        "no policy file is configured (or none exists at the configured path), so dev-tools egress was not evaluated; existing installs keep their policy, and policy templates written by realm init now allow registry.npmjs.org:443 and github.com:443",
      fix: MANUAL_EGRESS_FIX,
    };
  }
  const missing = REQUIRED_EGRESS.filter((required) => !covers(reading.egressAllow, required));
  if (missing.length === 0) {
    return {
      id: ID,
      status: "pass",
      detail: `policy egressAllow covers registry.npmjs.org:443 and github.com:443 for in-sandbox dev tools, so pnpm installs and git fetches can leave the realm; ${IMAGE_REQUIREMENT}`,
      fix: null,
    };
  }
  const missingText = missing.map((rule) => `${rule.host}:${String(rule.port)}`).join(", ");
  return {
    id: ID,
    status: "warn",
    detail: `policy egressAllow does not cover ${missingText}, so in-sandbox pnpm installs or git fetches to it fail with EACCES until the realm is restarted under a policy that allows it`,
    fix: MANUAL_EGRESS_FIX,
  };
}
