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
// not restate it. The item also reports the credential broker (policy keys gitCredentials, default off, and brokers; Realm 20
// E9) as a sentence of the detail, and warns, never fails, when an enabled broker allows nothing, names a host that
// egressAllow does not cover at port 443, or names a token file it would refuse (checked by lstat, no byte read); it adds
// no check id. Read-only and manual-only: heal has no repair for this item and never edits
// the policy file (see CHECK_REPAIRS in heal.ts), so the fix text is an operator step. Details
// name only the required hosts, never a value read from the policy file. See
// docs/integration/tool-adoption-runbook.md.

import { existsSync } from "node:fs";
import type { BrokerCapabilityPolicy, EgressRule, GitCredentialsPolicy } from "../contract/validate.js";
import { compileBrokerRegistry, type BrokeredCapability } from "../core/broker-registry.js";
import { loadPolicyFileDetailed } from "../core/policy.js";
import { isTokenFileUnusable } from "../daemon/file-token-source.js";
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
type DevToolsReading =
  | { readonly present: false }
  | {
      readonly present: true;
      readonly egressAllow: readonly EgressRule[];
      readonly gitCredentials?: GitCredentialsPolicy;
      readonly brokers?: readonly BrokerCapabilityPolicy[];
      // How many file-token capabilities name a token file the broker would refuse (absent, a symlink, the wrong mode or
      // owner, oversize). Counted without reading a byte of any file; absent means not evaluated.
      readonly unusableTokenFiles?: number;
    };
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
  const unusableTokenFiles = compileBrokerRegistry(policy).filter(
    (capability) => capability.source.type === "file-token" && isTokenFileUnusable(capability.source.tokenFile),
  ).length;
  return {
    present: true,
    egressAllow: policy.egressAllow,
    ...(policy.gitCredentials === undefined ? {} : { gitCredentials: policy.gitCredentials }),
    ...(policy.brokers === undefined ? {} : { brokers: policy.brokers }),
    unusableTokenFiles,
  };
}

// The broker half of the item: the brokered capabilities of the registry (policy keys gitCredentials, default off, and
// brokers; src/core/broker-registry.ts). Counts only: no host, path, token file or other value read from the policy file is
// named. warn is set when an enabled broker cannot work as configured: a capability that allows nothing, a host egressAllow
// does not cover at port 443, or a token file the broker would refuse.
interface BrokerFinding {
  readonly note: string;
  readonly warn: boolean;
  readonly fix: string | null;
}

const BROKER_FIX_SUFFIX = "(heal never edits the policy file), then realm down and realm up.";

function brokerFinding(reading: Extract<DevToolsReading, { present: true }>): BrokerFinding {
  let registry: readonly BrokeredCapability[];
  try {
    registry = compileBrokerRegistry({
      ...(reading.gitCredentials === undefined ? {} : { gitCredentials: reading.gitCredentials }),
      ...(reading.brokers === undefined ? {} : { brokers: reading.brokers }),
    });
  } catch {
    return {
      note: "the brokered capabilities (policy gitCredentials and brokers) are invalid, so the broker answers nothing; the policy-file item names the fault",
      warn: true,
      fix: `correct the gitCredentials and brokers keys in the policy file yourself ${BROKER_FIX_SUFFIX}`,
    };
  }
  if (registry.length === 0) {
    return {
      note: "the credential broker is off (no enabled policy gitCredentials and no policy brokers entry), so git inside the realm has no credentials for private repositories and a push fails with no credentials; see docs/integration/tool-adoption-runbook.md, git push has no credentials",
      warn: false,
      fix: null,
    };
  }
  const empty = registry.filter((capability) => capability.hosts.length === 0 || capability.paths.length === 0).length;
  if (empty > 0) {
    return {
      note: `${String(empty)} brokered capability(ies) have an empty hosts or paths list, so the broker allows no request for them`,
      warn: true,
      fix: `list the allowed hosts and paths (owner/name for git credentials) of each capability in the policy file yourself ${BROKER_FIX_SUFFIX}`,
    };
  }
  const hosts = new Set(registry.flatMap((capability) => capability.hosts));
  const unreachable = [...hosts].filter((host) => !covers(reading.egressAllow, { host, port: 443 }));
  if (unreachable.length > 0) {
    return {
      note: `the broker allows ${String(unreachable.length)} host(s) that egressAllow does not cover at port 443, so the sandbox cannot reach them even with a credential`,
      warn: true,
      fix: `add the host at port 443 to egressAllow in the policy file yourself ${BROKER_FIX_SUFFIX}`,
    };
  }
  const unusable = reading.unusableTokenFiles ?? 0;
  if (unusable > 0) {
    return {
      note: `${String(unusable)} file-token capability(ies) name a token file the broker would refuse (absent, a symbolic link, not owned by the daemon's user, a mode other than 0600 or 0400, or over 4096 bytes)`,
      warn: true,
      fix: "fix the token file on the host (a regular file owned by the daemon's user, mode 0600 or 0400, one line, at most 4096 bytes); the broker reads it afresh at every request, so no restart is needed.",
    };
  }
  const kinds = [...new Set(registry.map((capability) => capability.source.type))].sort().join(", ");
  return {
    note: `the credential broker is on for ${String(registry.length)} capability(ies) (sources ${kinds}) across ${String(hosts.size)} host(s), resolved on the host at request time; doctor does not probe a git source, and the sandbox image must carry git-credential-realm (rebuild it if git reports the helper missing)`,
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
