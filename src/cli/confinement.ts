// realm confinement (Realm 20, E4 and E10): the CLI over graph-derived confinement.
//
//   realm confinement derive --graph <file> [--json]
//     Read-only. Parses the confinement graph, derives the overlay against the policy file's own policy (the base: the
//     file as written, before any overlay is merged), and prints the overlay, the grant-by-grant derivation trace and
//     the comparison with the base grants. Nothing is written: the operator saves the overlay (the overlay member of
//     the --json output) at the path named by the policy key confinement.overlayPath. Exit 0 only when no grant was
//     refused and none is WIDENED; exit 1 otherwise, and for a graph or policy that cannot be loaded. The output is
//     deterministic: the same graph and policy give the same bytes.
//     When the policy names confinement.parityPath, the comparison also holds every grant left in force to that
//     environment-parity inventory (a grant it does not admit is WIDENED) and says so instead of "not yet consumed".
//
//   realm confinement phase [--workspace <absolute path>] [--to <phase> [--fence <fencing token>] [--receipt <file>]]
//     Asks the daemon (control method egress-phase) for the confinement phase the workspace's session is in, or
//     switches it to a next phase of the graph. A switch is audited as a pair and swaps the egress contract at once. A policy
//     that sets confinement.requireBindingReceipt refuses a switch that does not carry --receipt: the binding receipt file
//     `realm preflight` issued for the workspace (FF-C-3).
//
//   realm confinement prove [--workspace <absolute path>] [--json]
//     Asks the daemon (control method confinement-proof) for the CONFINEMENT PROOF of the workspace's session, collected
//     at request time: the effective policy digest, the overlay comparison (every grant reproduced or tightened, none
//     WIDENED), the egress rules in force, the hardening verdict of the live container, the image digest and any live
//     break-glass grants. The proof is self-verifying (a canonical content digest; the reply is verified before it is
//     printed). Exit 0 only when the verdict is PASS; an item that could not be verified is `unproven` and the exit is 1.
//     With no daemon the proof is built from the policy file alone and every live item is unproven. --json prints the
//     proof document; otherwise a summary.
//
//   realm confinement prove --verify <proof file>
//     Verifies a saved proof offline: it re-derives the digest and refuses a tampered or inconsistent document. Prints the
//     verification as JSON; exit 0 only when accepted.
//
//   realm confinement verify <receipt file> [--offline]
//     Verifies the phase retirement receipt the daemon issued when a session left a confinement phase (the `retirement` member of the
//     `phase --to` reply; the file may be that whole reply): its digest, its link in the phase chain and, unless --offline, the
//     egress.phase.end line of the session's audit chain that anchors it (src/cli/confinement-verify.ts). Exit 0 only when accepted.
//
// Refusals print the catalogue code and exit 1; a usage error exits 2.

import { readFileSync, statSync } from "node:fs";
import { derive, type DerivationResult, type TraceEntry } from "../core/confinement-derive.js";
import { verifyConfinementProof, type ConfinementProof } from "../core/confinement-proof.js";
import {
  CONFINEMENT_MAX_BYTES,
  parseConfinementGraph,
  renderConfinementOverlay,
} from "../core/confinement-graph.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { loadBasePolicyFile, loadPolicyFile, readConfinementParity } from "../core/policy.js";
import type { Policy } from "../contract/validate.js";
import { CONTROL_TIMEOUT_MS } from "../daemon/channel.js";
import { buildConfinementProof } from "../daemon/confinement-proof.js";
import { selectionOf } from "../daemon/client.js";
import { parsePhaseVerifyArgs, runPhaseVerify } from "./confinement-verify.js";
import type { CliResult, SendControlRequest } from "./main.js";

const CONFINEMENT_USAGE =
  "Usage: realm confinement derive --graph <file> [--json] | realm confinement phase [--workspace <absolute path>] [--to <phase> [--fence <fencing token>] [--receipt <receipt file>]] | realm confinement prove [--workspace <absolute path>] [--json] | realm confinement prove --verify <proof file> | realm confinement verify <receipt file> [--offline] (verify checks the phase retirement receipt a switch issued, against its link and the audit chain; prove prints the confinement proof of a session and exits 1 unless it is PASS, an item it cannot verify being unproven; derive prints the overlay, the grant-by-grant trace and the comparison with the policy file's own grants, writes nothing and exits 1 on any refused or WIDENED grant; phase prints the confinement phase a session is in, or switches it to a next phase of the graph)";

interface ConfinementDeps {
  readonly socketPath: string;
  readonly send: SendControlRequest;
  readonly timeoutMs: number | undefined;
  // The policy file the derivation compares against, and the working directory `phase` defaults its workspace to.
  readonly policyPath: string;
  readonly cwd: string;
  // The state directory whose audit chain anchors a phase retirement receipt (`verify`). Absent, only an --offline check can accept.
  readonly stateDir?: string;
  // Test seam: loads the policy as the file states it (default loadBasePolicyFile).
  readonly readBasePolicy?: (path: string) => Policy;
  // The proof's inputs when no daemon answers: the configured image, the loaded policy (default loadPolicyFile) and the clock.
  readonly image?: string;
  readonly readPolicy?: (path: string) => Policy;
  readonly now?: () => Date;
}

type Parsed =
  | { readonly command: "derive"; readonly graph: string; readonly json: boolean }
  | { readonly command: "phase"; readonly workspace: string | undefined; readonly to: string | undefined; readonly fence: number | undefined; readonly receipt: string | undefined }
  | { readonly command: "prove"; readonly workspace: string | undefined; readonly json: boolean; readonly verify: string | undefined };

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
    let fence: number | undefined;
    let receipt: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      const word = rest[index];
      const value = rest[index + 1];
      if (word === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
      } else if (word === "--receipt" && receipt === undefined && value !== undefined) {
        receipt = value;
      } else if (word === "--to" && to === undefined && value !== undefined) {
        to = value;
      } else if (word === "--fence" && fence === undefined && value !== undefined && /^[1-9][0-9]{0,15}$/.test(value)) {
        fence = Number(value);
      } else {
        return undefined;
      }
      index += 1;
    }
    // A fence and a receipt are the switch's credentials: without --to there is no switch to carry them, so the pair is a usage error.
    return (fence !== undefined || receipt !== undefined) && to === undefined ? undefined : { command, workspace, to, fence, receipt };
  }
  if (command === "prove") {
    let workspace: string | undefined;
    let verify: string | undefined;
    let json = false;
    for (let index = 0; index < rest.length; index += 1) {
      const word = rest[index];
      const value = rest[index + 1];
      if (word === "--json" && !json) {
        json = true;
      } else if (word === "--workspace" && workspace === undefined && value !== undefined) {
        workspace = value;
        index += 1;
      } else if (word === "--verify" && verify === undefined && value !== undefined) {
        verify = value;
        index += 1;
      } else {
        return undefined;
      }
    }
    return verify !== undefined && (workspace !== undefined || json) ? undefined : { command, workspace, json, verify };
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

// A document file's text (a graph or a saved proof). A file that is too large, missing or unreadable is not a valid document:
// SCHEMA_INVALID, with no path or system message in the refusal.
function readBoundedText(path: string): string {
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
    const result = derive(parseConfinementGraph(readBoundedText(parsed.graph)), base, readConfinementParity(base));
    const stdout = parsed.json
      ? `${JSON.stringify({ ok: result.ok, overlay: result.overlay, trace: result.trace, comparison: result.comparison }, null, 2)}\n`
      : textReport(result);
    return { exitCode: result.ok ? 0 : 1, stdout, stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}

// The binding receipt a switch presents: the JSON of the named file. A file that cannot be read or parsed is SCHEMA_INVALID; the
// daemon judges the receipt itself.
function parseReceiptFile(path: string): unknown {
  try {
    return JSON.parse(readBoundedText(path)) as unknown;
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

async function runPhase(parsed: Extract<Parsed, { command: "phase" }>, deps: ConfinementDeps): Promise<CliResult> {
  try {
    const selection = selectionOf(parsed.workspace ?? deps.cwd);
    const bindingReceipt: unknown = parsed.receipt === undefined ? undefined : parseReceiptFile(parsed.receipt);
    const params =
      parsed.to === undefined
        ? { selection }
        : {
            selection,
            phase: parsed.to,
            ...(parsed.fence === undefined ? {} : { fence: parsed.fence }),
            ...(bindingReceipt === undefined ? {} : { bindingReceipt }),
          };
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

function isDaemonAbsent(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function proofSummary(proof: ConfinementProof): string {
  return `${[
    `realm confinement prove: ${proof.verdict}`,
    `session ${proof.sessionId}; issued ${proof.issuedAt}`,
    ...proof.checks.map((entry) => `  [${entry.status}] ${entry.id}: ${entry.detail}`),
    `policy digest ${proof.policyDigest}; image digest ${proof.imageDigest ?? "none"}`,
    `proof digest ${proof.digest}`,
  ].join("\n")}\n`;
}

// Prints the proof of the session. A daemon that answers owns the evidence; with none (the socket is absent or refuses) the proof
// is built here from the policy file alone and every live item is unproven. Either way the document is verified before it is printed.
async function runProve(parsed: Extract<Parsed, { command: "prove" }>, deps: ConfinementDeps): Promise<CliResult> {
  try {
    if (parsed.verify !== undefined) {
      const verification = verifyConfinementProof(JSON.parse(readBoundedText(parsed.verify)));
      return { exitCode: verification.accepted ? 0 : 1, stdout: `${JSON.stringify(verification)}\n`, stderr: "" };
    }
    const selection = selectionOf(parsed.workspace ?? deps.cwd);
    let proof: unknown;
    try {
      const reply = await deps.send(
        deps.socketPath,
        { id: 1, method: "confinement-proof", params: { selection } },
        deps.timeoutMs ?? CONTROL_TIMEOUT_MS["confinement-proof"],
      );
      if (reply.error !== undefined) {
        throw makeRealmError(reply.error.code, reply.error.causeCode);
      }
      proof = reply.result;
    } catch (error: unknown) {
      if (!isDaemonAbsent(error)) {
        throw error;
      }
      proof = await buildConfinementProof(
        {
          policy: (deps.readPolicy ?? loadPolicyFile)(deps.policyPath),
          policyPath: deps.policyPath,
          image: deps.image,
          clock: deps.now ?? ((): Date => new Date()),
          sandbox: () => Promise.resolve({ kind: "unproven", reason: "no-daemon" }),
          ...(deps.readBasePolicy === undefined ? {} : { readBasePolicy: deps.readBasePolicy }),
        },
        selection.sessionId,
        "no-daemon",
      );
    }
    if (!verifyConfinementProof(proof).accepted) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const issued = proof as ConfinementProof;
    return { exitCode: issued.verdict === "PASS" ? 0 : 1, stdout: parsed.json ? `${JSON.stringify(issued, null, 2)}\n` : proofSummary(issued), stderr: "" };
  } catch (error: unknown) {
    return refusal(error);
  }
}

export function runConfinementCommand(words: readonly string[], deps: ConfinementDeps): Promise<CliResult> {
  if (words[0] === "verify") {
    const args = parsePhaseVerifyArgs(words.slice(1));
    return Promise.resolve(
      args === undefined ? { exitCode: 2, stdout: "", stderr: `${CONFINEMENT_USAGE}\n` } : runPhaseVerify(args, { stateDir: deps.stateDir }),
    );
  }
  const parsed = parseWords(words);
  if (parsed === undefined) {
    return Promise.resolve({ exitCode: 2, stdout: "", stderr: `${CONFINEMENT_USAGE}\n` });
  }
  if (parsed.command === "derive") {
    return Promise.resolve(runDerive(parsed, deps));
  }
  return parsed.command === "phase" ? runPhase(parsed, deps) : runProve(parsed, deps);
}
