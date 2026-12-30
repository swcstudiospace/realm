// Self-healing loop (Phase 94, V15-HEAL): diagnose with the doctor checks, apply the typed
// repair registered for each failing check id, then re-diagnose, at most MAX_HEAL_ATTEMPTS
// repair rounds. Every repair is an existing typed seam: the doctor's pinned 0700 subset
// (applySafeFixes), pinned provisioning of the configured private roots (provisionPrivateRoots),
// the pinned one-bit workspace repair (makeWorkspaceRootTraversable: other-execute on the bound
// root only, never recursive, never an ownership change, and only on a root the policy and the configured workspaceRoot
// admit), and the daemon ensure/restart and workspace attach seams the caller injects. Heal improvises
// no shell repair, starts no gateway or driver (no configured seam exists here, so those checks
// stay in the remaining-failure report with the doctor's manual fix text), and never changes the
// policy file or its mode: policy-file has no repair. A repair that the pinned helpers refuse
// (for example a symlinked target) is reported as refused with its fixed detail, never retried
// past the bound and never worked around.
//
// Healthy means no check and no pre-diagnosis finding still fails after the last diagnosis.
// Warnings do not make a realm unhealthy, except the stopped-daemon shape: a control-channel
// warning, or an agentos warning while control-channel does not pass, also enters the repair
// registry. Heal wires no agentos probe, so agentos alone warns with a daemon up too.
//
// The adoption findings (Phase 98 evidence) are heal pre-diagnosis entries, not doctor checks:
// the doctor's registered list is a costly change (D-44) and these need a workspace the doctor
// may not have. workspace-binding: the requested workspace has no session record, repaired by
// one bounded attach (the daemon's up refuses a workspace the policy roots do not admit, and
// that refusal is reported, never bypassed). attach-refusal: a session in an error/crash-loop
// state, repaired by one restart seam call per round. binding-claims: stale binding locks,
// repaired only by the injected reap seam, which must reap provably-dead claims only. When a
// workspace stays unbound, the report says the guard is not containment for that surface: an
// SDK or subagent surface with no session/guard link is not healable and is never claimed healed.

import { realpathSync } from "node:fs";
import { RealmError } from "../core/errors.js";
import { loadPolicyFile } from "../core/policy.js";
import { bindWorkspaceUnderPolicy } from "../fs/root.js";
import { runtimeRootsOf, type RuntimeConfig } from "../runtime/config.js";
import type { EnvironmentLike } from "../session/paths.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { readWorkspaceEntry } from "../session/workspace-registry.js";
import { runChecks as defaultRunChecks, type CheckId, type CheckResult, type DoctorOptions } from "./checks.js";
import { applySafeFixes, FixRefusal, makeWorkspaceRootTraversable, provisionPrivateRoots, type FixAction } from "./fix.js";

const MAX_HEAL_ATTEMPTS = 3;

export type HealFindingId = "workspace-binding" | "attach-refusal" | "binding-claims";

export interface HealFinding {
  readonly id: HealFindingId;
  readonly status: "pass" | "fail";
  // Fixed text or a catalogue code, never a value read from a file.
  readonly detail: string;
}

export type HealActionOutcome = "applied" | "would-apply" | "refused" | "unsupported";

export interface HealActionRecord {
  // A doctor check id, or a pre-diagnosis finding id.
  readonly check: string;
  readonly action: string;
  readonly outcome: HealActionOutcome;
  // The refusal detail, a catalogue code, or the manual step for an unsupported repair.
  readonly detail?: string;
}

export interface HealReport {
  readonly attempts: number;
  readonly actions: readonly HealActionRecord[];
  // The still-failing check and finding ids of the last diagnosis, in report order.
  readonly remaining: readonly string[];
  readonly healthy: boolean;
  readonly preDiagnosis: readonly HealFinding[];
  readonly notices: readonly string[];
}

export interface HealOptions {
  readonly stateDir: string;
  readonly policyPath?: string;
  readonly env: EnvironmentLike;
  readonly runtimeConfig?: RuntimeConfig;
  // The workspace the heal is for. Absent, the configured workspaceRoot is the protected
  // location and no workspace-binding finding is diagnosed.
  readonly workspace?: string;
  readonly home?: string;
  readonly dryRun?: boolean;
  // Diagnose seam. Defaults to the doctor's runChecks over the options above.
  readonly runChecks?: (options: DoctorOptions) => Promise<readonly CheckResult[]>;
  // The 0700 subset seam. Defaults to applySafeFixes over stateDir.
  readonly applyFixes?: (dryRun: boolean) => readonly FixAction[];
  // The private-roots seam. Defaults to provisionPrivateRoots over the runtime roots
  // (secretRoot and sandboxStateRoot only; never the workspace).
  readonly provisionRoots?: (dryRun: boolean) => readonly FixAction[];
  // The workspace-traversable seam (Phase 98). Defaults to makeWorkspaceRootTraversable over the
  // bound root (the requested workspace, else the configured workspaceRoot): other-execute on
  // that one directory only. With no bound root and no seam, the repair is unsupported.
  readonly makeWorkspaceTraversable?: (dryRun: boolean) => readonly FixAction[];
  // Daemon seams (daemon/ensure.ts in production, wired by the caller). Absent, a
  // control-channel or agentos repair is unsupported and stays in the report.
  readonly ensureDaemon?: () => Promise<void>;
  readonly restartDaemon?: () => Promise<void>;
  // Adoption seams. attachWorkspace runs one bounded up for the requested workspace;
  // restartSession re-ups one error/crash-loop session; reapStaleClaims reaps only
  // provably-dead binding claims. Absent, the finding's repair is unsupported.
  readonly attachWorkspace?: () => Promise<void>;
  readonly restartSession?: () => Promise<void>;
  readonly reapStaleClaims?: () => Promise<void>;
  // Pre-diagnosis seam. Defaults to the workspace-binding detector over the session
  // registry when a workspace is named; a caller may add attach-refusal and
  // binding-claims detectors from its own session and claim state.
  readonly preDiagnose?: () => Promise<readonly HealFinding[]>;
}

const GUARD_NOTICE =
  "guard not containment for this surface: the workspace has no session/guard link, so this surface is not healable and is not claimed healed";
const POLICY_NOTICE = "heal never changes the policy file or its mode";

type Repair =
  | { readonly kind: "safe-fixes" }
  | { readonly kind: "provision-roots" }
  | { readonly kind: "ensure-daemon" }
  | { readonly kind: "attach-workspace" }
  | { readonly kind: "restart-session" }
  | { readonly kind: "workspace-traversable" }
  | { readonly kind: "reap-stale-claims" };

// dev-tools (Phase 99) is intentionally absent: it is a warn whose only repair would edit the
// policy file egressAllow, and heal never edits the policy file; its fix text stays manual. session-leases (Realm 20 E5) is
// intentionally absent too: an overdue lease is the wedge detector's to fence and reap, and an unreadable lease record carries the
// fencing counter, so no typed seam may rewrite or delete it.
const CHECK_REPAIRS: Readonly<Partial<Record<CheckId, Repair>>> = {
  "state-dir": { kind: "safe-fixes" },
  "session-store": { kind: "safe-fixes" },
  "runtime-roots": { kind: "provision-roots" },
  "control-channel": { kind: "ensure-daemon" },
  agentos: { kind: "ensure-daemon" },
  "workspace-traversable": { kind: "workspace-traversable" },
};

const FINDING_REPAIRS: Readonly<Record<HealFindingId, Repair>> = {
  "workspace-binding": { kind: "attach-workspace" },
  "attach-refusal": { kind: "restart-session" },
  "binding-claims": { kind: "reap-stale-claims" },
};

// The default workspace-binding detector: the session id is derived from the workspace's
// realpath, and the registry entry for it either exists (bound) or does not. A workspace
// that cannot be read, or a registry entry that refuses to parse, fails the finding with
// the catalogue code, so the attach repair's own refusal is what the report carries.
export function workspaceBindingFinding(stateDir: string, workspace: string): HealFinding {
  try {
    const entry = readWorkspaceEntry(stateDir, sessionIdOfWorkspace(realpathSync(workspace)));
    return entry === null
      ? { id: "workspace-binding", status: "fail", detail: "no session record for the workspace" }
      : { id: "workspace-binding", status: "pass", detail: "session record present" };
  } catch (error: unknown) {
    return {
      id: "workspace-binding",
      status: "fail",
      detail: error instanceof RealmError ? error.code : "SCHEMA_INVALID",
    };
  }
}

interface Diagnosis {
  readonly checks: readonly CheckResult[];
  readonly findings: readonly HealFinding[];
}

// The checks a round repairs: every failure, plus the stopped-daemon warnings.
function repairableChecks(checks: readonly CheckResult[]): readonly CheckResult[] {
  // Without an agentos probe agentos warns with a daemon up too: its warning counts only while control-channel does not pass.
  const daemonAnswers = checks.some((check) => check.id === "control-channel" && check.status === "pass");
  return checks.filter(
    (check) =>
      check.status === "fail" ||
      (check.status === "warn" && (check.id === "control-channel" || (check.id === "agentos" && !daemonAnswers))),
  );
}

function failingIds(diagnosis: Diagnosis): readonly string[] {
  return [
    ...repairableChecks(diagnosis.checks).map((check) => check.id),
    ...diagnosis.findings.filter((finding) => finding.status === "fail").map((finding) => finding.id),
  ];
}

export async function runHeal(options: HealOptions): Promise<HealReport> {
  // policyPath and runtimeConfig arrive together from every production caller: a split
  // leaves provision-roots with no roots to provision and the workspace guard on "".
  if ((options.policyPath === undefined) !== (options.runtimeConfig === undefined)) {
    throw new RealmError("SCHEMA_INVALID");
  }
  const dryRun = options.dryRun ?? false;
  const workspace = options.workspace ?? options.runtimeConfig?.workspaceRoot ?? "";
  const locations = { home: options.home ?? options.env["HOME"] ?? "", workspace };
  const diagnoseChecks = options.runChecks ?? defaultRunChecks;
  const doctorOptions: DoctorOptions = {
    stateDir: options.stateDir,
    env: options.env,
    ...(options.policyPath === undefined ? {} : { policyPath: options.policyPath }),
    ...(options.runtimeConfig === undefined ? {} : { runtimeConfig: options.runtimeConfig }),
    // Diagnose traversability of the root this heal would repair, not only the configured one.
    ...(workspace === "" ? {} : { workspace }),
  };
  const preDiagnose =
    options.preDiagnose ??
    ((): Promise<readonly HealFinding[]> =>
      Promise.resolve(options.workspace === undefined ? [] : [workspaceBindingFinding(options.stateDir, options.workspace)]));
  const diagnose = async (): Promise<Diagnosis> => ({
    checks: await diagnoseChecks(doctorOptions),
    findings: await preDiagnose(),
  });

  const applyFixes = options.applyFixes ?? ((run: boolean) => applySafeFixes(options.stateDir, run, locations));
  const provisionRoots =
    options.provisionRoots ??
    ((run: boolean): readonly FixAction[] => {
      if (options.runtimeConfig === undefined) return [];
      const roots = runtimeRootsOf(options.runtimeConfig);
      return provisionPrivateRoots([roots.secretRoot, roots.sandboxStateRoot], run, locations);
    });
  const makeTraversable =
    options.makeWorkspaceTraversable ??
    ((run: boolean): readonly FixAction[] => {
      if (options.policyPath !== undefined && options.runtimeConfig !== undefined) {
        // Only a root `up` would admit is loosened.
        bindWorkspaceUnderPolicy(loadPolicyFile(options.policyPath).workspaceRoots, workspace);
        bindWorkspaceUnderPolicy([options.runtimeConfig.workspaceRoot], workspace);
      }
      return makeWorkspaceRootTraversable(workspace, run);
    });

  const actions: HealActionRecord[] = [];
  // A repair a pinned helper refused is terminal for this heal: retrying the same refusal
  // every round adds noise, never progress. It stays in remaining through the diagnosis.
  const refused = new Set<string>();

  const runRepair = async (check: string, repair: Repair, manual: string | null): Promise<boolean> => {
    const key = `${check}:${repair.kind}`;
    if (refused.has(key)) return false;
    try {
      switch (repair.kind) {
        case "safe-fixes": {
          const fixes = applyFixes(dryRun);
          actions.push({ check, action: "safe-0700-fixes", outcome: dryRun ? "would-apply" : "applied", detail: `${String(fixes.length)} fix(es)` });
          return !dryRun && fixes.length > 0;
        }
        case "provision-roots": {
          if (options.runtimeConfig === undefined && options.provisionRoots === undefined) {
            actions.push({ check, action: "provision-private-roots", outcome: "unsupported", ...(manual === null ? {} : { detail: manual }) });
            return false;
          }
          const fixes = provisionRoots(dryRun);
          actions.push({ check, action: "provision-private-roots", outcome: dryRun ? "would-apply" : "applied", detail: `${String(fixes.length)} fix(es)` });
          return !dryRun && fixes.length > 0;
        }
        case "workspace-traversable": {
          if (workspace === "" && options.makeWorkspaceTraversable === undefined) {
            actions.push({ check, action: "set-workspace-other-execute", outcome: "unsupported", ...(manual === null ? {} : { detail: manual }) });
            return false;
          }
          const fixes = makeTraversable(dryRun);
          actions.push({ check, action: "set-workspace-other-execute", outcome: dryRun ? "would-apply" : "applied", detail: `${String(fixes.length)} fix(es)` });
          return !dryRun && fixes.length > 0;
        }
        case "ensure-daemon": {
          const seam = options.ensureDaemon ?? options.restartDaemon;
          if (seam === undefined) {
            actions.push({ check, action: "ensure-daemon", outcome: "unsupported", ...(manual === null ? {} : { detail: manual }) });
            return false;
          }
          if (dryRun) {
            actions.push({ check, action: "ensure-daemon", outcome: "would-apply" });
            return false;
          }
          await seam();
          actions.push({ check, action: "ensure-daemon", outcome: "applied" });
          return true;
        }
        case "attach-workspace":
        case "restart-session":
        case "reap-stale-claims": {
          const seam =
            repair.kind === "attach-workspace"
              ? options.attachWorkspace
              : repair.kind === "restart-session"
                ? options.restartSession
                : options.reapStaleClaims;
          if (seam === undefined) {
            actions.push({ check, action: repair.kind, outcome: "unsupported", ...(manual === null ? {} : { detail: manual }) });
            return false;
          }
          if (dryRun) {
            actions.push({ check, action: repair.kind, outcome: "would-apply" });
            return false;
          }
          await seam();
          actions.push({ check, action: repair.kind, outcome: "applied" });
          return true;
        }
      }
    } catch (error: unknown) {
      refused.add(key);
      actions.push({
        check,
        action: repair.kind,
        outcome: "refused",
        detail:
          error instanceof FixRefusal
            ? `${error.detail} (${String(error.applied.length)} applied before refusal)`
            : error instanceof RealmError
              ? error.code
              : error instanceof Error && error.message !== ""
                ? error.message
                : "SCHEMA_INVALID",
      });
      return false;
    }
  };

  let diagnosis = await diagnose();
  let attempts = 0;
  while (attempts < MAX_HEAL_ATTEMPTS) {
    const checks = repairableChecks(diagnosis.checks);
    const findings = diagnosis.findings.filter((finding) => finding.status === "fail");
    if (checks.length === 0 && findings.length === 0) break;
    attempts += 1;
    let progressed = false;
    // One execution per repair kind per round: state-dir and session-store share the
    // 0700 subset, and control-channel and agentos share the daemon ensure. Every
    // check and finding still gets its own HealActionRecord: a peer sharing the
    // same kind mirrors the executed outcome instead of being silently skipped.
    const executed = new Map<string, { done: boolean; record?: HealActionRecord }>();
    for (const check of checks) {
      const repair = CHECK_REPAIRS[check.id];
      if (repair === undefined) {
        actions.push({ check: check.id, action: "none", outcome: "unsupported", ...(check.fix === null ? {} : { detail: check.fix }) });
        continue;
      }
      const prior = executed.get(repair.kind);
      if (prior !== undefined) {
        progressed = progressed || prior.done;
        if (prior.record !== undefined) {
          if (prior.record.outcome === "refused") refused.add(`${check.id}:${repair.kind}`);
          actions.push({
            check: check.id,
            action: prior.record.action,
            outcome: prior.record.outcome,
            ...(prior.record.detail === undefined ? {} : { detail: prior.record.detail }),
          });
        }
        continue;
      }
      const before = actions.length;
      const done = await runRepair(check.id, repair, check.fix);
      executed.set(repair.kind, { done, ...(actions.length > before ? { record: actions[actions.length - 1] } : {}) });
      progressed = progressed || done;
    }
    for (const finding of findings) {
      const repair = FINDING_REPAIRS[finding.id];
      const prior = executed.get(repair.kind);
      if (prior !== undefined) {
        progressed = progressed || prior.done;
        if (prior.record !== undefined) {
          if (prior.record.outcome === "refused") refused.add(`${finding.id}:${repair.kind}`);
          actions.push({
            check: finding.id,
            action: prior.record.action,
            outcome: prior.record.outcome,
            ...(prior.record.detail === undefined ? {} : { detail: prior.record.detail }),
          });
        }
        continue;
      }
      const before = actions.length;
      const done = await runRepair(finding.id, repair, finding.detail);
      executed.set(repair.kind, { done, ...(actions.length > before ? { record: actions[actions.length - 1] } : {}) });
      progressed = progressed || done;
    }
    diagnosis = await diagnose();
    // A round that applied nothing cannot change the next diagnosis (and a dry run
    // changes nothing by definition), so the loop stops instead of burning the bound.
    if (!progressed) break;
  }

  const remaining = failingIds(diagnosis);
  const notices: string[] = [];
  if (remaining.includes("workspace-binding")) notices.push(GUARD_NOTICE);
  if (remaining.includes("policy-file")) notices.push(POLICY_NOTICE);
  return {
    attempts,
    actions,
    remaining,
    healthy: remaining.length === 0,
    preDiagnosis: diagnosis.findings,
    notices,
  };
}
