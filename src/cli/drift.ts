// realm drift: the last environment-parity report of a session's drift sentinel (Realm 20 E11, SPE-52110).
//
//   realm drift [--json] [--workspace <absolute path>]
//
// It reads the report the daemon's sentinel persisted under the state directory and runs no probe of its own, so it works without a
// daemon and cannot touch the sandbox. Exit 0 when the report is clean and current; exit 1 when it is drifted, has a dimension that could not be read this time, or is stale (the sentinel that
// wrote it has not written a newer one, so the session may be gone or the daemon dead), and also when there is no report
// to read (the sentinel has not observed the session, or the file cannot be trusted): an environment that has not been shown to match
// its baseline is not reported as matching. Exit 2 is a usage error. The workspace defaults to the current directory.
//
// The confinement phase in force (Realm 20 E10) is shown beside the report when the session persisted one: a line in the text form
// and an `egressPhase` member in --json. It does not change the exit code. When the phase scopes paths, tools or brokers
// (FF-C-5), a scope line and the `scope` member of `egressPhase` show those limits too; they come from the policy's merged overlay,
// so an unloadable policy shows `unreadable` there instead.
//
// The baseline is the one declared in this repository (the configured image digest, sandbox/expected-digests.json toolchains, the
// policy digest recorded when the daemon loaded the policy, the hardening verifier); the external environment-parity programme
// inventory is not available to this build.

import { selectionOf } from "../daemon/client.js";
import { RealmError } from "../core/errors.js";
import { isDriftReportStale, type DriftReport } from "../health/drift.js";
import { readDriftReport } from "../health/drift-store.js";
import { loadPolicyFile } from "../core/policy.js";
import { readPersistedEgressPhase, type PersistedEgressPhase } from "../runtime/egress-phase-store.js";
import { scopeOfPhase, type PhaseScope } from "../runtime/phase-scope.js";
import type { CliResult } from "./main.js";

const DRIFT_USAGE =
  "Usage: realm drift [--json] [--workspace <absolute path>] (prints the last drift report of the workspace's session; exit 0 when clean and current, 1 when drifted, stale or no report can be read, 2 on a usage error)";

interface DriftDeps {
  readonly stateDir: string;
  // The directory used when --workspace is absent.
  readonly cwd: string;
  readonly now: () => Date;
  // The policy file whose merged confinement overlay names the phase's scopes. Absent, no scope is shown.
  readonly policyPath?: string;
}

interface DriftArgs {
  readonly json: boolean;
  readonly workspace: string | undefined;
}

function parseDriftArgs(words: readonly string[]): DriftArgs | undefined {
  let json = false;
  let workspace: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--json" && !json) {
      json = true;
    } else if (word === "--workspace" && workspace === undefined) {
      workspace = words[index + 1];
      index += 1;
      if (workspace === undefined || !workspace.startsWith("/")) {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  return { json, workspace };
}

// The confinement phase in force, read from the persisted record (hash-chained with the switch audit, so an untrusted file shows
// nothing). Absent for a session that never persisted a phase.
function egressLine(phase: PersistedEgressPhase): string | undefined {
  if (phase.status === "absent") {
    return undefined;
  }
  return phase.status === "unreadable"
    ? "  egress phase: unreadable (the record does not verify against the audit chain)"
    : `  egress phase: ${phase.phase} (${String(phase.seq)} switches; sandbox rendered from ${phase.sandboxPhase ?? "no phase"})`;
}

// The scope of the phase in force beyond egress: undefined when there is none to show (no policy path, no phase, or a phase that
// scopes nothing), "unreadable" when the policy does not load.
function scopeOf(policyPath: string | undefined, phase: PersistedEgressPhase): PhaseScope | "unreadable" | undefined {
  if (policyPath === undefined || phase.status !== "present") {
    return undefined;
  }
  let scope: PhaseScope | undefined;
  try {
    const contract = loadPolicyFile(policyPath).confinement?.resolved?.phases.find((candidate) => candidate.id === phase.phase);
    scope = contract === undefined ? undefined : scopeOfPhase(contract);
  } catch {
    return "unreadable";
  }
  return scope === undefined || Object.keys(scope).length === 0 ? undefined : scope;
}

function scopeLine(scope: PhaseScope | "unreadable"): string {
  if (scope === "unreadable") {
    return "  phase scope: unreadable (the policy does not load)";
  }
  const listed = (items: readonly string[]): string => (items.length === 0 ? "none" : items.join(", "));
  const parts = [
    ...(scope.paths === undefined ? [] : [`paths ${listed(scope.paths)}`]),
    ...(scope.tools === undefined ? [] : [`tools ${listed(scope.tools)}`]),
    ...(scope.brokers === undefined ? [] : [`brokers ${listed(scope.brokers)}`]),
  ];
  return `  phase scope: ${parts.join("; ")}`;
}

function textOf(report: DriftReport, stale: boolean, phase: PersistedEgressPhase, scope: PhaseScope | "unreadable" | undefined): string {
  const lines = [`realm drift: session ${report.sessionId} ${report.drifted ? "drifted" : "clean"} (observed ${report.at})`];
  for (const entry of report.dimensions) {
    lines.push(
      entry.status === "ok"
        ? `  ${entry.id}: ok`
        : entry.status === "unavailable"
          ? `  ${entry.id}: unavailable (could not be read this time; expected ${entry.expected})`
          : `  ${entry.id}: drifted (expected ${entry.expected}; actual ${entry.actual})`,
    );
  }
  const egress = egressLine(phase);
  if (egress !== undefined) {
    lines.push(egress);
  }
  if (scope !== undefined) {
    lines.push(scopeLine(scope));
  }
  if (stale) {
    lines.push("  note: the report is stale; the daemon's sentinel has not written a newer one");
  }
  return `${lines.join("\n")}\n`;
}

export function runDriftCommand(words: readonly string[], deps: DriftDeps): CliResult {
  const args = parseDriftArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${DRIFT_USAGE}\n` };
  }
  let sessionId: string;
  try {
    sessionId = selectionOf(args.workspace ?? deps.cwd).sessionId;
  } catch (error: unknown) {
    const code = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
    return { exitCode: 1, stdout: `${code}\n`, stderr: "realm drift: the workspace does not resolve to a session\n" };
  }
  const reading = readDriftReport(deps.stateDir, sessionId);
  if (reading.status !== "present") {
    return {
      exitCode: 1,
      stdout: args.json ? `${JSON.stringify({ status: reading.status, sessionId })}\n` : "",
      stderr:
        reading.status === "absent"
          ? `realm drift: no drift report for session ${sessionId}; the sentinel has not observed it\n`
          : `realm drift: the drift report for session ${sessionId} cannot be read or does not verify\n`,
    };
  }
  const { report } = reading;
  const stale = isDriftReportStale(report, deps.now().getTime());
  const phase = readPersistedEgressPhase(deps.stateDir, sessionId);
  const scope = scopeOf(deps.policyPath, phase);
  // A dimension that could not be read is not shown to match, so it exits like a drift.
  const unshown = report.drifted || report.dimensions.some((entry) => entry.status === "unavailable");
  return {
    exitCode: unshown || stale ? 1 : 0,
    stdout: args.json
      ? `${JSON.stringify(phase.status === "absent" ? report : { ...report, egressPhase: scope === undefined ? phase : { ...phase, scope } })}\n`
      : textOf(report, stale, phase, scope),
    stderr: stale ? `realm drift: the report for session ${sessionId} is stale\n` : "",
  };
}
