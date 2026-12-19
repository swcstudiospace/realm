// realm confinement (Realm 20, E4 and E10): the CLI over graph-derived confinement.
//
//   realm confinement derive --graph <file> [--json]
//     Read-only. Parses the confinement graph, derives the overlay against the policy file's own policy (the base: the
//     file as written, before any overlay is merged), and prints the overlay, the grant-by-grant derivation trace and
//     the comparison with the base grants. Nothing is written: the operator saves the overlay (the overlay member of
//     the --json output) at the path named by the policy key confinement.overlayPath. Exit 0 only when no grant was
//     refused and none is WIDENED; exit 1 otherwise, and for a graph or policy that cannot be loaded. The output is
//     deterministic: the same graph and policy give the same bytes.
//
//   realm confinement phase [--workspace <absolute path>] [--to <phase>]
//     Asks the daemon (control method egress-phase) for the confinement phase the workspace's session is in, or
//     switches it to a next phase of the graph. A switch is audited as a pair and swaps the egress contract at once.
//
// Refusals print the catalogue code and exit 1; a usage error exits 2.

import { readFileSync, statSync } from "node:fs";
import { derive, type DerivationResult, type TraceEntry } from "../core/confinement-derive.js";
import {
  CONFINEMENT_MAX_BYTES,
  parseConfinementGraph,
  renderConfinementOverlay,
} from "../core/confinement-graph.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { loadBasePolicyFile } from "../core/policy.js";
import type { Policy } from "../contract/validate.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { selectionOf } from "../daemon/client.js";
import type { CliResult, SendControlRequest } from "./main.js";

const CONFINEMENT_USAGE =
  "Usage: realm confinement derive --graph <file> [--json] | realm confinement phase [--workspace <absolute path>] [--to <phase>] (derive prints the overlay, the grant-by-grant trace and the comparison with the policy file's own grants, writes nothing and exits 1 on any refused or WIDENED grant; phase prints the confinement phase a session is in, or switches it to a next phase of the graph)";

interface ConfinementDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // The policy file the derivation compares against, and the working directory `phase` defaults its workspace to.
  readonly policyPath: string;
  readonly cwd: string;
  // Test seam: loads the policy as the file states it (default loadBasePolicyFile).
  readonly readBasePolicy?: (path: string) => Policy;
}

type Parsed =
  | { readonly command: "derive"; readonly graph: string; readonly json: boolean }
  | { readonly command: "phase"; readonly workspace: string | undefined; readonly to: string | undefined };

function parseWords(words: readonly string[]): Parsed | undefined {
  const [command, ...rest] = words;
  if (command === "derive") {
    let graph: string | undefined;
    let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const word = rest[index];
      if (word === "--json" && !json) {
        json = true;
      } else if (word === "--graph" && graph === undefined && rest[index + 1] !== undefined) {
        graph = rest[index + 1];
        index += 1;
      } else {
        return undefined;
      }
    }
    return graph === undefined ? undefined : { command, graph, json };
  }
  if (command === "phase") {
    let workspace: string | undefined;
    let to: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      const word = rest[index];
      const value = rest[index + 1];
      if (word === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
      } else if (word === "--to" && to === undefined && value !== undefined) {
        to = value;
      } else {
        return undefined;
      }
      index += 1;
    }
    return { command, workspace, to };
  }
  return undefined;
}

function refusal(error: unknown): CliResult {
  if (error instanceof RealmError) {
    return { exitCode: 1, stdout: "", stderr: `realm confinement: ${error.code}\n` };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    exitCode: 1,
    stdout: "",
    stderr: `realm confinement: ${code === "ENOENT" || code === "ECONNREFUSED" ? "REALM_NOT_ACTIVE" : "SCHEMA_INVALID"}\n`,
  };
}

// The graph file's text. A file that is too large, missing or unreadable is not a valid graph: SCHEMA_INVALID, with
// no path or system message in the refusal.
function readGraphText(path: string): string {
  try {
    if (statSync(path).size > CONFINEMENT_MAX_BYTES) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return readFileSync(path, "utf8");
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function traceLine(entry: TraceEntry): string {
  const phases = entry.phases.length === 0 ? "implicit" : `phases ${entry.phases.join(", ")}`;
  return entry.outcome === "granted"
    ? `  granted ${entry.grant} (${phases}; covered by ${entry.basis.join(", ")})`
    : `  refused ${entry.grant} (${phases}; ${entry.code ?? "POLICY_DENIED"} ${entry.reason})`;
}

// The human report: verdict, trace, comparison, then the overlay itself.
function textReport(result: DerivationResult): string {
  const { overlay, trace, comparison } = result;
  const lines = [
    `realm confinement derive: ${result.ok ? "ok" : "refused"}`,
    `initial phase ${overlay.initial}; phases ${overlay.phases.map((phase) => phase.id).join(", ")}`,
    "derivation trace:",
    ...trace.map(traceLine),
    `comparison (source ${comparison.source}; ${comparison.baseline}): ${String(comparison.reproduced)} reproduced, ${String(comparison.tightened)} tightened, ${String(comparison.widened)} WIDENED`,
    ...comparison.entries.filter((entry) => entry.status === "WIDENED").map((entry) => `  WIDENED ${entry.grant}`),
    "overlay:",
  ];
  return `${lines.join("\n")}\n${renderConfinementOverlay(overlay)}`;
}

function runDerive(parsed: Extract<Parsed, { command: "derive" }>, deps: ConfinementDeps): CliResult {
  try {
    const base = (deps.readBasePolicy ?? loadBasePolicyFile)(deps.policyPath);
    const result = derive(parseConfinementGraph(readGraphText(parsed.graph)), base);
    const stdout = parsed.json
      ? `${JSON.stringify({ ok: result.ok, overlay: result.overlay, trace: result.trace, comparison: result.comparison }, null, 2)}\n`
      : textReport(result);
    return { exitCode: result.ok ? 0 : 1, stdout, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}

async function runPhase(parsed: Extract<Parsed, { command: "phase" }>, deps: ConfinementDeps): Promise<CliResult> {
  try {
    const selection = selectionOf(parsed.workspace ?? deps.cwd);
    const params = parsed.to === undefined ? { selection } : { selection, phase: parsed.to };
    const reply = await deps.send(
      deps.socketPath,
      { id: 1, method: "egress-phase", params },
      deps.timeoutMs ?? CONTROL_TIMEOUT_MS["egress-phase"],
    );
    if (reply.error !== undefined) {
      throw makeRealmError(reply.error.code, reply.error.causeCode);
    }
    return { exitCode: 0, stdout: `${JSON.stringify(reply.result)}\n`, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}

export function runConfinementCommand(words: readonly string[], deps: ConfinementDeps): Promise<CliResult> {
  const parsed = parseWords(words);
  if (parsed === undefined) {
    return Promise.resolve({ exitCode: 2, stdout: "", stderr: `${CONFINEMENT_USAGE}\n` });
  }
  return parsed.command === "derive" ? Promise.resolve(runDerive(parsed, deps)) : runPhase(parsed, deps);
}
