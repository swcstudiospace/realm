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
// not restate it. The item also reports the git credential broker (policy key gitCredentials, default off) as a
// sentence of the detail, and warns, never fails, when an enabled broker allows nothing or names a host that
// egressAllow does not cover at port 443; it adds no check id. Read-only and manual-only: heal has no repair for this item and never edits
// the policy file (see CHECK_REPAIRS in heal.ts), so the fix text is an operator step. Details
// name only the required hosts, never a value read from the policy file. See
// docs/integration/tool-adoption-runbook.md.

import { existsSync } from "node:fs";
import type { EgressRule, GitCredentialsPolicy } from "../contract/validate.js";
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
  | { readonly present: true; readonly egressAllow: readonly EgressRule[]; readonly gitCredentials?: GitCredentialsPolicy };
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
  const policy = loadPolicyFileDetailed(policyPath).policy;
  return {
    present: true,
    egressAllow: policy.egressAllow,
    ...(policy.gitCredentials === undefined ? {} : { gitCredentials: policy.gitCredentials }),
  };
}

// The git credential broker half of the item (policy key gitCredentials, default off). Counts only: no host, repository or
// other value read from the policy file is named. warn is set when an enabled broker cannot work as configured.
interface BrokerFinding {
  readonly note: string;
  readonly warn: boolean;
  readonly fix: string | null;
}

function brokerFinding(reading: Extract<DevToolsReading, { present: true }>): BrokerFinding {
  const broker = reading.gitCredentials;
  if (broker === undefined || !broker.enabled) {
    return {
      note: "the git credential broker is off (policy gitCredentials.enabled), so git inside the realm has no credentials for private repositories and a push fails with no credentials; see docs/integration/tool-adoption-runbook.md, git push has no credentials",
      warn: false,
      fix: null,
    };
  }
  if (broker.hosts.length === 0 || broker.repos.length === 0) {
    return {
      note: "policy gitCredentials is enabled but its hosts or repos list is empty, so the broker allows no request",
      warn: true,
      fix: "list the allowed hosts and repositories (owner/name) under gitCredentials in the policy file yourself (heal never edits the policy file), then realm down and realm up.",
    };
  }
  const unreachable = broker.hosts.filter((host) => !covers(reading.egressAllow, { host, port: 443 }));
  if (unreachable.length > 0) {
    return {
      note: `policy gitCredentials allows ${String(unreachable.length)} host(s) that egressAllow does not cover at port 443, so git cannot reach them even with a credential`,
      warn: true,
      fix: "add the host at port 443 to egressAllow in the policy file yourself (heal never edits the policy file), then realm down and realm up.",
    };
  }
  return {
    note: `the git credential broker is on for ${String(broker.hosts.length)} host(s) and ${String(broker.repos.length)} repository(ies), resolved on the host from source ${broker.source} at request time; doctor does not probe that source, and the sandbox image must carry git-credential-realm (rebuild it if git reports the helper missing)`,
    warn: false,
    fix: null,
  };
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
  const broker = brokerFinding(reading);
  if (missing.length === 0) {
    return {
      id: ID,
      status: broker.warn ? "warn" : "pass",
      detail: `policy egressAllow covers registry.npmjs.org:443 and github.com:443 for in-sandbox dev tools, so pnpm installs and git fetches can leave the realm; ${IMAGE_REQUIREMENT}; ${broker.note}`,
      fix: broker.fix,
    };
  }
  const missingText = missing.map((rule) => `${rule.host}:${String(rule.port)}`).join(", ");
  return {
    id: ID,
    status: "warn",
    detail: `policy egressAllow does not cover ${missingText}, so in-sandbox pnpm installs or git fetches to it fail with EACCES until the realm is restarted under a policy that allows it; ${broker.note}`,
    fix: MANUAL_EGRESS_FIX,
  };
}
