// ExecutionService composition (D-39, D-67) over the OpenShell adapter, the closed libpod client, the
// hardening verifier, and the optional AgentOS supervisor. Every dependency arrives as a constructor argument:
// this module reads no host environment, and the only process it starts is the OpenShell CLI, through
// the runner it is given (RT-03, D-46).
//
// Create (D-47, D-51, D-56, D-57): read the libpod info for the rootless flag, write the policy
// document before the create, run the label-idempotent OpenShell create, then verify the inspect of
// the container it resolved. A mismatch, or an inspect that cannot be read, removes the container
// before anything is thrown. No unverified container is ever returned as running.
//
// Without an AgentOS supervisor, every runtime-touching path fails closed (AGENTOS_NOT_CONFIGURED).
// create, start, and probe refuse before any libpod call, OpenShell run, or policy-file write, so no
// container is created. stop and destroy still stop and remove the container, and delete the session's realm sandbox: with
// no AgentOS step to run, there is nothing to stop first.
//
// Sweep (D-68, RT-09, D-84): the zero-orphan sweep lives in sweep.ts. It removes every realm-labelled
// container and proves zero survivors.

import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { isAbsolute } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { IDENTITY_DENIED } from "../lifecycle/refresh-classify.js";
import { sleep, withTimeout } from "../core/timeout.js";
import { admitIsolationTier, isolationEgressOf, isolationPolicyOf, isolationRootsOf } from "../core/isolation.js";
import { assertInsideAnyRoot, bindRoot, isInsideAnyRoot } from "../fs/root.js";
import type { CreateRequest, ExecutionService, ProbeResult } from "../core/ports.js";
import type { EgressRule, IsolationPolicy, IsolationTier } from "../contract/validate.js";
import type { EnvironmentLike } from "../session/paths.js";
import type { AgentOsSupervisor } from "./agentos.js";
import { loadRuntimeConfig, type RuntimeConfig } from "./config.js";
import { validateEgressAllow } from "./egress.js";
import {
  HARDENING_PROFILE,
  verifyInspect,
  type ContainerResources,
  type HardeningBinding,
  type HardeningProperty,
} from "./hardening.js";
import type { LibpodClient, LibpodInspect } from "./libpod-client.js";
import { attachRuntimeEvidence } from "./create-evidence.js";
import { liveCapabilityFailures, readHostProcStatus, type LiveProperty } from "./kernel-caps.js";
import { readHostOciConfig } from "./seccomp-evidence.js";
import { grantedSandboxBindingOf } from "./session-grants.js";
import { watchdogWorkload } from "./exec-watchdog.js";
import { SandboxSerial } from "./driver/sandbox-serial.js";
import {
  AGENTOS_STOP_DEADLINE_MS,
  CONTAINER_CONFIRM_POLL_MS,
  CONTAINER_END_CONFIRM_MS,
  CONTAINER_STOP_GRACE_MS,
  SANDBOX_DELETE_DEADLINE_MS,
} from "./teardown-stages.js";
import {
  buildExecArgv,
  buildSandboxNamesArgv,
  deleteSandbox,
  sessionOfRealmSandbox,
  OpenShellRunnerError,
  GATEWAY_SANDBOX_NAME_MAX_LENGTH,
  OPENSHELL_MANAGED_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_VALUE,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
  OPENSHELL_ISOLATION_ROLE_LABEL_KEY,
  OPENSHELL_SANDBOX_ROLE_VALUE,
  holdsEgressBeyond,
  policyDocumentChanged,
  realmSandboxName,
  runOpenShellCreate,
  sessionWorkloads,
  writePolicyDocument,
  type OpenShellRunner,
  type OpenShellRunOutcome,
} from "./openshell.js";
import { recordScratchDir } from "./scratch-record.js";
import { BoundedOutput } from "./bounded-output.js";

// Bound for the whole OpenShell create, including the label poll (OQ-P3-01).
const OPENSHELL_CREATE_DEADLINE_MS = 60_000;
// Bound for the failure-path gateway identity read (OBS-04 family): a listing that misses it reads as a gateway whose
// answer for this sandbox is unknown. It matches the gateway-status bound, so one unanswering gateway costs one
// status-shaped wait, never the whole probe (the controller still races the probe with the startup budget).
const GATEWAY_IDENTITY_TIMEOUT_MS = 10_000;
// The sandbox limits come from the frozen profile, so they cannot drift from the verifier.
const SANDBOX_CPUS = HARDENING_PROFILE.nanoCpus / 1_000_000_000;
const SANDBOX_MEMORY = `${String(HARDENING_PROFILE.memoryBytes / 1024 ** 3)}Gi`;
// The OpenShell memory quantity of a byte count: whole GiB as Gi, whole MiB as Mi, else plain bytes (the create's pattern and the
// driver's parser both accept all three).
function memoryQuantityOf(bytes: number): string {
  if (bytes % 1024 ** 3 === 0) {
    return `${String(bytes / 1024 ** 3)}Gi`;
  }
  return bytes % 1024 ** 2 === 0 ? `${String(bytes / 1024 ** 2)}Mi` : String(bytes);
}
// The workload binary the policy document names: the node binary in the AgentOS image, which runs the runner child.
export const AGENTOS_WORKLOAD_BINARY = "/usr/local/bin/node";

// The only environment names the OpenShell CLI receives. Each one is needed by the CLI to locate its
// configuration and the rootless Podman socket. No other name crosses from the host.
const OPENSHELL_ENV_NAMES: readonly string[] = Object.freeze(["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR"]);

// The libpod calls the composition needs. The closed client satisfies it.
export type SessionContainers = Pick<
  LibpodClient,
  "info" | "inspectContainer" | "listContainersByLabel" | "stopContainer" | "removeContainer"
>;

// The AgentOS supervisor of one session, the same object for the same session on every call. The daemon builds it over the
// bound driver; each supervisor drives one session's sandbox only.
export type SupervisorFor = (sessionId: string) => AgentOsSupervisor;

export interface SessionExecutionOptions {
  readonly libpod: SessionContainers;
  readonly runner: OpenShellRunner;
  // Optional. Makes the AgentOS supervisor of one session. It returns the same supervisor for the same session on every call,
  // so a session's supervision state is one object. With no supervisor bound, every runtime-touching operation fails closed.
  readonly agentosFor?: SupervisorFor;
  // The workspace root is per session and comes from the create request.
  readonly config: Omit<RuntimeConfig, "workspaceRoot">;
  // The realm secret root from config.json (runtimeRootsOf). The sandbox binding derives the channel
  // directory from it. Absent or relative, a create is refused before any libpod, OpenShell, or policy-file call.
  readonly secretRoot?: string;
  // The driver's sandbox state root from config.json. The sandbox binding names each
  // sandbox's state directory under it. Absent or relative, a create is refused before any libpod, OpenShell, or policy-file call.
  readonly sandboxStateRoot?: string;
  // The session's egress allowlist, fixed for the session (D-106, OQ-P4-10). It arrives untrusted and is
  // validated by the constructor, so an invalid list throws SCHEMA_INVALID before any create.
  readonly egressAllow: unknown;
  readonly isolation?: IsolationPolicy | undefined;
  readonly workspaceRoots?: readonly string[] | undefined;
  readonly substrateBridge?: { readonly url: string } | undefined;
  readonly requestedTier?: IsolationTier | undefined;
  // The egress list of the current confinement phase (Realm 20, E10). When present, each create reads it and renders
  // that list instead of the fixed one, so a sandbox created after a phase switch carries the phase's contract. It is
  // validated again at every create. Absent, the list fixed at construction applies for the whole session.
  readonly egressAllowSource?: () => readonly EgressRule[];
  // Every egress rule a running sandbox of this session may carry now (the policy list and the live grants). A sandbox
  // created with a rule outside it is stopped by probe() and refused by start(), and the next create replaces it. Absent,
  // the list fixed at construction.
  readonly egressCeiling?: () => readonly EgressRule[];
  // Reads the text of a host process's status file. The create-time check reads the container's init process
  // through it, to prove its capability sets are empty (D-51). Defaults to the host's /proc.
  readonly readProcStatus?: (pid: number) => string;
  // Reads the text of a container's OCI config file, to prove its seccomp profile denies the keyring syscalls. Defaults to a host read bounded to 1 MiB.
  readonly readOciConfig?: (path: string) => string;
  // Bound on the AgentOS stop in stop() and destroy(). Defaults to AGENTOS_STOP_DEADLINE_MS.
  readonly stopDeadlineMs?: number;
  // Bound on the failure-path gateway identity read in probe(): the `openshell sandbox list --names` run and the wait
  // around it. Defaults to GATEWAY_IDENTITY_TIMEOUT_MS. Asked only after libpod reports no such container or a sandbox delete fails.
  readonly gatewayIdentityTimeoutMs?: number;
  // Explicit operator opt-in (REALM_ALLOW_ROOTFUL_PODMAN="1"): the create binding reports rootless even when libpod info
  // reports a rootful Podman. Absent, the binding carries the libpod flag unchanged and the verifier fails closed on rootful.
  readonly allowRootfulPodman?: boolean;
  // The tightened cpu and memory limits the create asks the driver for, and the ceiling the verifier holds the created container
  // to for pids, memory and cpu (policy key budgets, E15). Absent, the profile's limits are requested and no ceiling is checked.
  readonly resources?: ContainerResources;
  // The host environment the never-grantable set of directory grants is derived from (HOME, XDG_CONFIG_HOME).
  readonly env?: EnvironmentLike | undefined;
}

// A container whose hardening check failed. It carries the first failed property of the D-51 list,
// which is a fixed name from the profile and never caller text. The error code is still
// OPENSHELL_START_FAILED, and causeCode is the libpod code the refusal rests on, when there is one.
export class HardeningFailedError extends RealmError {
  readonly property: HardeningProperty | LiveProperty;

  constructor(property: HardeningProperty | LiveProperty, causeCode?: ErrorCode) {
    super("OPENSHELL_START_FAILED", causeCode);
    this.property = property;
  }
}

// The outcome of one stop step: the AgentOS stop, the container step, or the session sandbox delete. A failed step carries the
// catalogue code of its error as its cause, when that error has a code other than the stop's own.
type StopStep = { readonly ok: true } | { readonly ok: false; readonly causeCode: ErrorCode | undefined };

// A step that passed, and a failed step that has no cause code.
const STEP_OK: StopStep = { ok: true };
const STEP_FAILED: StopStep = { ok: false, causeCode: undefined };

// One session create in flight. A stop or destroy that names its sandbox marks it stopped and waits for done. The container
// the create produced is recorded in containerId as soon as runOpenShellCreate returns it.
interface PendingCreate {
  readonly sandbox: string;
  stopped: boolean;
  containerId: string | undefined;
  readonly done: Promise<void>;
  readonly finish: () => void;
}

function startPendingCreate(sandbox: string): PendingCreate {
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    finish = () => {
      resolve();
    };
  });
  return { sandbox, stopped: false, containerId: undefined, done, finish };
}

export class SessionExecution implements ExecutionService {
  private readonly libpod: SessionContainers;
  private readonly runner: OpenShellRunner;
  private readonly agentosFor: SupervisorFor | undefined;
  private readonly config: Omit<RuntimeConfig, "workspaceRoot">;
  private readonly secretRoot: string | undefined;
  private readonly sandboxStateRoot: string | undefined;
  private readonly egressAllow: readonly EgressRule[];
  private readonly egressAllowSource: (() => readonly EgressRule[]) | undefined;
  private readonly egressCeiling: () => readonly EgressRule[];
  private readonly readProcStatus: (pid: number) => string;
  private readonly readOciConfig: (path: string) => string;
  private readonly stopDeadlineMs: number;
  private readonly gatewayIdentityTimeoutMs: number;
  private readonly allowRootfulPodman: boolean | undefined;
  private readonly resources: ContainerResources | undefined;
  private readonly env: EnvironmentLike | undefined;
  private readonly isolation: IsolationPolicy;
  private readonly workspaceRoots: readonly string[];
  private readonly substrateBridge: { readonly url: string } | undefined;
  // Sandbox names this instance has deleted with no create since, so a repeated stop makes no second delete call.
  private readonly deletedSandboxes = new Set<string>();
  // Runs the stops and destroys of one sandbox name one at a time. Two concurrent ends (the lifecycle teardown stops once for the
  // container and once per pending start) would otherwise run two container stops and two sandbox deletes, and the second delete
  // of an already gone sandbox exits non-zero, a false AGENTOS_STOP_FAILED. Queued, the second sees the recorded delete.
  private readonly endSerial = new SandboxSerial();
  // The sandbox name known for each container id, recorded when a create or a stop names it and cleared by a successful delete.
  // It is a cache only: a stop or destroy deletes the sandbox its caller names, and no lookup reads this map. In memory only.
  private readonly pendingDeletes = new Map<string, string>();
  // Session creates in flight. A stop or destroy that names a sandbox waits for them (B-3).
  private readonly pendingCreates = new Set<PendingCreate>();

  // The egress list is validated here, before any create can run (D-106). An invalid list throws, and
  // no OpenShell or libpod call has been made by then.
  constructor(options: SessionExecutionOptions) {
    this.egressAllow = validateEgressAllow(options.egressAllow);
    this.egressAllowSource = options.egressAllowSource;
    this.egressCeiling = options.egressCeiling ?? (() => this.egressAllow);
    this.libpod = options.libpod;
    this.runner = options.runner;
    this.readProcStatus = options.readProcStatus ?? readHostProcStatus;
    this.readOciConfig = options.readOciConfig ?? readHostOciConfig;
    this.agentosFor = options.agentosFor;
    this.config = options.config;
    this.secretRoot = options.secretRoot;
    this.sandboxStateRoot = options.sandboxStateRoot;
    this.allowRootfulPodman = options.allowRootfulPodman;
    this.resources = options.resources;
    this.env = options.env;
    const declared = isolationPolicyOf(options.isolation === undefined ? {} : { isolation: options.isolation });
    const tier = options.requestedTier ?? declared.tier;
    admitIsolationTier({ isolation: declared }, tier);
    this.isolation = { tier, standardRoots: declared.standardRoots };
    this.workspaceRoots = options.workspaceRoots ?? [];
    this.substrateBridge = options.substrateBridge;
    this.stopDeadlineMs = options.stopDeadlineMs ?? AGENTOS_STOP_DEADLINE_MS;
    if (!(this.stopDeadlineMs > 0) || !Number.isFinite(this.stopDeadlineMs)) {
      throw new RangeError("the AgentOS stop deadline must be a positive finite number");
    }
    this.gatewayIdentityTimeoutMs = options.gatewayIdentityTimeoutMs ?? GATEWAY_IDENTITY_TIMEOUT_MS;
    if (!(this.gatewayIdentityTimeoutMs > 0) || !Number.isFinite(this.gatewayIdentityTimeoutMs)) {
      throw new RangeError("the gateway identity timeout must be a positive finite number");
    }
  }

  // The session id is the idempotency key, so a repeated create for one session reuses its
  // labelled container (CORE-06).
  async create(req: CreateRequest): Promise<{ readonly containerId: string }> {
    // Refuses before any libpod, OpenShell, or policy-file call when no supervisor is bound (fail closed).
    const agentos = this.requireAgentOs(req.idempotencyKey);
    const secretRoot = this.requireSecretRoot();
    const sandboxStateRoot = this.requireSandboxStateRoot();
    // A relative request is refused with SCHEMA_INVALID. A request that does not resolve to a directory is refused with
    // POLICY_DENIED. Both run before any libpod, OpenShell, or policy-file call. The sandbox binds the canonical directory.
    if (!isAbsolute(req.workspaceRoot)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const workspaceRoot = bindRoot(req.workspaceRoot).realPath;
    this.requireIsolationWorkspace(workspaceRoot);
    // The gateway refuses a longer sandbox name with an opaque create failure. This runs after the configuration
    // checks and before any libpod, OpenShell, or policy-file call.
    if (realmSandboxName(req.idempotencyKey).length > GATEWAY_SANDBOX_NAME_MAX_LENGTH) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    // Registered before the first await, so a stop that names this sandbox from here on waits for this create (B-3).
    const sandbox = realmSandboxName(req.idempotencyKey);
    // A create makes a new sandbox, so a delete recorded for this name earlier no longer counts.
    this.deletedSandboxes.delete(sandbox);
    const pending = startPendingCreate(sandbox);
    this.pendingCreates.add(pending);
    try {
      const runtime = loadRuntimeConfig({ ...this.config, workspaceRoot: req.workspaceRoot });
      const info = await this.libpod.info();
      const sessionId = req.idempotencyKey;
      // The sandbox binding is the one derivation the driver builds this sandbox's mounts from (C2).
      const binding: HardeningBinding = {
        image: runtime.image,
        rootless: info.rootless || this.allowRootfulPodman === true,
        sessionId,
        ...grantedSandboxBindingOf({ stateDir: runtime.stateDir, sessionId, roots: { workspaceRoot, stateRoot: sandboxStateRoot, secretRoot }, sandboxName: sandbox, env: this.env }),
        ...(this.resources === undefined ? {} : { resourceCeiling: this.resources }),
      };
      // The isolation tier fixes the public egress list: workspace keeps the session's rules, standard is deny-all
      // (the configured loopback Substrate MCP bridge is the only door and is never a public egress rule).
      const egress = this.publicEgress(this.egressAllowSource?.() ?? this.egressAllow);
      // The create reuses a labelled container, so one built from other rules is removed first.
      if (policyDocumentChanged(runtime.stateDir, sessionId, egress, AGENTOS_WORKLOAD_BINARY, binding.grants)) {
        await this.removeOutdatedSandbox(sessionId, sandbox);
      }
      const policyPath = writePolicyDocument(runtime.stateDir, sessionId, egress, AGENTOS_WORKLOAD_BINARY, binding.grants);
      let containerId: string;
      try {
        containerId = await runOpenShellCreate(
          { containers: this.libpod, createSandbox: (createRequest, timeoutMs) => agentos.create(createRequest, timeoutMs) },
          {
            sessionId,
            policyPath,
            cpus: this.resources === undefined ? SANDBOX_CPUS : this.resources.nanoCpus / 1_000_000_000,
            memory: this.resources === undefined ? SANDBOX_MEMORY : memoryQuantityOf(this.resources.memoryBytes),
            imageRef: runtime.image,
          },
          OPENSHELL_CREATE_DEADLINE_MS,
        );
        // Recorded as soon as the create returns it, so a stop that waited for this create acts on this container. The sandbox
        // exists again from here, so a delete recorded for its name earlier no longer counts.
        pending.containerId = containerId;
        this.deletedSandboxes.delete(sandbox);
        await this.verifyOrRemove(containerId, binding);
      } catch (error) {
        // From the OpenShell create to here, any throw leaves a sandbox with no owner, so its delete runs now. A failed delete is
        // reported as AGENTOS_STOP_FAILED, keeping the original code as its cause. Otherwise the original error is rethrown.
        if (!(await this.deleteNamedSandbox(sandbox))) {
          throw makeRealmError("AGENTOS_STOP_FAILED", catalogueCodeOf(error));
        }
        throw error;
      }
      // The sandbox name is known for the container this create produced before any libpod call on it, so a stop or destroy
      // whose inspect rejects still deletes it (B-1). The entry is cleared only by a successful delete.
      this.pendingDeletes.set(containerId, sandbox);
      // A stop that named this sandbox while the create ran waits for it, then stops and deletes the container it produced.
      // This create reports no success: it runs that same cleanup, then throws.
      if (pending.stopped) {
        throwIfStopFailed(await this.endContainer(containerId, sandbox, "remove"));
        throw makeRealmError("OPENSHELL_START_FAILED");
      }
      return { containerId };
    } finally {
      this.pendingCreates.delete(pending);
      pending.finish();
    }
  }

  // Checks the container is running. It starts nothing itself: the create ran with --detach. It starts the AgentOS runner
  // in the session's sandbox through the supervisor, the only path that starts it (RT-04).
  async start(containerId: string, sandbox: string): Promise<void> {
    const sessionId = sessionOf(sandbox);
    const agentos = this.requireAgentOs(sessionId);
    const inspect = await this.libpod.inspectContainer(containerId);
    if (inspect === null || !isRunning(inspect) || holdsEgressBeyond(this.config.stateDir, sessionId, this.publicEgress(this.egressCeiling()))) {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    await agentos.start();
  }
  private requireIsolationWorkspace(workspaceRoot: string): void {
    if (this.isolation.tier === "standard" && this.isolation.standardRoots.length === 0 && this.workspaceRoots.length > 0) {
      if (!isInsideAnyRoot(this.workspaceRoots, workspaceRoot)) throw makeRealmError("PATH_ESCAPE");
      return;
    }
    assertInsideAnyRoot(isolationRootsOf({ isolation: this.isolation, workspaceRoots: this.workspaceRoots }, workspaceRoot), workspaceRoot);
  }
  private publicEgress(base: readonly EgressRule[]): readonly EgressRule[] {
    return isolationEgressOf({ isolation: this.isolation, egressAllow: base }, this.substrateBridge).egressAllow;
  }

  // Deletes the session's sandbox and removes its labelled containers. No sandbox, no calls beyond the lookup. A failed
  // delete is AGENTOS_STOP_FAILED unless the gateway answers that it no longer holds the sandbox.
  private async removeOutdatedSandbox(sessionId: string, sandbox: string): Promise<void> {
    const listed = await this.libpod.listContainersByLabel(OPENSHELL_ISOLATION_ROLE_LABEL_KEY, OPENSHELL_SANDBOX_ROLE_VALUE);
    const outdated = sessionWorkloads(listed, sessionId);
    if (outdated.length === 0) {
      return;
    }
    if (!(await this.deleteNamedSandbox(sandbox)) && (await this.gatewayHoldsSandbox(sandbox)) !== false) {
      throw makeRealmError("AGENTOS_STOP_FAILED");
    }
    for (const { id } of outdated) {
      await this.libpod.removeContainer(id, { force: true });
    }
    this.deletedSandboxes.delete(sandbox);
  }

  // Healthy only when the container runs and AgentOS reports alive. An unhealthy answer is a false result. A
  // failure to answer, such as a libpod error or AGENTOS_CRASH_LOOP, is thrown with its own code, so the lifecycle
  // records that code rather than a generic unhealthy result.
  //
  // When libpod reports no such container, the probe asks the gateway — on this failure path only, never on a
  // healthy tick — whether it still holds the sandbox identity (`openshell sandbox list --names`, the same listing
  // the create path waits on; the compute driver's GetSandbox/ListSandboxes RPCs face the gateway, not the realm, so
  // this CLI list is the reachable signal). A gateway that still lists the sandbox keeps today's unhealthy result. A
  // gateway that answers absent, or whose listing cannot be read (rejection, miss, non-zero exit), no longer holds the
  // identity: the probe throws the identity-denial class (REALM_NOT_ACTIVE with the shared denial cause), which the
  // controller records through enterError so the landed refresh dispatch admits it. Only the listing stdout is read;
  // nothing is logged or copied into an error.
  async probe(containerId: string, sandbox: string): Promise<ProbeResult> {
    const sessionId = sessionOf(sandbox);
    const agentos = this.requireAgentOs(sessionId);
    const inspect = await this.libpod.inspectContainer(containerId);
    if (inspect === null) {
      if ((await this.gatewayHoldsSandbox(sandbox)) !== true) {
        throw makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE);
      }
      return "unhealthy";
    }
    if (!isRunning(inspect)) {
      return "unhealthy";
    }
    if (holdsEgressBeyond(this.config.stateDir, sessionId, this.publicEgress(this.egressCeiling()))) {
      // A grant ended or the policy tightened under a running sandbox. Stopping it ends the egress now. An unhealthy
      // session is not probed again, so a failed stop removes the container and deletes the sandbox here, and a removal
      // that fails too is thrown.
      if (!(await this.containerStep(containerId, "stop")).ok) {
        throwIfStopFailed(await this.endContainer(containerId, sandbox, "remove"));
      }
      return "unhealthy";
    }
    return (await agentos.check()) ? "healthy" : "unhealthy";
  }

  // Whether the gateway still holds the session's sandbox identity, read from the gateway's own sandbox list. True
  // when listed, false when the listing answers without the name, null when the listing cannot be read: a rejection,
  // a missed bound, a non-zero exit, or unreadable stdout. Only the names are read; nothing is logged, so no gateway
  // text leaves this method. Asked only after libpod reports no such container or a sandbox delete fails.
  private async gatewayHoldsSandbox(sandbox: string): Promise<boolean | null> {
    let outcome: OpenShellRunOutcome;
    try {
      outcome = await withTimeout(
        this.runner(buildSandboxNamesArgv(), { timeoutMs: this.gatewayIdentityTimeoutMs, captureOutput: true }),
        this.gatewayIdentityTimeoutMs,
        "OPENSHELL_START_FAILED",
      );
    } catch {
      return null;
    }
    if (outcome.exitCode !== 0) {
      return null;
    }
    const names = (outcome.stdout ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    return names.includes(sandbox);
  }

  // Stops AgentOS, then the container, then deletes the session's realm sandbox. The caller names the sandbox, and the name is
  // required: it is always realm-<sessionId>, the name the create gave the session. containerId is the session's container id,
  // or the sandbox name while the create that makes the container has not returned its id. A call without a realm sandbox name
  // is refused with AGENTOS_STOP_FAILED before any libpod, OpenShell, or AgentOS call. A stop that names a sandbox with a create
  // in flight waits for that create, for at most stopDeadlineMs, and acts on the container it produced. If that wait expires, the
  // stop still stops and deletes what it knows, then reports AGENTOS_STOP_FAILED: the create may finish later (open item). Every
  // step is attempted, and the first failed step is reported as AGENTOS_STOP_FAILED with its cause code.
  async stop(containerId: string, sandbox: string): Promise<void> {
    await this.endSession(containerId, sandbox, "stop");
  }

  // Stops AgentOS, force-removes the container, and deletes the session's realm sandbox, mirroring stop with the same name
  // contract. A container that is already gone counts as removed. The removal runs even when the AgentOS stop fails.
  async destroy(containerId: string, sandbox: string): Promise<void> {
    await this.endSession(containerId, sandbox, "remove");
  }

  // The shared body of stop and destroy. The name is checked first, so a refused call reaches no later step.
  private async endSession(containerId: string, sandbox: string, mode: "stop" | "remove"): Promise<void> {
    const { name } = requireSandbox(sandbox);
    // Every step of an end is bounded, so the wait for the ends queued before it is bounded by their sum.
    const waitMs = 3 * this.stopDeadlineMs + SANDBOX_DELETE_DEADLINE_MS;
    await this.endSerial.run(name, waitMs, () => this.endSessionSerial(containerId, sandbox, mode));
  }

  private async endSessionSerial(containerId: string, sandbox: string, mode: "stop" | "remove"): Promise<void> {
    const { name, sessionId } = requireSandbox(sandbox);
    const waited = await this.settleCreatesFor(containerId, name);
    const agentosStop = await this.stopAgentOs(sessionId);
    const containerAndSandbox = await this.endContainer(waited.target, name, mode);
    throwIfStopFailed([agentosStop, waited.settled ? STEP_OK : STEP_FAILED, ...containerAndSandbox]);
  }

  // Waits, for at most stopDeadlineMs, for each in-flight session create of the sandbox, marking each stopped (B-3). The target
  // is the container the last such create produced, or containerId when none produced one. settled is false when the wait
  // expired, and the stop then reports AGENTOS_STOP_FAILED, never success.
  private async settleCreatesFor(
    containerId: string,
    sandbox: string,
  ): Promise<{ readonly target: string; readonly settled: boolean }> {
    const waited = [...this.pendingCreates].filter((pending) => pending.sandbox === sandbox);
    for (const pending of waited) {
      pending.stopped = true;
    }
    const settled = await withTimeout(
      Promise.all(waited.map((pending) => pending.done)),
      this.stopDeadlineMs,
      "AGENTOS_STOP_FAILED",
    ).then(
      () => true,
      () => false,
    );
    let target = containerId;
    for (const pending of waited) {
      if (pending.containerId !== undefined) {
        target = pending.containerId;
      }
    }
    return { target, settled };
  }

  // The container step of stop (stop the container) or destroy (remove it), then the session sandbox delete. The name is the one
  // the caller gave, recorded against the container id before the container step. Both steps are attempted, and each failure is
  // returned as its own step, so a failed container step does not drop a failed delete.
  private async endContainer(containerId: string, sandbox: string, mode: "stop" | "remove"): Promise<readonly StopStep[]> {
    this.pendingDeletes.set(containerId, sandbox);
    const container = await this.containerStep(containerId, mode);
    const sandboxStop = await this.deleteSessionSandbox(containerId, sandbox);
    return [container, sandboxStop];
  }

  // The inspect, then the container step. A rejected inspect is a failed step, and the container step is then skipped. A stop of
  // a container the inspect reports gone is skipped too. A removal is sent regardless, since a gone container counts as removed.
  // A stop or removal request that misses its request bound (PODMAN_MACHINE_DOWN) while Podman is still working is not yet a
  // failure: the container state is read until it has ended, for at most CONTAINER_END_CONFIRM_MS, and only a container that has
  // not ended by then keeps the failed step (F-46-1). Any other failure is a failed step at once.
  private async containerStep(containerId: string, mode: "stop" | "remove"): Promise<StopStep> {
    let inspect: LibpodInspect | null;
    try {
      inspect = await this.libpod.inspectContainer(containerId);
    } catch (error) {
      return { ok: false, causeCode: catalogueCodeOf(error) };
    }
    if (mode === "stop" && inspect === null) {
      return STEP_OK;
    }
    try {
      if (mode === "remove") {
        await this.libpod.removeContainer(containerId, { force: true });
      } else {
        await this.libpod.stopContainer(containerId, CONTAINER_STOP_GRACE_MS);
      }
      return STEP_OK;
    } catch (error) {
      const causeCode = catalogueCodeOf(error);
      if (causeCode === "PODMAN_MACHINE_DOWN" && (await this.containerEnded(containerId, mode))) {
        return STEP_OK;
      }
      return { ok: false, causeCode };
    }
  }

  // Reads the container state every CONTAINER_CONFIRM_POLL_MS until the container has ended (a stop: it has stopped or is gone; a
  // removal: it is gone), for at most CONTAINER_END_CONFIRM_MS. A read that fails is read again. False at the bound.
  private async containerEnded(containerId: string, mode: "stop" | "remove"): Promise<boolean> {
    const waiting = { open: true };
    const poll = async (): Promise<boolean> => {
      while (waiting.open) {
        try {
          const inspect = await this.libpod.inspectContainer(containerId);
          if (inspect === null || (mode === "stop" && hasEnded(inspect))) {
            return true;
          }
        } catch {
          // A state that cannot be read is not an end: it is read again until the bound.
        }
        await sleep(CONTAINER_CONFIRM_POLL_MS);
      }
      return false;
    };
    try {
      return await withTimeout(poll(), CONTAINER_END_CONFIRM_MS, "AGENTOS_STOP_FAILED");
    } catch {
      return false;
    } finally {
      waiting.open = false;
    }
  }

  // Runs the AgentOS stop bounded by stopDeadlineMs. A rejection or a missed deadline is a failed stop, and its cause is
  // kept in the result. With no supervisor bound there is nothing to stop, so the step counts as stopped. A driver stop
  // that outlives the budget keeps running in the driver, but this step reports the stop as failed, never as success (N5).
  private async stopAgentOs(sessionId: string): Promise<StopStep> {
    const agentosFor = this.agentosFor;
    if (agentosFor === undefined) {
      return { ok: true };
    }
    try {
      await withTimeout(agentosFor(sessionId).stop(), this.stopDeadlineMs, "AGENTOS_STOP_FAILED");
      return { ok: true };
    } catch (error) {
      // A failed AgentOS stop that carries its own cause keeps that cause, so the operator sees the reason, not the primary
      // AGENTOS_STOP_FAILED. Otherwise only a code other than the stop's own is kept as the cause.
      if (error instanceof RealmError && error.causeCode !== undefined) {
        return { ok: false, causeCode: error.causeCode };
      }
      const code = catalogueCodeOf(error);
      return { ok: false, causeCode: code === "AGENTOS_STOP_FAILED" ? undefined : code };
    }
  }

  // Deletes the session's realm sandbox the caller named. A name this instance has deleted with no create since is not deleted
  // again. A failed or missed delete is a failed step, and the name stays owed to the container until a delete succeeds.
  private async deleteSessionSandbox(containerId: string, sandbox: string): Promise<StopStep> {
    if (!this.deletedSandboxes.has(sandbox) && !(await this.deleteNamedSandbox(sandbox))) {
      return STEP_FAILED;
    }
    this.pendingDeletes.delete(containerId);
    return STEP_OK;
  }

  // One bounded delete of a realm sandbox. It resolves true only when the delete exits 0 within SANDBOX_DELETE_DEADLINE_MS, and
  // the runner is killed at the same bound. A success is recorded, so a repeated stop makes no second delete call.
  private async deleteNamedSandbox(sandbox: string): Promise<boolean> {
    const deleted = await withTimeout(
      deleteSandbox(this.runner, sandbox, SANDBOX_DELETE_DEADLINE_MS),
      SANDBOX_DELETE_DEADLINE_MS,
      "AGENTOS_STOP_FAILED",
    ).catch(() => false);
    if (deleted) {
      this.deletedSandboxes.add(sandbox);
    }
    return deleted;
  }

  // Returns the bound supervisor, or throws AGENTOS_NOT_CONFIGURED. Create, start, and probe call it
  // before any libpod, OpenShell, or policy-file call, so no container is created without a supervisor.
  private requireAgentOs(sessionId: string): AgentOsSupervisor {
    if (this.agentosFor === undefined) {
      throw makeRealmError("AGENTOS_NOT_CONFIGURED");
    }
    return this.agentosFor(sessionId);
  }

  // The realm secret root the sandbox binding derives from. Absent or relative, the create is refused with SCHEMA_INVALID before any
  // libpod, OpenShell, or policy-file call.
  private requireSecretRoot(): string {
    if (this.secretRoot === undefined || !isAbsolute(this.secretRoot)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return this.secretRoot;
  }

  // The driver's sandbox state root the sandbox binding derives each state directory from. Absent or relative, the create is refused
  // with SCHEMA_INVALID before any libpod, OpenShell, or policy-file call.
  private requireSandboxStateRoot(): string {
    if (this.sandboxStateRoot === undefined || !isAbsolute(this.sandboxStateRoot)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return this.sandboxStateRoot;
  }

  // Returns only when the container conforms. Otherwise the container is removed before anything is
  // thrown. The removal is best effort: a container that survives it is still never returned as
  // running, and the down sweep is the backstop. The refusal keeps one libpod code as causeCode: the
  // removal's when the removal failed, since a surviving container is the worse outcome, else the inspect's.
  private async verifyOrRemove(containerId: string, binding: HardeningBinding): Promise<void> {
    let failed: readonly (HardeningProperty | LiveProperty)[] | null;
    let inspectCause: ErrorCode | undefined;
    let inspect: LibpodInspect | null = null;
    try {
      inspect = await this.libpod.inspectContainer(containerId);
      failed =
        inspect === null
          ? null
          : conformanceFailures(inspect, binding, { readOciConfig: this.readOciConfig, readProcStatus: this.readProcStatus });
    } catch (error) {
      failed = null;
      inspectCause = catalogueCodeOf(error);
    }
    if (failed?.length === 0) {
      if (inspect !== null) {
        recordScratchDir(this.config.stateDir, binding.sessionId, inspect);
      }
      return;
    }
    let removeCause: ErrorCode | undefined;
    try {
      await this.libpod.removeContainer(containerId, { force: true });
    } catch (error) {
      removeCause = catalogueCodeOf(error);
    }
    const causeCode = removeCause ?? inspectCause;
    const first = failed?.[0];
    if (first !== undefined) {
      throw new HardeningFailedError(first, causeCode);
    }
    throw makeRealmError("OPENSHELL_START_FAILED", causeCode);
  }
}

// The running flag of a libpod inspect object. Anything other than a boolean true is not running.
// (The State.Running path is provisional, podman.md Q5.)
function isRunning(inspect: LibpodInspect): boolean {
  const state: unknown = inspect["State"];
  return typeof state === "object" && state !== null && Reflect.get(state, "Running") === true;
}

// The states in which a container holds nothing: it has not started or it has stopped. A state that cannot be read, and every
// other state (running, paused, stopping, removing), is not an end, so the confirmation wait fails closed.
const ENDED_STATES: Readonly<Record<string, true>> = { configured: true, created: true, exited: true, stopped: true };

function hasEnded(inspect: LibpodInspect): boolean {
  const state: unknown = inspect["State"];
  const status: unknown = typeof state === "object" && state !== null ? Reflect.get(state, "Status") : undefined;
  return typeof status === "string" && ENDED_STATES[status] === true;
}

// Which property of a session container the adoption verdict refused it for. The identity properties are checked first, in
// this order; the rest are the create-time conformance properties.
export type IdentityProperty = "container-id" | "sandbox-name" | "managed-label" | "sandbox-name-label" | "running";
export type SessionProperty = IdentityProperty | HardeningProperty | LiveProperty;

// The non-destructive verdict on one container. A refusal names the first failed property and carries the catalogue code the
// create path refuses that property with, OPENSHELL_START_FAILED. A verdict removes nothing.
export type SessionVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly property: SessionProperty; readonly causeCode: "OPENSHELL_START_FAILED" };

// The host readers the conformance checks use. The create path and the verdict take the same ones.
export interface ConformanceReaders {
  readonly readOciConfig: (path: string) => string;
  readonly readProcStatus: (pid: number) => string;
}

// What a container must be to be the adopted sandbox of a session: the session, the container id its record names, and the
// binding its mounts derive from.
export interface SessionExpectation extends ConformanceReaders {
  readonly sessionId: string;
  readonly containerId: string;
  readonly binding: HardeningBinding;
}

// The adoption verdict over one libpod inspect, or over null when the engine reports no such container. It checks the identity
// the record and the realm sandbox name give the container (container id, sandbox name, both labels, running), then every
// conformance property the create path checks. It reads host evidence and removes nothing; the caller decides what a refusal means.
export function verdictOf(inspect: LibpodInspect | null, expect: SessionExpectation): SessionVerdict {
  if (inspect === null) {
    return refusedBy("container-id");
  }
  const identity = identityFailureOf(inspect, expect.containerId, realmSandboxName(expect.sessionId));
  if (identity !== undefined) {
    return refusedBy(identity);
  }
  const [first] = conformanceFailures(inspect, expect.binding, expect);
  return first === undefined ? { ok: true } : refusedBy(first);
}

function refusedBy(property: SessionProperty): SessionVerdict {
  return { ok: false, property, causeCode: "OPENSHELL_START_FAILED" };
}

// The first identity property the inspect does not carry for this session's container, or undefined when all of them hold.
function identityFailureOf(inspect: LibpodInspect, containerId: string, sandbox: string): IdentityProperty | undefined {
  if (inspect["Id"] !== containerId) {
    return "container-id";
  }
  if (!nameIs(inspect, sandbox)) {
    return "sandbox-name";
  }
  if (!hasLabel(inspect, OPENSHELL_MANAGED_LABEL_KEY, OPENSHELL_MANAGED_LABEL_VALUE)) {
    return "managed-label";
  }
  if (!hasLabel(inspect, OPENSHELL_SANDBOX_NAME_LABEL_KEY, sandbox)) {
    return "sandbox-name-label";
  }
  return isRunning(inspect) ? undefined : "running";
}

// The container name, which libpod reports bare. A leading slash, if present, is removed once, as the driver's own check does.
function nameIs(inspect: LibpodInspect, sandbox: string): boolean {
  const name: unknown = inspect["Name"];
  return typeof name === "string" && name.replace(/^\//, "") === sandbox;
}

// True when Config.Labels holds the key with exactly this value.
function hasLabel(inspect: LibpodInspect, key: string, value: string): boolean {
  const config: unknown = inspect["Config"];
  const labels: unknown = typeof config === "object" && config !== null ? Reflect.get(config, "Labels") : undefined;
  return typeof labels === "object" && labels !== null && Reflect.get(labels, key) === value;
}

// The create-time conformance: every hardening property, then the live capability sets, in report order. The first entry names
// the refusal. The host evidence is attached first, so a property whose evidence cannot be read fails closed.
export function conformanceFailures(
  inspect: LibpodInspect,
  binding: HardeningBinding,
  readers: ConformanceReaders,
): readonly (HardeningProperty | LiveProperty)[] {
  const attached = attachRuntimeEvidence(inspect, readers.readOciConfig, readers.readProcStatus);
  return [...verifyInspect(binding, attached), ...liveCapabilityFailures(attached)];
}

// Throws AGENTOS_STOP_FAILED when any stop step failed. The cause is the first defined cause code among the failed steps, in
// order, so a step that failed without a code does not hide a later step's code.
function throwIfStopFailed(steps: readonly StopStep[]): void {
  let failed = false;
  let causeCode: ErrorCode | undefined;
  for (const step of steps) {
    if (!step.ok) {
      failed = true;
      if (causeCode === undefined) {
        causeCode = step.causeCode;
      }
    }
  }
  if (failed) {
    throw makeRealmError("AGENTOS_STOP_FAILED", causeCode);
  }
}

// Returns the sandbox name a stop or destroy was given, with the session it belongs to. A missing name, or one the realm did
// not create, is refused with AGENTOS_STOP_FAILED, so the refused call reaches no libpod, OpenShell, or AgentOS step.
function requireSandbox(sandbox: string): { readonly name: string; readonly sessionId: string } {
  const sessionId = sessionOfRealmSandbox(sandbox);
  if (sessionId === undefined) {
    throw makeRealmError("AGENTOS_STOP_FAILED");
  }
  return { name: sandbox, sessionId };
}

// The session a sandbox named by a start or a probe belongs to. A name the realm did not create is refused with SCHEMA_INVALID,
// before any libpod or AgentOS call.
function sessionOf(sandbox: string): string {
  const sessionId = sessionOfRealmSandbox(sandbox);
  if (sessionId === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return sessionId;
}

// The catalogue code of an error thrown by a libpod or AgentOS call, or undefined for any other error.
function catalogueCodeOf(error: unknown): ErrorCode | undefined {
  return error instanceof RealmError ? error.code : undefined;
}

// Picks the allowed names from a caller-supplied environment. The caller decides the source. Names
// that are absent from the source are left out, so the result never carries a made-up value.
export function selectOpenShellEnvironment(source: EnvironmentLike): Readonly<Record<string, string>> {
  const selected: Record<string, string> = {};
  for (const name of OPENSHELL_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) {
      selected[name] = value;
    }
  }
  return Object.freeze(selected);
}

// POSIX children lead their own process group, so a timeout reaches the helpers they fork. Windows has no
// such group here, and the child alone is killed there.
const OWN_PROCESS_GROUP = process.platform !== "win32";

// Kills the child and, on POSIX, the whole process group it leads. Returns false when the group could not be
// signalled. ESRCH means the group is already gone, so nothing is left to kill and that counts as signalled. The
// direct kill of the child runs in every case.
function killProcessTree(child: ChildProcess): boolean {
  let groupSignalled = true;
  if (OWN_PROCESS_GROUP && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
      groupSignalled = code === "ESRCH";
    }
  }
  child.kill("SIGKILL");
  return groupSignalled;
}

// The production OpenShell runner (RT-03, S-10, D-94). It starts argv[0] with the rest as arguments and no
// shell. The child gets exactly the environment it is given. Its output is discarded unless captureOutput is
// set; with it, each stream is kept up to OPENSHELL_OUTPUT_LIMIT_BYTES and truncated says whether a stream
// was cut. A process that misses timeoutMs is killed with its process group, so helpers it forked die too,
// and the call rejects with an OpenShellRunnerError. Failures carry a fixed message and kind, never the
// child's output or the spawn error's text.
export function spawnOpenShellRunner(environment: Readonly<Record<string, string>>): OpenShellRunner {
  const childEnvironment: Readonly<Record<string, string>> = Object.freeze({ ...environment });
  return (argv, options) =>
    new Promise<OpenShellRunOutcome>((resolve, reject) => {
      const file = argv[0];
      if (file === undefined) {
        reject(new OpenShellRunnerError("failed"));
        return;
      }
      const capture = options.captureOutput === true;
      const stdio: StdioOptions = capture ? ["ignore", "pipe", "pipe"] : "ignore";
      let child: ChildProcess;
      try {
        child = spawn(file, argv.slice(1), {
          shell: false,
          env: { ...childEnvironment },
          stdio,
          detached: OWN_PROCESS_GROUP,
        });
      } catch {
        reject(new OpenShellRunnerError("failed"));
        return;
      }
      const stdout = new BoundedOutput();
      const stderr = new BoundedOutput();
      if (capture) {
        child.stdout?.on("data", (chunk: Buffer) => { stdout.add(chunk); });
        child.stderr?.on("data", (chunk: Buffer) => { stderr.add(chunk); });
      }
      const timer = setTimeout(() => {
        // A group that could not be signalled may keep helpers alive, so the run fails rather than timing out cleanly.
        const contained = killProcessTree(child);
        reject(new OpenShellRunnerError(contained ? "timed-out" : "failed"));
      }, options.timeoutMs);
      child.once("error", () => {
        clearTimeout(timer);
        reject(new OpenShellRunnerError("failed"));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        const exitCode = code ?? 1;
        if (!capture) {
          resolve({ exitCode });
          return;
        }
        resolve({
          exitCode,
          stdout: stdout.text(),
          stderr: stderr.text(),
          truncated: stdout.truncated() || stderr.truncated(),
        });
      });
    });
}

// The production OpenShell runner for the environment the caller passes (RT-03, D-46). The
// composition root takes its runner here, so the spawn stays in this module.
export function productionOpenShellRunner(source: EnvironmentLike): OpenShellRunner {
  return spawnOpenShellRunner(selectOpenShellEnvironment(source));
}

// The gateway/sandbox identity-denial signatures: the gateway refuses an exec
// whose sandbox identity it does not hold. Only these two literals count, so a
// workload that merely mentions identity in its own output never matches.
const IDENTITY_DENIAL_SIGNATURES: readonly string[] = Object.freeze(["unknown_identity", "sandbox-removed"]);

// The shared identity-denial literal as a catalogue cause. It is carried as the
// cause only, never as the primary code, so no catalogue lookup runs on it.
export const IDENTITY_DENIED_CAUSE: ErrorCode = IDENTITY_DENIED as unknown as ErrorCode;

// True when a bounded exec stderr carries the identity-denial class. The input
// is only the already-bounded stderr; nothing raw is logged or copied into an
// error, and an absent stderr is never a denial.
export function isIdentityDenial(stderr: string | undefined): boolean {
  return stderr !== undefined && IDENTITY_DENIAL_SIGNATURES.some((signature) => stderr.includes(signature));
}

// Runs one workload in a session's running sandbox through the injected runner (D-92, D-94). The argv is the
// pinned exec form from buildExecArgv, and output is captured and bounded per stream. A non-zero exit is a
// successful call carrying exitCode. A runner rejection maps to REALM_NOT_ACTIVE and a deadline expiry to
// TOOL_TIMEOUT; neither error carries child text.
// At timeoutMs the runner kills the local OpenShell client and its process group (D-91). That does not reach the
// workload inside the sandbox: OpenShell does not signal it when a client goes away or its own timeout expires
// (39-CONTEXT E-39-04), and inside the sandbox a signal to a process group is denied. The workload therefore runs
// under the in-sandbox watchdog of exec-watchdog.ts, a bash wrapper that finds the exec's processes in /proc and
// kills each by pid half a second after the runner deadline. The exit code of a call that resolves before timeoutMs
// is the command's own. A run that resolves at or after timeoutMs (the client timer fired late and the wrapper's
// exit 124 arrived first) is TOOL_TIMEOUT whatever its exit code.
// `now` is a monotonic clock in milliseconds.
export async function runSandboxExec(
  runner: OpenShellRunner,
  sessionId: string,
  workload: readonly string[],
  timeoutMs: number,
  now: () => number = () => performance.now(),
): Promise<OpenShellRunOutcome> {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const argv = buildExecArgv(sessionId, watchdogWorkload(workload, timeoutMs));
  const startedAt = now();
  let outcome: OpenShellRunOutcome;
  try {
    outcome = await runner(argv, { timeoutMs, captureOutput: true });
  } catch (error) {
    const timedOut = error instanceof OpenShellRunnerError && error.kind === "timed-out";
    throw makeRealmError(timedOut ? "TOOL_TIMEOUT" : "REALM_NOT_ACTIVE");
  }
  if (now() - startedAt >= timeoutMs) {
    throw makeRealmError("TOOL_TIMEOUT");
  }
  // A non-zero exit carrying the denial class means the workload never ran: the
  // gateway refused the sandbox identity. It maps to the not-run bucket, with
  // the denial cause so refresh can tell it from a dead runner. A non-zero exit
  // without the class, including an exit 0 whose streams merely mention the
  // signatures, keeps its current shape.
  if (outcome.exitCode !== 0 && isIdentityDenial(outcome.stderr)) {
    throw makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE);
  }
  return outcome;
}
