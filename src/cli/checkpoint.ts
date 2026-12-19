// realm checkpoint (RES-04, D19-6): the CLI over the workspace checkpoint library (src/session/checkpoint.ts).
// `create` snapshots the selected project's workspace and `restore` puts a checkpoint's tree back. The project is
// the canonical per-project session that realm status --workspace selects (selectionOf), and the state root is the
// state directory the runtime config names, read by the same loader the status path uses. Arguments are parsed before
// any config is read or any file is touched, so a usage error changes nothing. Every refusal is a catalogue code on
// stdout with its reason on stderr, the convention of the other subcommands.
//
// The project's entry is the trust anchor the library pins the workspace against. A registered project uses its
// registry entry unchanged. A project stopped with realm down has no entry and usually no daemon, so the command pins
// the workspace itself, in memory, by the rules realm up applies to an unknown project (pinStoppedProject: the policy
// workspaceRoots, the configured workspace root, the id check). The library takes the entry inside its request and
// verifies it against the directory before every copy and move, so the in-memory entry is the whole mechanism: the
// command writes no workspaces/<id>.json and removes none, and a crash leaves nothing behind.
//
// The library's sandboxRunning predicate proves the sandbox is stopped, in full on every call, in this order:
//   1. the daemon answers: state unbound is stopped, any other state is running. Any state the CLI does not recognise
//      is refused rather than assumed stopped;
//   2. there is no daemon (the control socket is absent or refuses the connection, DaemonAbsentError) and the entry was
//      pinned in memory: Podman holds neither a container named for the session nor one with its sandbox-name label.
//      A container in any state, an unresolvable or unreachable Podman, a failed or overlong call, or a listing that is
//      not empty or not well formed all leave the proof unfinished and refuse;
//   3. every other failure (a daemon that did not answer in time, an error or malformed reply, a connection dropped
//      mid-reply), and no daemon for a registered project, refuse with REALM_NOT_ACTIVE without consulting Podman.
// A daemon that exists but did not answer is never "no daemon": it may be running a sandbox.
//
// A sandbox start holds the session's checkpoint lock (src/lifecycle/controller.ts create and hydrate), so a checkpoint
// refused by a live start gets LOCK_CONFLICT, and a start refused by a checkpoint gets REALM_NOT_ACTIVE. A restore that
// begins after a start has settled still relies on the stopped-sandbox check, and a start that never settles holds the
// lock until it settles or the process exits.
//
// A cleanup that fails after the commit is one `warning:` line on stderr; the exit code stays 0.

import type { AuditEntryInput } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { isFencingToken } from "../core/lease-contract.js";
import { snapshotAdmissionFromPolicyFile, type SnapshotAdmission } from "../budgets/snapshot-admission.js";
import { loadPolicyFile } from "../core/policy.js";
import { withTimeout } from "../core/timeout.js";
import { DaemonAbsentError, type ControlSelection } from "../daemon/channel.js";
import { connectDaemon, selectionOf, type DaemonClient, type DaemonStatus } from "../daemon/client.js";
import { bindRoot, bindWorkspaceUnderPolicy, isInsideRoot, type PinnedRoot } from "../fs/root.js";
import { loadRuntimeConfig, type RuntimeConfig } from "../runtime/config.js";
import { readRuntimeConfigFile } from "../runtime/config-file.js";
import { defaultPolicyPath, podmanSocketPath, resolveConfigPath } from "../runtime/host-paths.js";
import { LibpodClient, type LibpodContainerSummary } from "../runtime/libpod-client.js";
import { OPENSHELL_SANDBOX_NAME_LABEL_KEY, realmSandboxName } from "../runtime/openshell.js";
import { type CheckpointResult, type CheckpointScope, type SandboxRunning } from "../session/checkpoint.js";
import { restoreRecorded, snapshotRecorded, takeBoundarySnapshot, type BoundaryResult } from "../session/checkpoint-lineage.js";
import { requestBoundarySnapshot } from "../daemon/boundary.js";
import {
  boundaryOutput,
  parseBoundaryArgs,
  parseLineageArgs,
  readReceiptDigest,
  runLineageCommand,
  type BoundaryArgs,
  type LineageArgs,
} from "./checkpoint-lineage.js";
import { duBytes, listCheckpointRecords, nodeFsSeams } from "../quotas/inventory.js";
import {
  checkQuotaFit,
  resolveQuotaLimits,
  type QuotaLimits,
} from "../quotas/quotas.js";
import { checkLocalLeaseFence, type LocalFenceInput } from "../session/lease-fence.js";
import { controlSocketPath, isSessionId, type EnvironmentLike } from "../session/paths.js";
import type { CliResult } from "./main.js";
import type { ReceiptAuthoritySource } from "./receipt-authority.js";
import { withSeamEvents } from "./receipt-seam.js";
import type { EventEmitter } from "../events/emitter.js";
import { emitCheckpointBoundary } from "../events/lifecycle-events.js";
import { parseRewindArgs, rewindCheckpointId } from "./checkpoint-rewind.js";
import { readWorkspaceEntry, workspaceEntryOf, type WorkspaceEntry } from "../session/workspace-registry.js";
import { lookupPairs, recordPair, type CheckpointPairInput } from "../session/pairs.js";

export const CHECKPOINT_USAGE =
  "realm checkpoint: usage: realm checkpoint create|restore --workspace <absolute path> --id <checkpointId>" +
  " | realm checkpoint boundary --workspace <absolute path> --phase <phase> [--label <label>] [--iteration <iteration>] [--receipt <absolute file>] [--fence <fencing token>]" +
  " | realm checkpoint restore --workspace <absolute path> --phase <phase> [--label <label>] [--iteration <iteration>]" +
  "realm checkpoint: usage: realm checkpoint create --workspace <absolute path> --id <checkpointId>" +
  " | realm checkpoint restore --workspace <absolute path> --id <checkpointId> [--fence <fencing token>]" +
  " | realm checkpoint boundary --workspace <absolute path> --phase <phase> [--label <label>] [--receipt <absolute file>] [--fence <fencing token>]" +
  " | realm checkpoint lineage (--workspace <absolute path> | --session <sessionId>) [--json]" +
  " | realm checkpoint verify (--workspace <absolute path> | --session <sessionId>) [--head <hash>]" +
  " | realm checkpoint pairs --graph <graphId>" +
  " | realm checkpoint record-pair --session <sessionId> --realm <snapshotId> --substrate <substrateId> [--graph <graphId>]";

// The bound on one Podman call of the stopped-sandbox proof, in milliseconds.
export const PODMAN_PROOF_TIMEOUT_MS = 10_000;

// The seams the command reads. CliDeps satisfies this shape, so the entry edge passes its own deps through.
export interface CheckpointDeps {
  readonly env: EnvironmentLike;
  // Reads the runtime config file (default readRuntimeConfigFile).
  readonly readConfig?: (path: string) => unknown;
  // Dials the control socket for the status call (default connectDaemon).
  readonly connect?: (socketPath: string, selection: ControlSelection) => DaemonClient;
  // Loads the policy file a project that has no registry entry is bound under (default loadPolicyFile).
  readonly readPolicy?: (path: string) => Policy;
  // The libpod inspect of the named container; resolves null for an absent one (default: the host Podman socket).
  readonly inspectContainer?: (containerName: string) => Promise<unknown>;
  // The filtered libpod listing, including stopped containers (default: the host Podman socket).
  readonly listContainersByLabel?: LibpodClient["listContainersByLabel"];
  // Asks the daemon for a boundary snapshot (default requestBoundarySnapshot). A daemon that is not there rejects with
  // DaemonAbsentError, and the command then runs the snapshot in this process, under the same stopped-sandbox proof.
  readonly requestBoundary?: typeof requestBoundarySnapshot;
  // The lease store, audit writer and clock of the session fence a restore and an in-process boundary snapshot pass (defaults:
  // the state directory's own). Test seams.
  readonly fence?: Pick<LocalFenceInput, "store" | "audit" | "clock">;
  // The clock, the receipt authority, the audit writer and the events sink of the boundary receipt check (default: the wall
  // clock and the state directory's own). Test seams.
  readonly now?: () => Date;
  readonly receiptAuthority?: ReceiptAuthoritySource;
  readonly receiptAudit?: (entry: AuditEntryInput) => void;
  readonly receiptEvents?: EventEmitter;
}

interface CheckpointArgs {
  readonly command: "create" | "restore";
  readonly workspace: string;
  readonly checkpointId: string;
  // The fencing token of the session's lease holder (E5, FF-S-10): a restore on a session with a live lease runs only under it.
  // Accepted for restore only.
  readonly fence?: number;
}

// The words after `checkpoint`: create or restore, then --workspace and --id, each given once, in either order, and for restore
// an optional --fence. A missing, duplicate or unknown flag, a relative workspace, an id outside the library's safe set or a
// fence that is not a positive integer is a usage error.
function parseCheckpointArgs(words: readonly string[]): CheckpointArgs | undefined {
  const [command, ...flags] = words;
  if (command !== "create" && command !== "restore") {
    return undefined;
  }
  if (flags.length % 2 !== 0 || flags.length < 4 || flags.length > (command === "restore" ? 6 : 4)) {
    return undefined;
  }
  const values = new Map<string, string>();
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index];
    const value = flags[index + 1];
    const known = flag === "--workspace" || flag === "--id" || (flag === "--fence" && command === "restore");
    if (flag === undefined || value === undefined || !known || values.has(flag)) {
      return undefined;
    }
    values.set(flag, value);
  }
  const workspace = values.get("--workspace");
  const checkpointId = values.get("--id");
  const fenceText = values.get("--fence");
  const fence = fenceText === undefined ? undefined : Number(fenceText);
  if (workspace === undefined || checkpointId === undefined) {
    return undefined;
  }
  // Absolute POSIX path by string operations, as the up, mcp and acp commands check it.
  if (!workspace.startsWith("/") || !isSessionId(checkpointId) || (fence !== undefined && !isFencingToken(fence))) {
    return undefined;
  }
  return { command, workspace, checkpointId, ...(fence === undefined ? {} : { fence }) };
}

// The checkpoint pair surfaces (R5): a graph lookup printing the pair set, and an
// imperative record-pair for order realm-first. No daemon is needed: both read only
// the configured state directory.
interface PairsArgs {
  readonly kind: "pairs";
  readonly graphId: string;
}

interface RecordPairArgs {
  readonly kind: "record-pair";
  readonly sessionId: string;
  readonly realmSnapshotId: string;
  readonly substrateCheckpointId: string;
  readonly graphId?: string;
}

function parsePairsArgs(words: readonly string[]): PairsArgs | RecordPairArgs | undefined {
  const [command, ...flags] = words;
  if (command === "pairs") {
    const [flag, value] = flags;
    if (flags.length !== 2 || flag !== "--graph" || value === undefined || !isSessionId(value)) {
      return undefined;
    }
    return { kind: "pairs", graphId: value };
  }
  if (command === "record-pair") {
    if (flags.length !== 6 && flags.length !== 8) {
      return undefined;
    }
    const kv = new Map<string, string>();
    for (let i = 0; i + 1 < flags.length; i += 2) {
      const flag = flags[i];
      const value = flags[i + 1];
      if (flag === undefined || value === undefined || kv.has(flag)) {
        return undefined;
      }
      kv.set(flag, value);
    }
    const sessionId = kv.get("--session");
    const realmSnapshotId = kv.get("--realm");
    const substrateCheckpointId = kv.get("--substrate");
    const graphId = kv.get("--graph");
    if (sessionId === undefined || realmSnapshotId === undefined || substrateCheckpointId === undefined) {
      return undefined;
    }
    if (!isSessionId(sessionId) || !isSessionId(realmSnapshotId) || !isSessionId(substrateCheckpointId)) {
      return undefined;
    }
    if (graphId !== undefined && !isSessionId(graphId)) {
      return undefined;
    }
    for (const key of kv.keys()) {
      if (key !== "--session" && key !== "--realm" && key !== "--substrate" && key !== "--graph") {
        return undefined;
      }
    }
    return {
      kind: "record-pair",
      sessionId,
      realmSnapshotId,
      substrateCheckpointId,
      ...(graphId === undefined ? {} : { graphId }),
    };
  }
  return undefined;
}


// The catalogue code and reason for a failure; a non-RealmError maps to SCHEMA_INVALID, as failureFor does in main.ts.
function refusal(error: unknown): CliResult {
  const code: ErrorCode = error instanceof RealmError ? error.code : "SCHEMA_INVALID";
  return { exitCode: 1, stdout: `${code}\n`, stderr: `${ERROR_CATALOGUE[code].reason}\n` };
}

// The runtime config, through the loader the status path uses. Absent or invalid config yields the loader's catalogue
// code, so the command refuses with usage (exit 2) and prints that code.
function configOf(deps: CheckpointDeps): { readonly config: RuntimeConfig } | { readonly code: ErrorCode } {
  try {
    return { config: loadRuntimeConfig((deps.readConfig ?? readRuntimeConfigFile)(resolveConfigPath(deps.env))) };
  } catch (error) {
    return { code: error instanceof RealmError ? error.code : "SCHEMA_INVALID" };
  }
}

// The entry for a project that has no registry entry, built in memory and written nowhere. It applies the rules realm up
// applies to an unknown project (resolveSelection in src/daemon/sessions.ts) with the same functions: the path must bind
// under the policy workspaceRoots and lie inside the configured workspace root (POLICY_DENIED), and the id must be the
// one the bound path derives (SCHEMA_INVALID).
export function pinStoppedProject(selection: ControlSelection, policy: Policy, ceiling: PinnedRoot): WorkspaceEntry {
  const pinned = bindWorkspaceUnderPolicy(policy.workspaceRoots, selection.workspaceRoot);
  if (!isInsideRoot(ceiling, pinned.realPath)) {
    throw makeRealmError("POLICY_DENIED");
  }
  return workspaceEntryOf(pinned, selection.sessionId);
}

// The libpod calls through the host Podman socket. An unresolvable socket rejects, so the proof stays unfinished.
async function inspectThroughPodman(env: EnvironmentLike, containerName: string): Promise<unknown> {
  const socketPath = podmanSocketPath(env);
  if (socketPath === undefined) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  return new LibpodClient(socketPath).inspectContainer(containerName);
}

async function listThroughPodman(env: EnvironmentLike, key: string, value: string): Promise<LibpodContainerSummary[]> {
  const socketPath = podmanSocketPath(env);
  if (socketPath === undefined) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  return new LibpodClient(socketPath).listContainersByLabel(key, value);
}
// The refusal when no state directory can be resolved: usage, exit 2, with the loader's catalogue code.
function configRefusal(code: ErrorCode): CliResult {
  return {
    exitCode: 2,
    stdout: "",
    stderr: `realm checkpoint: cannot resolve a state directory (the realm config file under an absolute XDG_CONFIG_HOME or HOME must be present and valid) (${code})\n`,
  };
}

// lineage and verify read the lineage file under the state directory: no daemon, no sandbox.
function runLineage(args: LineageArgs, deps: CheckpointDeps): CliResult {
  const resolved = configOf(deps);
  if (!("config" in resolved)) {
    return configRefusal(resolved.code);
  }
  try {
    return runLineageCommand(args, resolved.config.stateDir);
  } catch (error) {
    return refusal(error);
  }
}

// The boundary snapshot through a daemon that answers. Undefined when no daemon is there, so the caller runs it in this
// process; every other outcome, a refusal included, is the command's result.
async function boundaryViaDaemon(
  deps: CheckpointDeps,
  stateRoot: string,
  selection: ControlSelection,
  args: BoundaryArgs,
): Promise<CliResult | undefined> {
  try {
    const result = await (deps.requestBoundary ?? requestBoundarySnapshot)(controlSocketPath(stateRoot), selection, {
      phase: args.phase,
      ...(args.label === undefined ? {} : { label: args.label }),
      ...(args.iteration === undefined ? {} : { iteration: args.iteration }),
      ...(args.receiptDigest === undefined ? {} : { receiptDigest: args.receiptDigest }),
    }, args.fence);
    return boundaryOutput(result);
  } catch (error) {
    return error instanceof DaemonAbsentError ? undefined : refusal(error);
  }
}

// The checkpoint pair surfaces (R5): a lookup prints the pair set for a graph as JSON; record-pair writes one
// realm-first pair and prints it back. Both need only the state directory, never the daemon.
function runPairsCommand(args: PairsArgs | RecordPairArgs, deps: CheckpointDeps): CliResult {
  const resolved = configOf(deps);
  if (!("config" in resolved)) {
    return configRefusal(resolved.code);
  }
  const { stateDir } = resolved.config;
  try {
    if (args.kind === "pairs") {
      const pairs = lookupPairs(stateDir, { graphId: args.graphId });
      return { exitCode: 0, stdout: `${JSON.stringify({ graphId: args.graphId, pairs, count: pairs.length })}\n`, stderr: "" };
    }
    const pair: CheckpointPairInput = {
      substrateCheckpointId: args.substrateCheckpointId,
      realmSnapshotId: args.realmSnapshotId,
      order: "realm-first",
      ...(args.graphId === undefined ? {} : { graphId: args.graphId }),
    };
    const record = recordPair(stateDir, args.sessionId, pair);
    return { exitCode: 0, stdout: `${JSON.stringify(record)}\n`, stderr: "" };
  } catch (error) {
    return refusal(error);
  }
}

export async function runCheckpointCommand(words: readonly string[], deps: CheckpointDeps): Promise<CliResult> {
  const pairsArgs = parsePairsArgs(words);
  if (pairsArgs !== undefined) {
    return runPairsCommand(pairsArgs, deps);
  }
  const lineageArgs = parseLineageArgs(words);
  if (lineageArgs !== undefined) {
    return runLineage(lineageArgs, deps);
  }
  const rewind = parseRewindArgs(words);
  const direct = rewind === undefined ? (parseBoundaryArgs(words) ?? parseCheckpointArgs(words)) : undefined;
  const workspace = rewind?.workspace ?? direct?.workspace;
  if (workspace === undefined) {
    return { exitCode: 2, stdout: "", stderr: `${CHECKPOINT_USAGE}\n` };
  }
  const resolved = configOf(deps);
  if (!("config" in resolved)) {
    return configRefusal(resolved.code);
  }
  const { config } = resolved;
  const stateRoot = config.stateDir;
  // The same selection realm status --workspace makes: the canonical root and the session it maps to.
  let selection: ControlSelection;
  try {
    selection = selectionOf(workspace);
  } catch (error) {
    return refusal(error);
  }
  // A rewind by phase is a restore of the checkpoint its boundary names.
  let parsed: CheckpointArgs | BoundaryArgs;
  if (rewind !== undefined) {
    try {
      parsed = { command: "restore", workspace: rewind.workspace, checkpointId: rewindCheckpointId(stateRoot, selection.sessionId, rewind) };
    } catch (error) {
      return refusal(error);
    }
  } else if (direct !== undefined) {
    parsed = direct;
  } else {
    return { exitCode: 2, stdout: "", stderr: `${CHECKPOINT_USAGE}\n` };
  }
  // A receipt is read and checked against the selected project before anything else happens.
  let args: CheckpointArgs | BoundaryArgs = parsed;
  if (parsed.command === "boundary" && parsed.receiptFile !== undefined) {
    try {
      args = {
        ...parsed,
        receiptDigest: readReceiptDigest(parsed.receiptFile, selection, {
          stateDir: stateRoot,
          now: deps.now ?? (() => new Date()),
          authority: deps.receiptAuthority,
          audit: deps.receiptAudit,
          events: deps.receiptEvents,
        }),
      };
    } catch (error) {
      return refusal(error);
    }
  }
  // A registered project uses its entry as it is. An unregistered one (the usual state after realm down) is pinned in
  // memory under the policy and the workspace root, before the daemon is touched; nothing is written either way.
  let entry: WorkspaceEntry;
  let pinnedInMemory = false;
  try {
    const registered = readWorkspaceEntry(stateRoot, selection.sessionId);
    if (registered === null) {
      const policy = (deps.readPolicy ?? loadPolicyFile)(defaultPolicyPath(stateRoot));
      entry = pinStoppedProject(selection, policy, bindRoot(config.workspaceRoot));
      pinnedInMemory = true;
    } else {
      entry = registered;
    }
  } catch (error) {
    return refusal(error);
  }
  if (args.command === "boundary") {
    const answered = await boundaryViaDaemon(deps, stateRoot, selection, args);
    if (answered !== undefined) {
      return answered;
    }
  }
  // The lease fence (E5, FF-S-10): a restore, and a boundary snapshot taken in this process (no daemon answered), change the
  // session's workspace or checkpoint tree, so a live lease admits them only under the holder's fencing token.
  if (args.command !== "create") {
    try {
      checkLocalLeaseFence({
        ...deps.fence,
        stateDir: stateRoot,
        sessionId: selection.sessionId,
        fence: args.fence,
        operation: args.command === "restore" ? "checkpoint-restore" : "checkpoint-boundary",
        policyPath: defaultPolicyPath(stateRoot),
        ...(deps.readPolicy === undefined ? {} : { readPolicy: deps.readPolicy }),
      });
    } catch (error) {
      return refusal(error);
    }
  }
  let client: DaemonClient;
  try {
    client = (deps.connect ?? connectDaemon)(controlSocketPath(stateRoot), selection);
  } catch {
    return refusal(makeRealmError("REALM_NOT_ACTIVE"));
  }
  const podman: PodmanProof | undefined = pinnedInMemory
    ? {
        inspectContainer: deps.inspectContainer ?? ((containerName) => inspectThroughPodman(deps.env, containerName)),
        listContainersByLabel:
          deps.listContainersByLabel ?? ((key, value) => listThroughPodman(deps.env, key, value)),
      }
    : undefined;
  // The create and boundary snapshots are held to the policy's diskMb (E15); restore copies back what a checkpoint holds and is not.
  let admit: SnapshotAdmission | undefined;
  try {
    admit =
      args.command === "restore"
        ? undefined
        : snapshotAdmissionFromPolicyFile({
            stateDir: stateRoot,
            sessionId: entry.sessionId,
            workspaceRoot: entry.workspaceRoot,
            policyPath: defaultPolicyPath(stateRoot),
            ...(deps.readPolicy === undefined ? {} : { readPolicy: deps.readPolicy }),
          });
  } catch (error) {
    client.close();
    return refusal(error);
  }
  const reportBoundary = (result: BoundaryResult): void => {
    withSeamEvents({ stateDir: stateRoot, events: deps.receiptEvents, now: deps.now ?? ((): Date => new Date()) }, (events) => {
      emitCheckpointBoundary(events, selection.sessionId, result);
    });
  };
  return runAgainstDaemon(client, args, entry, stateRoot, podman, resolveQuotaLimits(config), admit, reportBoundary);
}

// The Podman calls of the daemonless proof. They exist only for an entry pinned in memory.
interface PodmanProof {
  readonly inspectContainer: (containerName: string) => Promise<unknown>;
  readonly listContainersByLabel: LibpodClient["listContainersByLabel"];
}

// The inspect of the session's sandbox container: null when Podman holds none. Any failure or an overlong call rejects,
// so the proof stays unfinished.
async function containerOf(
  inspectContainer: (containerName: string) => Promise<unknown>,
  sessionId: string,
): Promise<unknown> {
  return withTimeout(
    Promise.resolve().then(() => inspectContainer(realmSandboxName(sessionId))),
    PODMAN_PROOF_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
}

// The listing of containers that carry the session's sandbox-name label, stopped ones included. Any failure or an
// overlong call rejects.
async function labelledContainersOf(
  listContainersByLabel: LibpodClient["listContainersByLabel"],
  sessionId: string,
): Promise<unknown> {
  return withTimeout(
    Promise.resolve().then(() => listContainersByLabel(OPENSHELL_SANDBOX_NAME_LABEL_KEY, realmSandboxName(sessionId))),
    PODMAN_PROOF_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
}

// The library's predicate for a stopped sandbox. The daemon is the first proof. Only when the daemon is absent and the
// entry was pinned in memory does the Podman proof decide: no container of the name, and an empty listing of the label.
// Anything else refuses.
async function runAgainstDaemon(
  client: DaemonClient,
  args: CheckpointArgs | BoundaryArgs,
  entry: WorkspaceEntry,
  stateRoot: string,
  podman: PodmanProof | undefined,
  quota: QuotaLimits,
  admit: SnapshotAdmission | undefined,
  onBoundary: (result: BoundaryResult) => void,
): Promise<CliResult> {
  // A property, not a let: the closure below sets it, and a narrowed local would read as constant at the catch.
  const state = { proofFailed: false };
  const sandboxRunning: SandboxRunning = async () => {
    try {
      const status: DaemonStatus = await client.status();
      return status.snapshot.state !== "unbound";
    } catch (error) {
      state.proofFailed = true;
      if (error instanceof DaemonAbsentError && podman !== undefined) {
        if ((await containerOf(podman.inspectContainer, entry.sessionId)) !== null) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        const listed = await labelledContainersOf(podman.listContainersByLabel, entry.sessionId);
        if (!Array.isArray(listed) || listed.length !== 0) {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        state.proofFailed = false;
        return false;
      }
      throw error;
    }
  };
  try {
    // Pre-flight: the proof must finish before the library writes anything, so an unproven sandbox refuses here.
    await sandboxRunning(entry.sessionId);
    return await runLibrary(args, { entry, stateRoot, sandboxRunning }, quota, admit, onBoundary);
  } catch (error) {
    // The library maps a throwing predicate to REALM_NOT_ACTIVE. Here the proof is the thing that could not finish,
    // so the refusal is the not-active code whatever the library reported.
    return refusal(state.proofFailed ? makeRealmError("REALM_NOT_ACTIVE") : error);
  } finally {
    client.close();
  }
}

// The bound on one quota-advice inventory read, in milliseconds. Advice is best-effort: it must
// never hold the refusal open.
const QUOTA_ADVICE_TIMEOUT_MS = 10_000;

// Refuse-plus-advise for a quota refusal: the catalogue code on stdout with its reason, plus the
// breached cap and its remedy on stderr. Only a create that is still over cap after hold-protected
// eviction gets advice; any other POLICY_DENIED keeps the plain refusal, and a failed inventory
// read does too.
async function quotaRefusal(
  stateRoot: string,
  sessionId: string,
  quota: QuotaLimits,
): Promise<CliResult | undefined> {
  const code = "POLICY_DENIED" as const;
  const plain: CliResult = {
    exitCode: 1,
    stdout: `${code}\n`,
    stderr: `${ERROR_CATALOGUE[code].reason}\n`,
  };
  let records: readonly { readonly bytes: number; readonly complete: boolean }[];
  let stateBytes: number;
  try {
    [records, stateBytes] = await withTimeout(
      Promise.all([listCheckpointRecords(stateRoot, sessionId), duBytes(stateRoot, nodeFsSeams)]),
      QUOTA_ADVICE_TIMEOUT_MS,
      code,
    );
  } catch {
    return plain;
  }
  const committed = records.filter((record) => record.complete);
  const breach = checkQuotaFit({
    sessionId,
    checkpointCount: committed.length + 1,
    checkpointBytes: committed.reduce((sum, record) => sum + record.bytes, 0),
    stateBytes,
    limits: quota,
  });
  if (breach === undefined) {
    return undefined;
  }
  return { ...plain, stderr: `${plain.stderr}${breach.advice}\n` };
}

// Runs the library operation for the scope and formats its result. A refusal is thrown for the caller to map,
// except a quota refusal on create, which carries its advice.
async function runLibrary(
  args: CheckpointArgs | BoundaryArgs,
  scope: CheckpointScope,
  quota: QuotaLimits,
  admit: SnapshotAdmission | undefined,
  onBoundary: (result: BoundaryResult) => void,
): Promise<CliResult> {
  if (args.command === "restore") {
    const result: CheckpointResult = await restoreRecorded({ ...scope, checkpointId: args.checkpointId });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ command: args.command, checkpointId: args.checkpointId, entries: result.manifest.entries.length })}\n`,
      // One stderr line per cleanup warning. The commit held, so the exit code stays 0.
      stderr: result.warnings.map((warning) => `warning: ${warning}\n`).join(""),
    };
  }
  try {
    if (args.command === "boundary") {
      const taken = await takeBoundarySnapshot({
        ...scope,
        quota,
        ...(admit === undefined ? {} : { admit }),
        phase: args.phase,
        ...(args.label === undefined ? {} : { label: args.label }),
        ...(args.iteration === undefined ? {} : { iteration: args.iteration }),
        ...(args.receiptDigest === undefined ? {} : { receiptDigest: args.receiptDigest }),
      });
      // This process took the snapshot, so it reports it (the daemon reports the ones it takes).
      onBoundary(taken);
      return boundaryOutput(taken);
    }
    const result: CheckpointResult = await snapshotRecorded({
      ...scope,
      checkpointId: args.checkpointId,
      quota,
      ...(admit === undefined ? {} : { admit }),
    });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ command: args.command, checkpointId: args.checkpointId, entries: result.manifest.entries.length })}\n`,
      // One stderr line per cleanup warning. The commit held, so the exit code stays 0.
      stderr: result.warnings.map((warning) => `warning: ${warning}\n`).join(""),
    };
  } catch (error) {
    if (error instanceof RealmError && error.code === "POLICY_DENIED") {
      const advised = await quotaRefusal(scope.stateRoot, scope.entry.sessionId, quota);
      if (advised !== undefined) {
        return advised;
      }
    }
    throw error;
  }
}
