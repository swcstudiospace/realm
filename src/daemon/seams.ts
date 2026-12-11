// The daemon's production seams and their helpers: the options a handle is built from, the default execution,
// the libpod client and the AgentOS supervisors, the control socket file and its liveness probe, and the selection, status
// and refusal helpers of the control dispatch. startDaemon and buildDaemonHandle compose them; this module reads no process
// environment.

import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AnchorPublisher, CheckpointLedger } from "../audit/checkpoint-chain.js";
import type { Policy, PolicyMode } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { ExecutionService } from "../core/ports.js";
import type { StateSnapshot } from "../core/state-machine.js";
import { displayStatus, type DisplayStatus } from "../core/status.js";
import { dialWithin, sleep, withTimeout } from "../core/timeout.js";
import { duBytes, listCheckpointRecords, nodeFsSeams, type CheckpointRecord, type FsSeams } from "../quotas/inventory.js";
import {
  projectCheckpointExhaustion,
  resolveQuotaLimits,
  type QuotaInput,
  type SessionQuotaUsage,
} from "../quotas/quotas.js";
import { AgentOsSupervisor, type AgentOsDriver } from "../runtime/agentos.js";
import type { RuntimeConfig } from "../runtime/config.js";
import { LibpodClient } from "../runtime/libpod-client.js";
import type { OpenShellRunner } from "../runtime/openshell.js";
import { SessionExecution, type SessionContainers, type SupervisorFor } from "../runtime/session-execution.js";
import { checkpointSessionDirOf, type EnvironmentLike } from "../session/paths.js";
import { isControlErrorDetail, type ControlId, type ControlReply, type ControlSelection } from "./channel.js";
import { codeOf, type SessionEntry } from "./sessions.js";
import { readAuditHead } from "../audit/chain.js";
import { AnchorError } from "../audit/anchor.js";
import {
  binaryDigestsDigest,
  doctorDigest,
  headPinDigest,
  heartbeatDigest,
  hostBootHeadDigest,
  metricsDigest,
  principalBatchDigest,
  rollbackReceiptDigest,
  type BinaryDigestPair,
  type DoctorDigestEntry,
  type PrincipalBatchEntry,
  type RollbackReceiptDigestInput,
  type AnchorJobKind,
} from "../audit/anchor-digests.js";
import type { MetricsSnapshot } from "../observe/metrics.js";

// Default bound for one AgentOS driver call in the production supervisor. The
// only purpose is to keep a hung driver from hanging daemon startup; the
// controller still enforces the policy startup budget around the whole path.
// The supervisor wraps every driver call in this budget, and a sandbox create takes tens of seconds. It
// must exceed the driver's create budget (AGENTOS_START_TIMEOUT_MS in main.ts, 180 s) with margin.
const AGENTOS_CALL_TIMEOUT_MS = 200_000;

export interface BuildDaemonHandleOptions {
  readonly runtimeInput: unknown;
  readonly policyPath: string;
  readonly policy?: Policy;
  readonly sessionId: string;
  // Adapter seam (P6-D12). When exec is omitted the production
  // adapter is built from the seams below; tests inject the existing fakes here.
  readonly exec?: ExecutionService;
  readonly runOpenShell?: OpenShellRunner;
  readonly clock?: () => Date;
  // Production construction seams, used only when exec is omitted.
  readonly libpod?: SessionContainers;
  readonly libpodSocketPath?: string;
  readonly agentosFor?: SupervisorFor;
  readonly agentosDriver?: AgentOsDriver;
  // Host environment filtered to OPENSHELL_ENV_NAMES for the runner (never
  // read from the process: this module reads no environment).
  readonly env?: EnvironmentLike;
  // The three roots from config.json (runtimeRootsOf). The driver reads the same file. A stale REALM_DRIVER_*_ROOT
  // variable is ignored. Without a root a session create is refused before any libpod call.
  readonly secretRoot?: string;
  readonly sandboxStateRoot?: string;
  // Host readers of the create-time conformance proof: the container's OCI config text and its /proc status. Absent, the host
  // reads are used. The startup adoption verdict takes the same readers.
  readonly readOciConfig?: (path: string) => string;
  readonly readProcStatus?: (pid: number) => string;
  // The bound of one session's teardown in milliseconds. Defaults to TEARDOWN_TIMEOUT_MS. A test injects a small value; production never sets it.
  readonly teardownTimeoutMs?: number;
  // Explicit operator opt-in to accept a rootful Podman (REALM_ALLOW_ROOTFUL_PODMAN="1"). Absent, the hardening binding
  // carries the libpod rootless flag unchanged. Passed through to SessionExecution and the adoption verdict.
  readonly allowRootfulPodman?: boolean;
  // The cross-process workspace binding wait budget (upLockWaitMs for up). Absent, a held binding
  // refuses with LOCK_CONFLICT, never waits.
  readonly bindingWaitMs?: number;
  // The async anchor publisher for the tool-call checkpoint ledger (n2-3), built by
  // the daemon entry from the operator's anchor key. Absent, anchor jobs are
  // recorded and stay pending.
  readonly anchorPublisher?: AnchorPublisher;
  // The session's anchor pseudonym resolver (Phase 92), built by the daemon entry for the
  // daemon-keypair publisher. Absent, anchor jobs keep their sessionId-bearing record shape.
  readonly anchorPseudonymOf?: (sessionId: string) => string | undefined;
}

// The report of status, up and down. `notice` is present only after a startup reap that destroyed something, so a reply with
// nothing destroyed has no `notice` key.
interface StatusReport {
  readonly snapshot: StateSnapshot;
  readonly display: DisplayStatus;
  readonly mode: PolicyMode;
  readonly notice?: string;
}

// The reply of status, up and down: the report of the selected session, with the realpath of the root the selection names and
// the session id it maps to.
export interface StatusResult extends StatusReport {
  readonly boundRoot: string;
  readonly sessionId: string;
  // The per-project quota line (Phase 62). Present only when the inventory read finished inside
  // the bound; an unreadable or overlong walk omits it and never fails the status.
  readonly usage?: SessionQuotaUsage;
}

export function statusResult(snapshot: StateSnapshot, mode: PolicyMode, notice: string | undefined): StatusReport {
  return {
    snapshot,
    display: displayStatus(snapshot),
    mode,
    ...(notice === undefined ? {} : { notice }),
  };
}

// The bound on one status usage read, in milliseconds. Usage is informational: it must never
// hold the status reply open.
const STATUS_USAGE_TIMEOUT_MS = 5_000;

// How long one raw usage walk is reused, in milliseconds. Status polls arrive far more often than
// checkpoint trees change, and a walk over a large tree can outlive the per-caller bound below: without
// sharing, every poll launched a fresh unbounded recursive walk and overlapping walks saturated the
// daemon. Callers within the cooldown share the in-flight or completed walk instead of starting another.
const USAGE_WALK_COOLDOWN_MS = 60_000;

// The raw result of one usage walk: the records and the session checkpoint bytes, before any
// per-caller limits or projection. Only this raw shape is cached, never a projected usage,
// so each caller still applies its own quotas and nowMs to the shared walk.
interface RawSessionUsageWalk {
  readonly records: readonly CheckpointRecord[];
  readonly checkpointBytes: number;
}

interface UsageWalkEntry {
  readonly startedAtMs: number;
  readonly promise: Promise<RawSessionUsageWalk>;
}

// In-flight and recently completed raw walks, keyed by stateDir and sessionId. An entry past the
// cooldown is replaced on the next call for its key and pruned opportunistically when a new walk
// starts, so the map stays bounded by the sessions walked within one cooldown window.
const usageWalks = new Map<string, UsageWalkEntry>();

// Best-effort per-session quota usage for the status reply (Phase 62). Never throws and never
// fails the status: an unreadable inventory or an overlong walk omits the usage. nowMs is a
// parameter so tests stay hermetic. The raw walk is single-flight per session: concurrent polls
// and polls within USAGE_WALK_COOLDOWN_MS of a walk start share that walk, while each caller
// still computes its own limits and projection from the shared raw result with its own nowMs.
// The per-caller bound is unchanged: a caller that times out omits the usage while the shared
// walk continues for the next caller.
export async function sessionQuotaUsage(
  stateDir: string,
  quotas: QuotaInput,
  sessionId: string,
  nowMs: number,
  seams: FsSeams = nodeFsSeams,
): Promise<SessionQuotaUsage | undefined> {
  try {
    const key = `${stateDir}\0${sessionId}`;
    let entry = usageWalks.get(key);
    if (entry === undefined || nowMs - entry.startedAtMs >= USAGE_WALK_COOLDOWN_MS) {
      for (const [otherKey, other] of usageWalks) {
        if (nowMs - other.startedAtMs >= USAGE_WALK_COOLDOWN_MS) {
          usageWalks.delete(otherKey);
        }
      }
      const promise = Promise.all([
        listCheckpointRecords(stateDir, sessionId, seams),
        duBytes(checkpointSessionDirOf(stateDir, sessionId), seams),
      ]).then(([records, checkpointBytes]): RawSessionUsageWalk => ({ records, checkpointBytes }));
      entry = { startedAtMs: nowMs, promise };
      usageWalks.set(key, entry);
      promise.catch(() => {
        if (usageWalks.get(key) === entry) {
          usageWalks.delete(key);
        }
      });
    }
    const { records, checkpointBytes } = await withTimeout(
      entry.promise,
      STATUS_USAGE_TIMEOUT_MS,
      "TOOL_TIMEOUT",
    );
    const committed = records.filter((record) => record.complete);
    const limits = resolveQuotaLimits(quotas);
    return {
      checkpoints: committed.length,
      checkpointBytes,
      limits,
      projection: projectCheckpointExhaustion(
        committed,
        limits.maxCheckpointBytesPerSession,
        nowMs,
      ),
    };
  } catch {
    return undefined;
  }
}

// The selection a selected method must carry. parseControlSelection guarantees it for every such method.
export function requireSelection(selection: ControlSelection | null): ControlSelection {
  if (selection === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return selection;
}

// The workspace root an up names. parseControlSelection has checked its shape.
export function workspaceRootOf(params: unknown): string {
  if (
    typeof params === "object" &&
    params !== null &&
    "workspaceRoot" in params &&
    typeof params.workspaceRoot === "string"
  ) {
    return params.workspaceRoot;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The runtime input of one session's handle: the daemon's own, with the session's pinned directory as its workspace root.
export function runtimeInputAt(runtimeInput: unknown, workspaceRoot: string): unknown {
  if (typeof runtimeInput !== "object" || runtimeInput === null || Array.isArray(runtimeInput)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { ...runtimeInput, workspaceRoot };
}

// The refusal reply for a thrown error: its catalogue code, plus the cause code when the error has one, plus its
// detail when the error carries one as a bounded printable-ASCII string. An invalid detail is omitted, never
// forwarded, so the refusal still reaches the operator with its code alone.
export function refusalReply(id: ControlId | null, error: unknown): ControlReply {
  const wireError: { code: ErrorCode; causeCode?: ErrorCode; detail?: string } = { code: codeOf(error) };
  if (error instanceof RealmError && error.causeCode !== undefined) {
    wireError.causeCode = error.causeCode;
  }
  const detail: unknown = error instanceof RealmError && "detail" in error ? error.detail : undefined;
  if (isControlErrorDetail(detail)) {
    wireError.detail = detail;
  }
  return { id, error: wireError };
}

// Removes the control socket file. A failure is returned as SCHEMA_INVALID, the refusal every other filesystem
// failure in this module uses, so it is never dropped.
export function removeSocketFile(socketPath: string): RealmError | undefined {
  try {
    rmSync(socketPath, { force: true });
    return undefined;
  } catch {
    return makeRealmError("SCHEMA_INVALID");
  }
}

// The supervisors of one driver, one per session. Each is built on the session's first use and returned for that session from
// then on, so a session's supervision state is one object, shared by the execution path and the doctor probe.
export function supervisorsOver(driver: AgentOsDriver): SupervisorFor {
  const supervisors = new Map<string, AgentOsSupervisor>();
  return (sessionId: string): AgentOsSupervisor => {
    const existing = supervisors.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const made = new AgentOsSupervisor({
      driver,
      sessionId,
      callTimeoutMs: AGENTOS_CALL_TIMEOUT_MS,
      random: Math.random,
      sleep,
      now: () => Date.now(),
    });
    supervisors.set(sessionId, made);
    return made;
  };
}

// The libpod client both entry points build: the caller's, or one over libpodSocketPath when the caller names a socket
// instead, and undefined when neither is given. startDaemon and defaultExec share it, so both reach the same socket.
export function libpodOf(options: {
  readonly libpod?: SessionContainers;
  readonly libpodSocketPath?: string;
  readonly allowRootfulPodman?: boolean;
}): SessionContainers | undefined {
  return options.libpod ??
    (options.libpodSocketPath !== undefined
      ? new LibpodClient(options.libpodSocketPath, {
          ...(options.allowRootfulPodman !== undefined ? { allowRootfulPodman: options.allowRootfulPodman } : {}),
        })
      : undefined);
}

export function defaultExec(
  config: RuntimeConfig,
  policy: Policy,
  options: BuildDaemonHandleOptions,
  runOpenShell: OpenShellRunner,
): ExecutionService {
  const libpod = libpodOf(options);
  if (libpod === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const agentosFor =
    options.agentosFor ?? (options.agentosDriver !== undefined ? supervisorsOver(options.agentosDriver) : undefined);
  // No driver and no supervisor leaves AgentOS unbound: SessionExecution then refuses every runtime-touching
  // call with AGENTOS_NOT_CONFIGURED, so the handle still builds.
  return new SessionExecution({
    libpod,
    runner: runOpenShell,
    ...(agentosFor !== undefined ? { agentosFor } : {}),
    ...(options.allowRootfulPodman !== undefined ? { allowRootfulPodman: options.allowRootfulPodman } : {}),
    ...(options.secretRoot !== undefined ? { secretRoot: options.secretRoot } : {}),
    ...(options.sandboxStateRoot !== undefined ? { sandboxStateRoot: options.sandboxStateRoot } : {}),
    ...(options.readOciConfig !== undefined ? { readOciConfig: options.readOciConfig } : {}),
    ...(options.readProcStatus !== undefined ? { readProcStatus: options.readProcStatus } : {}),
    config: {
      image: config.image,
      stateDir: config.stateDir,
    },
    egressAllow: policy.egressAllow,
  });
}

// Dials a Unix socket and closes it at once, mirroring the doctor default
// (checks.ts). Rejects on refusal or a missing socket with the socket's error,
// and with PODMAN_MACHINE_DOWN when no connection completes within timeoutMs.
export async function defaultConnectSocket(socketPath: string, timeoutMs: number): Promise<void> {
  const socket = await dialWithin(socketPath, timeoutMs, "PODMAN_MACHINE_DOWN");
  socket.destroy();
}

// What a probe of the control socket path found. "alive": a connection completed, so a live owner answers. "absent": nothing
// listens there (a refused connection or a missing path), so the path is stale and may be removed. "timeout": no connection
// completed within the bound. "unknown": any other dial failure, such as EAGAIN from a full accept backlog. Only "absent"
// proves that no owner holds the path (the same rule as isListening in src/runtime/driver/server.ts).
export type SocketProbe = "alive" | "absent" | "timeout" | "unknown";

// Probes the control socket path. dialWithin rejects with a RealmError only on a timeout; any other failure arrives as the
// socket's own Error, whose code says why the dial failed. The dial is a parameter so a test can fail it deterministically.
export function probeSocketAlive(
  socketPath: string,
  timeoutMs: number,
  dial: typeof dialWithin = dialWithin,
): Promise<SocketProbe> {
  return dial(socketPath, timeoutMs, "DAEMON_START_TIMEOUT").then(
    (socket): SocketProbe => {
      socket.destroy();
      return "alive";
    },
    (error: unknown): SocketProbe => {
      if (error instanceof RealmError) {
        return "timeout";
      }
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return code === "ECONNREFUSED" || code === "ENOENT" ? "absent" : "unknown";
    },
  );
}

// Phase 93 cadence sources the daemon does not own. Each returns redacted facts
// only (doctor rows, binary name+sha256 pairs, rollback receipt facts, principal
// segment roots); absent, that digest is simply not enqueued. Production wiring
// (daemon/main.ts supplies binaryDigestsOf and doctorChecksOf, startup snapshots
// from doctor/checks-host.ts hostBinaryDigests and one doctor runChecks run, and
// enables the cadence only in daemon-keypair mode) is recorded in
// docs/integration/monitoring-tee.md, "Production wiring status". The principal
// batch stays seam-only: no producer of its did-to-segment-root input exists (see
// that note's Tier B deferral). Rollback receipts are not polled through a cadence
// source: they are enqueued event-driven by enqueueRollbackReceiptDigest below on
// rollback-execute success. Equivocation likewise has no cadence source: its
// builder is reached only through the offline audit-verify path.
export interface AnchorCadenceSources {
  readonly doctorChecksOf?: () => readonly DoctorDigestEntry[];
  readonly binaryDigestsOf?: () => readonly BinaryDigestPair[];
  readonly rollbackReceiptsOf?: (sessionId: string) => readonly RollbackReceiptDigestInput[];
  readonly principalBatchOf?: (sessionId: string) => readonly PrincipalBatchEntry[];
}

// The publish cadence (Phase 93): a daemon-level timer that enqueues each tick's
// redacted digests through the Phase 92 queue. Per-session facts (heartbeat,
// head-pin, principal batch, rollback receipts) go to that session's ledger;
// daemon-global facts (metrics, host-boot head, doctor, binary digests) go to the
// first admitted session's ledger only, so one tick mints one job per kind.
// Every enqueue is fail-closed: no pseudonym means no cadence job for that session
// (a sessionId-bearing cadence record is never minted), no publisher means the
// job stays pending, and a throwing source or builder is contained per digest so
// the timer never surfaces into a tool call or the control dispatch.
export interface AnchorCadenceOptions {
  readonly intervalMs: number;
  readonly stateDir: string;
  readonly pseudonymOf: (sessionId: string) => string | undefined;
  readonly metricsOf: () => MetricsSnapshot;
  readonly entriesOf: () => Iterable<SessionEntry>;
  readonly sources?: AnchorCadenceSources;
}

function enqueueDigest(
  ledger: CheckpointLedger,
  kind: Exclude<AnchorJobKind, "audit">,
  digestSha256: string,
  pseudonym: string,
): void {
  try {
    ledger.enqueueAnchorDigest({ kind, digestSha256, pseudonym });
  } catch {
    // The ledger contains its own failures; this guard keeps one bad digest from
    // stopping the rest of the tick. No error text reaches a sink.
  }
}

export type RollbackReceiptEnqueue =
  | { readonly outcome: "enqueued"; readonly receiptId: string }
  | { readonly outcome: "skipped" }
  | { readonly outcome: "failed"; readonly code: ErrorCode };

// Feature 9, event-driven (not cadence-polled): enqueue one successful rollback
// receipt's digest on its session ledger. Never throws. Without a pseudonym the
// enqueue is skipped fail-closed (a sessionId-bearing cadence record is never
// minted); a malformed receipt or a contained ledger failure is "failed" with
// the catalogue code, so the caller can warn without failing the rollback.
export function enqueueRollbackReceiptDigest(input: {
  readonly ledger: CheckpointLedger;
  readonly sessionId: string;
  readonly receipt: RollbackReceiptDigestInput;
  readonly pseudonymOf?: ((sessionId: string) => string | undefined) | undefined;
}): RollbackReceiptEnqueue {
  try {
    const pseudonym = input.pseudonymOf?.(input.sessionId);
    if (pseudonym === undefined) {
      return { outcome: "skipped" };
    }
    const digestSha256 = rollbackReceiptDigest(input.receipt);
    const receiptId = input.ledger.enqueueAnchorDigest({ kind: "rollback", digestSha256, pseudonym });
    if (receiptId === undefined) {
      return { outcome: "failed", code: input.ledger.lastError ?? "AUDIT_WRITE_FAILED" };
    }
    return { outcome: "enqueued", receiptId };
  } catch (error: unknown) {
    const code = error instanceof AnchorError ? error.code : "AUDIT_WRITE_FAILED";
    return { outcome: "failed", code };
  }
}

// Starts the cadence timer and returns its stop. The first tick runs after one
// interval, never synchronously at start, so boot is unchanged.
export function startAnchorCadence(options: AnchorCadenceOptions): () => void {
  const tick = (): void => {
    // Shared-input resolution (entries iteration, pseudonymOf, readAuditHead)
    // sits in this outer try: a throw there skips the tick. Each source
    // supplier + digest build + enqueue sits in its own inner try (F-4), so
    // one throwing source, builder or entry digest never skips the rest of
    // the tick and never escapes the interval callback (F-2). No error text
    // reaches a sink from either layer.
    try {
      let first = true;
      for (const entry of options.entriesOf()) {
        const pseudonym = options.pseudonymOf(entry.sessionId);
        if (pseudonym === undefined) {
          continue;
        }
        const enqueue = entry.handle.ledger;
        const head = readAuditHead(join(options.stateDir, "audit", `${entry.sessionId}.jsonl`));
        if (head.state === "head") {
          try {
            enqueueDigest(enqueue, "heartbeat", heartbeatDigest({ seq: head.head.seq, headSha256: head.head.hash, pseudonym }), pseudonym);
          } catch {
            // Contained per digest.
          }
          try {
            enqueueDigest(enqueue, "head-pin", headPinDigest({ seq: head.head.seq, hash: head.head.hash }), pseudonym);
          } catch {
            // Contained per digest.
          }
        }
        try {
          const principals = options.sources?.principalBatchOf?.(entry.sessionId) ?? [];
          if (principals.length > 0) {
            enqueueDigest(enqueue, "principal-batch", principalBatchDigest(principals), pseudonym);
          }
        } catch {
          // A throwing supplier or malformed batch skips this digest only.
        }
        try {
          for (const receipt of options.sources?.rollbackReceiptsOf?.(entry.sessionId) ?? []) {
            try {
              enqueueDigest(enqueue, "rollback", rollbackReceiptDigest(receipt), pseudonym);
            } catch {
              // Contained per receipt.
            }
          }
        } catch {
          // A throwing supplier skips this entry's receipts only.
        }
        if (first) {
          first = false;
          try {
            enqueueDigest(enqueue, "metrics", metricsDigest(options.metricsOf()), pseudonym);
          } catch {
            // Contained per digest.
          }
          const bootHead = readAuditHead(join(options.stateDir, "audit", "host-boot.jsonl"));
          if (bootHead.state === "head") {
            try {
              enqueueDigest(enqueue, "host-boot", hostBootHeadDigest(bootHead.head.hash), pseudonym);
            } catch {
              // Contained per digest.
            }
          }
          try {
            const doctor = options.sources?.doctorChecksOf?.() ?? [];
            if (doctor.length > 0) {
              enqueueDigest(enqueue, "doctor", doctorDigest(doctor), pseudonym);
            }
          } catch {
            // A throwing supplier or malformed rows skip this digest only.
          }
          try {
            const binaries = options.sources?.binaryDigestsOf?.() ?? [];
            if (binaries.length > 0) {
              enqueueDigest(enqueue, "binary-digests", binaryDigestsDigest(binaries), pseudonym);
            }
          } catch {
            // A throwing supplier or malformed pairs skip this digest only.
          }
        }
      }
    } catch {
      // A throwing resolver or head read skips this tick.
    }
  };
  const timer = setInterval(tick, options.intervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}
