// realm reset (Realm 20, E18, SPE-51402): the Great-Reset surfaces over the machinery of src/session/reset.ts.
//
//   realm reset plan --session <id> [--json]
//     Read-only. Prints the preservation inventory, its digest and the steps; exit 1 with the findings when the inventory
//     is not clean. Nothing is stopped, started, written or created.
//   realm reset run --session <id> --confirm <inventory digest> [--fence <fencing token>] [--host <id>]
//     Runs the reset. The digest is the one `plan` printed: a stale plan, or a digest of another session, is refused.
//     --host names the host that drives the session (default muse-ssh); the reset's new binding receipt is that host's, and a
//     run whose host has no live binding (no designated broker, no attached `--host` process) is refused before the stop.
//   realm reset rollback --session <id> [--fence <fencing token>]
//     Rolls back an unfinished or stuck reset to the pre-reset snapshot.
//
// Both mutating commands hold the session's exclusive reset lock for the whole run (a second run or a rollback that races a
// running reset is refused LOCK_CONFLICT before it changes anything), and apply the session lease fence before their first effect:
// a session with a live lease is reset only under the holder's fencing token (--fence), as a tool call is.
//   realm reset status [--session <id>]
//     Prints the reset journals (read-only).
//   realm reset verify <receipt file> [--offline]
//     Verifies a reset receipt: shape, digest and the audit-chain anchor (the `reset.end` result line of the session carrying
//     the receipt's digest); --offline skips the chain (src/cli/reset-verify.ts).
//
// Every mutating command takes exactly one session id. A list, a wildcard, a set word such as "all" and a repeated --session
// are refused, so the reset of a whole estate has no spelling here; a full-estate reset is an owner operation outside this
// change. The sandbox is stopped and started through the daemon's own control methods (down and up) and the binding receipt
// is issued and checked through the preflight service, so the reset adds no second path to either.
//
// The session's workspace comes from its registry entry (a session the daemon holds) or its workspace pin (a stopped one).
// The command needs the daemon: the reset starts a fresh sandbox, which only the daemon does.
//
// Exit codes: 0 done; 1 refused or failed (the catalogue code on stdout, its reason on stderr, or the outcome JSON with the
// code for a rolled-back reset); 2 usage or an unresolvable configuration.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { snapshotAdmissionFromPolicyFile } from "../budgets/snapshot-admission.js";
import { BINDING_RECEIPT_DEFAULT_HOST, isBindingReceipt, type BindingReceipt } from "../core/binding-receipt.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { isFencingToken } from "../core/lease-contract.js";
import { lifecycleContract } from "../core/lifecycle-contract.js";
import { parseResetTarget, type ScratchItem } from "../core/reset-contract.js";
import { sendRequest, type ControlSelection } from "../daemon/channel.js";
import { connectDaemon, selectionOf, sendDown, type DaemonClient } from "../daemon/client.js";
import type { EventEmitter } from "../events/emitter.js";
import { emitResetCompleted, type ResetFact } from "../events/lifecycle-events.js";
import { bindRoot } from "../fs/root.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import { resolveQuotaLimits } from "../quotas/quotas.js";
import { loadRuntimeConfig, type RuntimeConfig } from "../runtime/config.js";
import { readRuntimeConfigFile } from "../runtime/config-file.js";
import { defaultPolicyPath, podmanSocketPath, resolveConfigPath } from "../runtime/host-paths.js";
import { LibpodClient } from "../runtime/libpod-client.js";
import {
  libraryCheckpointOps,
  planReset,
  resetStatus,
  rollbackReset,
  runReset,
  type ResetDeps,
  type ResetOutcome,
  type ResetStatusEntry,
  type ResetPlan,
  type ResetPorts,
} from "../session/reset.js";
import { checkLocalLeaseFence, type LocalFenceInput } from "../session/lease-fence.js";
import { controlSocketPath, type EnvironmentLike } from "../session/paths.js";
import { readWorkspaceEntry, workspaceEntryOf, type WorkspaceEntry } from "../session/workspace-registry.js";
import { readWorkspacePin } from "../session/workspace-pin.js";
import { bindingProbe, runPreflightCommand, type PreflightDeps } from "./preflight.js";
import { recreatedImageReference } from "./reset-image.js";
import { parseResetVerifyArgs, runResetVerify } from "./reset-verify.js";
import { authorityOf, receiptAuthorityOver } from "./receipt-authority.js";
import { withSeamEvents } from "./receipt-seam.js";
import type { CliResult, SendControlRequest } from "./main.js";

const RESET_USAGE =
  "realm reset: usage: realm reset plan --session <sessionId> [--json]" +
  " | realm reset run --session <sessionId> --confirm <inventory digest> [--fence <fencing token>] [--host <id>]" +
  " | realm reset rollback --session <sessionId> [--fence <fencing token>]" +
  " | realm reset status [--session <sessionId>]" +
  " | realm reset verify <receipt file> [--offline]" +
  " (exactly one session; a list, a wildcard or \"all\" is refused)";

// The state name of a stopped session, read from the lifecycle contract rather than copied (src/core/lifecycle-contract.ts).
const STOPPED_STATE = lifecycleContract().initialState;

// What a port builder is given: everything the production ports are made of.
export interface ResetPortsContext {
  readonly env: EnvironmentLike;
  readonly config: RuntimeConfig;
  readonly entry: WorkspaceEntry;
  readonly stateRoot: string;
  readonly socketPath: string;
  readonly selection: ControlSelection;
  readonly now: () => Date;
  // The host the binding receipt of a run is issued for.
  readonly host: HostId;
  // The engine inspect of a container by name (default: the host Podman socket). The recreated sandbox's real image digest is
  // read through it.
  readonly inspectContainer: (containerName: string) => Promise<unknown>;
}

// The seams the command reads. CliDeps satisfies this shape, so the entry edge passes its own deps through.
export interface ResetCliDeps {
  readonly env: EnvironmentLike;
  readonly timeoutMs?: number;
  readonly readConfig?: (path: string) => unknown;
  // Dials the control socket (default connectDaemon).
  readonly connect?: (socketPath: string, selection: ControlSelection) => DaemonClient;
  // The control request of the preflight service (default the control channel).
  readonly send?: SendControlRequest;
  readonly now?: () => Date;
  // The engine inspect of a container by name; null for an absent one (default: the host Podman socket). A test seam.
  readonly inspectContainer?: (containerName: string) => Promise<unknown>;
  // The lease store, policy reader and audit writer of the session fence (defaults: the state directory's own). Test seams.
  readonly fence?: Pick<LocalFenceInput, "readPolicy" | "store" | "audit" | "clock">;
  // Reads the receipt file of `realm reset verify` (default readFileSync). A test seam.
  readonly readReceiptFile?: (path: string) => string;
  // The events sink the finished reset is reported to (default: the spool of the state directory). A test seam.
  readonly events?: EventEmitter;
  // Replaces the production ports entirely. The tests' fake driver; production leaves it unset.
  readonly buildPorts?: (context: ResetPortsContext) => ResetPorts;
}

type ResetArgs =
  | { readonly kind: "plan"; readonly session: string; readonly json: boolean }
  | { readonly kind: "run"; readonly session: string; readonly confirm: string; readonly fence: number | undefined; readonly host: HostId }
  | { readonly kind: "rollback"; readonly session: string; readonly fence: number | undefined }
  | { readonly kind: "status"; readonly session: string | undefined };

// The words after `reset`: a command, then its flags, each at most once and in any order. A repeated flag (a second
// --session is a list), an unknown flag, a missing value or a missing required flag is a usage error. The session value
// itself is judged later by parseResetTarget, so "all" and a wildcard are refusals, not usage.
function parseResetArgs(words: readonly string[]): ResetArgs | undefined {
  const [command, ...rest] = words;
  if (command !== "plan" && command !== "run" && command !== "rollback" && command !== "status") {
    return undefined;
  }
  const valueFlags =
    command === "run" ? ["--session", "--confirm", "--fence", "--host"] : command === "rollback" ? ["--session", "--fence"] : ["--session"];
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--json" && command === "plan" && !json) {
      json = true;
    } else if (flag !== undefined && valueFlags.includes(flag) && !values.has(flag)) {
      const value = rest[index + 1];
      if (value === undefined) {
        return undefined;
      }
      values.set(flag, value);
      index += 1;
    } else {
      return undefined;
    }
  }
  const session = values.get("--session");
  const fenceText = values.get("--fence");
  const fence = fenceText === undefined ? undefined : Number(fenceText);
  if (fence !== undefined && !isFencingToken(fence)) {
    return undefined;
  }
  if (command === "status") {
    return { kind: "status", session };
  }
  if (session === undefined) {
    return undefined;
  }
  if (command === "plan") {
    return { kind: "plan", session, json };
  }
  if (command === "rollback") {
    return { kind: "rollback", session, fence };
  }
  const confirm = values.get("--confirm");
  const hostText = values.get("--host") ?? BINDING_RECEIPT_DEFAULT_HOST;
  const host = HOST_IDS.find((id) => id === hostText);
  return confirm === undefined || host === undefined ? undefined : { kind: "run", session, confirm, fence, host };
}

function refusal(error: unknown): CliResult {
  const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
  return { exitCode: 1, stdout: `${code}\n`, stderr: `${ERROR_CATALOGUE[code].reason}\n` };
}

function configRefusal(error: unknown): CliResult {
  const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
  return {
    exitCode: 2,
    stdout: "",
    stderr: `realm reset: cannot resolve a state directory (the realm config file under an absolute XDG_CONFIG_HOME or HOME must be present and valid) (${code})\n`,
  };
}

// The workspace of a session: the registry entry of one the daemon holds, else the pin a stopped one keeps (checked against
// the directory it pinned). A session with neither is refused: a reset needs a known workspace, never a guessed one.
function entryOfSession(stateRoot: string, sessionId: string): WorkspaceEntry {
  const registered = readWorkspaceEntry(stateRoot, sessionId);
  if (registered !== null) {
    return registered;
  }
  const pin = readWorkspacePin(stateRoot, sessionId);
  if (pin === null) {
    throw makeRealmError("RESET_REFUSED");
  }
  const pinned = bindRoot(pin.realPath);
  if (pinned.dev !== pin.dev || pinned.ino !== pin.ino) {
    throw makeRealmError("POLICY_DENIED");
  }
  return workspaceEntryOf(pinned, sessionId);
}

// The engine inspect through the host Podman socket. An unresolvable socket rejects, so the recreated image stays unread.
async function inspectThroughPodman(env: EnvironmentLike, containerName: string): Promise<unknown> {
  const socketPath = podmanSocketPath(env);
  if (socketPath === undefined) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  return new LibpodClient(socketPath).inspectContainer(containerName);
}

// The production ports: the daemon's status, down and up for the sandbox, the config and policy files for the facts, and the
// preflight service for the binding receipt.
function productionPorts(deps: ResetCliDeps, context: ResetPortsContext): ResetPorts {
  const { config, entry, stateRoot, socketPath, selection, host } = context;
  const connect = deps.connect ?? connectDaemon;
  const viaDaemon = async <T>(work: (client: DaemonClient) => Promise<T>): Promise<T> => {
    const client = connect(socketPath, selection);
    try {
      return await work(client);
    } finally {
      client.close();
    }
  };
  const sandboxActive = (): Promise<boolean> =>
    viaDaemon(async (client) => (await client.status()).snapshot.state !== STOPPED_STATE);
  const preflight: PreflightDeps = {
    socketPath,
    send: deps.send ?? ((path, request, timeoutMs) => sendRequest(path, request, { timeoutMs })),
    timeoutMs: deps.timeoutMs,
    env: context.env,
    now: context.now,
    stateDir: stateRoot,
    authority: receiptAuthorityOver(stateRoot, context.now),
  };
  return {
    sandboxActive,
    stopSandbox: () => sendDown(socketPath, entry.workspaceRoot),
    // The daemon's up creates the sandbox; the image reported is read back from the engine's own record of the container, never
    // the configured reference, so a sandbox created from any other image fails the reset's pinned-image check (FF-S-9).
    startSandbox: async () => {
      await viaDaemon(async (client) => {
        const status = await client.up();
        if (status.snapshot.state === STOPPED_STATE) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
      });
      return { imageDigest: await recreatedImageReference({ image: config.image, sessionId: entry.sessionId, inspectContainer: context.inspectContainer }) };
    },
    readFacts: () =>
      Promise.resolve({
        policySha256: createHash("sha256").update(readFileSync(defaultPolicyPath(stateRoot))).digest("hex"),
        image: config.image,
      }),
    // No scratch is marked preserved in production: the session's scratch volume is recreated empty with the sandbox.
    readScratch: (): Promise<readonly ScratchItem[]> => Promise.resolve([]),
    bindingReachable: (sessionId) => bindingProbe(preflight, host, sessionId),
    issueBindingReceipt: async (workspaceRoot): Promise<BindingReceipt> => {
      const result = await runPreflightCommand(["--workspace", workspaceRoot, "--host", host], preflight);
      const parsed: unknown = result.exitCode === 0 ? JSON.parse(result.stdout) : undefined;
      if (!isBindingReceipt(parsed)) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      return parsed;
    },
    bindingPresentation: async (receipt) => {
      const result = await runPreflightCommand(["--verify", "binding-receipt", "--workspace", entry.workspaceRoot, "--host", host], {
        ...preflight,
        readReceiptFile: () => JSON.stringify(receipt),
      });
      return { live: result.exitCode === 0, authority: authorityOf(preflight.authority, receipt.sessionId) };
    },
    checkpoints: libraryCheckpointOps({
      stateRoot,
      entry,
      sandboxRunning: sandboxActive,
      quota: resolveQuotaLimits(config),
      // The pre-reset snapshot is held to the policy's diskMb. The policy is read when the snapshot runs, and the admission is
      // undefined (no budget) when the policy sets no diskMb.
      admit: async (projectedBytes) => {
        await snapshotAdmissionFromPolicyFile({
          stateDir: stateRoot,
          sessionId: entry.sessionId,
          workspaceRoot: entry.workspaceRoot,
          policyPath: defaultPolicyPath(stateRoot),
        })?.(projectedBytes);
      },
    }),
  };
}

function planText(plan: Extract<ResetPlan, { readonly clean: true }>): string {
  const { inventory } = plan;
  const lines = [
    `realm reset plan: session ${plan.sessionId} (read-only; nothing was changed)`,
    `inventory digest: ${inventory.digest}`,
    `reset id: ${plan.resetId}`,
    `workspace: ${inventory.workspaceRoot}`,
    `  content digest ${inventory.workspace.digest} (${String(inventory.workspace.entries)} entries, ${inventory.workspace.coverage} by the lineage)`,
    `lineage: ${String(inventory.lineage.records)} records, head ${inventory.lineage.head ?? "none"}`,
    `audit chain head: ${inventory.audit.head ?? "none"}`,
    `policy sha256: ${inventory.policySha256}`,
    `image: ${inventory.image}`,
    `scratch preserved: ${String(inventory.scratch.length)} items`,
    `sandbox: ${plan.sandboxActive ? "running" : "stopped"}`,
    "not preserved (destroyed by the reset, not restored):",
    ...plan.notPreserved.map((item) => `  ${item.id}: ${item.description}`),
    "steps:",
    ...plan.steps.map((step, index) => `  ${String(index + 1)}. ${step.step}: ${step.description}`),
  ];
  if (plan.unfinished !== undefined) {
    lines.push(`an unfinished reset ${plan.unfinished.resetId} exists: resume it with its own digest, or run realm reset rollback`);
  }
  lines.push(`confirm with: realm reset run --session ${plan.sessionId} --confirm ${inventory.digest}`);
  return `${lines.join("\n")}\n`;
}

function planResult(plan: ResetPlan, json: boolean): CliResult {
  if (!plan.clean) {
    const text = plan.findings.map((finding) => `  ${finding.kind}: ${finding.detail}`).join("\n");
    return {
      exitCode: 1,
      stdout: json ? `${JSON.stringify(plan)}\n` : `RESET_INVENTORY_DIRTY\n${text}\n`,
      stderr: `${ERROR_CATALOGUE.RESET_INVENTORY_DIRTY.reason}\n`,
    };
  }
  return { exitCode: 0, stdout: json ? `${JSON.stringify(plan)}\n` : planText(plan), stderr: "" };
}

function outcomeResult(result: ResetOutcome): CliResult {
  const { journal } = result;
  if (result.outcome === "committed") {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ outcome: "committed", resetId: journal.resetId, receipt: journal.receipt })}\n`,
      stderr: "",
    };
  }
  return {
    exitCode: 1,
    stdout: `${JSON.stringify({ outcome: "rolled-back", code: "RESET_ROLLED_BACK", resetId: journal.resetId, failure: journal.failure })}\n`,
    stderr: `${ERROR_CATALOGUE.RESET_ROLLED_BACK.reason}\n`,
  };
}

// Reports how a reset, or a rollback of one, ended to the events spool: one realm.reset.completed under the session.
function reportReset(deps: ResetCliDeps, stateRoot: string, now: () => Date, fact: ResetFact): void {
  withSeamEvents({ stateDir: stateRoot, events: deps.events, now }, (events) => {
    emitResetCompleted(events, fact);
  });
}

// The journal a reset whose rollback could not finish left behind, or undefined when it cannot be read. An unreadable journal
// has no reset id to report under; the operator still receives RESET_ROLLBACK_FAILED, and `realm reset status` names the fault.
function stuckJournal(stateRoot: string, sessionId: string): ResetStatusEntry | undefined {
  try {
    return resetStatus(stateRoot, sessionId).find((entry) => entry.state === "rollback-failed");
  } catch {
    return undefined;
  }
}

// Runs a reset or a rollback and reports how it ended. A returned outcome is reported as committed or rolled-back. A reset
// whose rollback could not finish throws RESET_ROLLBACK_FAILED after publishing a `rollback-failed` journal: it has ended
// too, and is reported from that journal as rollback-failed before the error propagates. Any other throw ended nothing: a
// refusal before the reset began, or an interruption that the next run or rollback resumes and then reports.
async function reported(
  deps: ResetCliDeps,
  stateRoot: string,
  now: () => Date,
  sessionId: string,
  work: () => Promise<ResetOutcome>,
): Promise<ResetOutcome> {
  let result: ResetOutcome;
  try {
    result = await work();
  } catch (error) {
    const stuck = error instanceof RealmError && error.code === "RESET_ROLLBACK_FAILED" ? stuckJournal(stateRoot, sessionId) : undefined;
    if (stuck !== undefined) {
      reportReset(deps, stateRoot, now, {
        sessionId: stuck.sessionId,
        resetId: stuck.resetId,
        outcome: "rollback-failed",
        ...(stuck.failure === undefined ? {} : { failure: { step: stuck.failure.step, code: stuck.failure.code } }),
        ...(stuck.rollbackError === undefined ? {} : { rollbackCode: stuck.rollbackError }),
      });
    }
    throw error;
  }
  const { journal } = result;
  reportReset(deps, stateRoot, now, {
    sessionId: journal.sessionId,
    resetId: journal.resetId,
    outcome: result.outcome,
    ...(journal.receipt === undefined ? {} : { receiptDigest: journal.receipt.digest }),
    ...(journal.failure === undefined ? {} : { failure: { step: journal.failure.step, code: journal.failure.code } }),
  });
  return result;
}

// `realm reset verify`: the offline form needs no configuration; the anchored form reads the audit chain under the state directory.
function verifyCommand(words: readonly string[], deps: ResetCliDeps): CliResult {
  const args = parseResetVerifyArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${RESET_USAGE}\n` };
  }
  let stateDir: string | undefined;
  if (!args.offline) {
    try {
      stateDir = loadRuntimeConfig((deps.readConfig ?? readRuntimeConfigFile)(resolveConfigPath(deps.env))).stateDir;
    } catch (error) {
      return configRefusal(error);
    }
  }
  return runResetVerify(args, { stateDir, ...(deps.readReceiptFile === undefined ? {} : { readReceiptFile: deps.readReceiptFile }) });
}

export async function runResetCommand(words: readonly string[], deps: ResetCliDeps): Promise<CliResult> {
  if (words[0] === "verify") {
    return verifyCommand(words.slice(1), deps);
  }
  const args = parseResetArgs(words);
  if (args === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${RESET_USAGE}\n` };
  }
  let config: RuntimeConfig;
  try {
    config = loadRuntimeConfig((deps.readConfig ?? readRuntimeConfigFile)(resolveConfigPath(deps.env)));
  } catch (error) {
    return configRefusal(error);
  }
  const stateRoot = config.stateDir;
  try {
    if (args.kind === "status") {
      const entries = resetStatus(stateRoot, args.session);
      return { exitCode: 0, stdout: `${JSON.stringify({ resets: entries })}\n`, stderr: "" };
    }
    const sessionId = parseResetTarget(args.session);
    const entry = entryOfSession(stateRoot, sessionId);
    const now = deps.now ?? ((): Date => new Date());
    const context: ResetPortsContext = {
      env: deps.env,
      config,
      entry,
      stateRoot,
      socketPath: controlSocketPath(stateRoot),
      selection: selectionOf(entry.workspaceRoot),
      now,
      host: args.kind === "run" ? args.host : BINDING_RECEIPT_DEFAULT_HOST,
      inspectContainer: deps.inspectContainer ?? ((name) => inspectThroughPodman(deps.env, name)),
    };
    const fencing = args.kind === "run" || args.kind === "rollback" ? args.fence : undefined;
    const resetDeps: ResetDeps = {
      stateRoot,
      entry,
      ports: (deps.buildPorts ?? ((built) => productionPorts(deps, built)))(context),
      now,
      fence: () => {
        checkLocalLeaseFence({
          ...deps.fence,
          stateDir: stateRoot,
          sessionId,
          fence: fencing,
          operation: "reset",
          policyPath: defaultPolicyPath(stateRoot),
        });
      },
    };
    if (args.kind === "plan") {
      return planResult(await planReset(resetDeps, sessionId), args.json);
    }
    if (args.kind === "run") {
      const ran = await reported(deps, stateRoot, now, sessionId, () => runReset(resetDeps, sessionId, args.confirm));
      return outcomeResult(ran);
    }
    const rolledBack = await reported(deps, stateRoot, now, sessionId, () => rollbackReset(resetDeps, sessionId));
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ outcome: "rolled-back", resetId: rolledBack.journal.resetId, failure: rolledBack.journal.failure })}\n`,
      stderr: "",
    };
  } catch (error) {
    return refusal(error);
  }
}
