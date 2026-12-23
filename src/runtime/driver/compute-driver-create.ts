// The create checks of compute-driver.ts: the request against the realm profile, the sandbox's workspace, and its launch
// material. The checks read only. They make no libpod call and write nothing.

import type { DirectoryGrant } from "../../contract/validate.js";
import { makeRealmError } from "../../core/errors.js";
import { bindRoot, isInsideRoot } from "../../fs/root.js";
import { DirectoryGrantStore, neverGrantablePaths, pinnedEffectiveGrants } from "../../session/directory-grant-store.js";
import { isSessionId } from "../../session/paths.js";
import { readWorkspaceEntry, verifyWorkspaceEntry } from "../../session/workspace-registry.js";
import { DESKTOP_PROOF_IMAGE, refuseAttach } from "../desktop-attach.js";
import { profileResources, resourcesWithinProfile, type ContainerResources } from "../hardening.js";
import type { ContainerSpec } from "../libpod-client.js";
import { REALM_SANDBOX_NAME_PREFIX } from "../openshell.js";
import { assertSocketPathsFit, channelPathsOf } from "./channel.js";
import { decodeLaunchAuthentication, type LaunchAuthentication } from "./isolation/launch.js";
import { logStageRefusal, refusal, type RefusalCheck, type RefusalScope } from "./refusal.js";
import { CONTAINER_CONTROL_SOCKET, type RuntimeVerificationKey } from "./runtime-channel.js";
import { sandboxBindingOf } from "./sandbox-binding.js";
import { secretDirOf } from "./secret-store.js";
import type { ComputeDriverConfig, DriverSandboxMessage, ResourceQuantityMessage } from "./compute-driver.js";
import { containerNameOf, recordCause, recordedCodeOf, WORKSPACE_ID_PATTERN } from "./compute-driver-state.js";

// NON-ADMISSION (ADR-0019, Phase 70 G1): the Phase 70 desktop proof image is
// refused by the sandbox create path until a Phase 71+ change admits it. Any
// image/tag/digest variant of it refuses fail-closed with the attach refusal
// code (REALM_NOT_ACTIVE, via desktop-attach.ts refuseAttach), never replaced
// by the runtime image. The repository markers below cover the exact proof
// reference, tag variants (`:...`), digest-pinned variants (`@sha256:...`),
// and mirror renames that keep the desktop repository name.
export function isDesktopImageRef(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  if (value === DESKTOP_PROOF_IMAGE) {
    return true;
  }
  const image = value.toLowerCase();
  return image.includes("realm-desktop") || image.includes("desktop-proof");
}

const CPU_QUANTITY_PATTERN = /^([0-9]+(?:\.[0-9]+)?)(m)?$/;
const MEMORY_QUANTITY_PATTERN = /^([0-9]+)(Ki|Mi|Gi|Ti)?$/;
const MEMORY_UNIT_BYTES: Readonly<Record<string, number>> = Object.freeze({
  "": 1,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
});
const NANOCPUS_PER_CORE = 1_000_000_000;

// The resource configuration the driver process carries beside ComputeDriverConfig (Realm 20, E15): the pids limit of every sandbox it
// creates, at or under the profile's. OpenShell's create has no pids field, so a pids budget reaches the container through this
// configuration (REALM_DRIVER_PIDS_LIMIT, src/runtime/driver/main.ts). Absent, the profile's limit applies. It is a separate
// interface so ComputeDriverConfig, a module over its size ratchet, does not grow.
export interface DriverResourceConfig {
  readonly pidsLimit?: number;
}

// A validated create: the gateway's sandbox name and id, its workspace, the spec the lifecycle takes, and the launch material
// the driver stores for the sandbox, with its decoded authentication.
export interface CreatePlan {
  readonly sandboxName: string;
  readonly sandboxId: string;
  readonly workspace: string;
  readonly spec: ContainerSpec;
  // The launch material, or undefined when the request carries none. CreateSandbox refuses a plan without it.
  readonly launch: Uint8Array | undefined;
  readonly authentication: LaunchAuthentication | undefined;
}

// The built-in path carries no isolation backend selection: the gateway selects the built-in backend by name, and the
// driver is not told of it. A selection that arrives anyway is refused before any write or libpod call.
function refuseIsolationSelection(selection: unknown, scope: RefusalScope): void {
  if (selection !== undefined && selection !== null) {
    throw refusal(scope, "create.isolation_backend");
  }
}

// Runs one stage of the create path. A SCHEMA_INVALID the stage raises is logged with the stage's check, and the error is rethrown unchanged.
export function atStage<T>(scope: RefusalScope, check: RefusalCheck, work: () => T): T {
  try {
    return work();
  } catch (error: unknown) {
    logStageRefusal(scope, check, error);
    throw error;
  }
}

// The host directory a sandbox mounts at /workspace: the directory its workspace registry entry names, verified now. The sandbox name
// is "realm-" plus the session id. A name without the prefix, or an id outside the safe set, is refused, and so is a name with no
// usable entry. Reads only.
function resolveSandboxWorkspace(config: ComputeDriverConfig, sandboxName: string, scope: RefusalScope): string {
  const sessionId = sandboxName.startsWith(REALM_SANDBOX_NAME_PREFIX) ? sandboxName.slice(REALM_SANDBOX_NAME_PREFIX.length) : "";
  if (!isSessionId(sessionId)) {
    throw refusal(scope, "create.workspace");
  }
  const workspace = registeredWorkspaceOf(config, sessionId, scope);
  if (workspace === undefined) {
    throw refusal(scope, "create.workspace");
  }
  return workspace;
}

// The verified real path of the directory the registry entry for a session id names. Undefined when there is no entry, the entry
// lies outside the ceiling, or the registry read or the verify throws. A throw is recorded as a cause line with its code. Reads only.
function registeredWorkspaceOf(config: ComputeDriverConfig, sessionId: string, scope: RefusalScope): string | undefined {
  try {
    const entry = readWorkspaceEntry(config.stateDir, sessionId);
    if (entry === null || !isInsideRoot(bindRoot(config.workspaceRoot), entry.workspaceRoot)) {
      return undefined;
    }
    return verifyWorkspaceEntry(entry).realPath;
  } catch (error: unknown) {
    recordCause(scope, "workspace verify failed", recordedCodeOf(error));
    return undefined;
  }
}

// Checks a create request against the realm profile and returns the lifecycle spec and the launch material when it carries any.
// Every refusal is SCHEMA_INVALID, logged with its RPC and check, and no libpod call is made. Launch material that is present must
// decode for this driver's gateway, on both RPCs, before any write. An absent bundle is not refused here: CreateSandbox refuses it
// (createSandbox), so ValidateSandboxCreate can run before the gateway mints the bundle.
export function planCreate(
  sandbox: DriverSandboxMessage | null | undefined,
  config: ComputeDriverConfig & DriverResourceConfig,
  scope: RefusalScope,
): CreatePlan {
  if (sandbox === null || sandbox === undefined) {
    throw refusal(scope, "create.sandbox");
  }
  const sandboxId = sandbox.id ?? "";
  const sandboxName = sandbox.name ?? "";
  const workspace = sandbox.workspace ?? "";
  const containerName = sandboxName === "" ? undefined : containerNameOf(sandboxName);
  if (sandboxId === "" || containerName === undefined) {
    throw refusal(scope, "create.identity");
  }
  if (!WORKSPACE_ID_PATTERN.test(workspace)) {
    throw refusal(scope, "create.workspace");
  }
  const spec = sandbox.spec;
  const template = spec?.template;
  if (spec === null || spec === undefined || template === null || template === undefined) {
    throw refusal(scope, "create.spec");
  }
  // NON-ADMISSION comes first: a desktop image/tag/digest refuses with the
  // attach refusal code (REALM_NOT_ACTIVE, via refuseAttach), not the
  // profile-mismatch SCHEMA_INVALID below. No fallback to the runtime image,
  // no admit-on-unknown, no warn-and-continue.
  if (isDesktopImageRef(template.image)) {
    throw refusal(scope, "create.image", refuseAttach(`${scope.rpc}:create.image`).code);
  }
  // The image must be the configured digest exactly. A tag, or any other digest, is refused.
  if (template.image !== config.sandboxImage) {
    throw refusal(scope, "create.image");
  }
  const gpu = spec.resource_requirements?.gpu;
  if (gpu !== undefined && gpu !== null) {
    throw refusal(scope, "create.gpu");
  }
  const resources = resolveResources(template.resources, config, scope);
  // The container is built from the realm profile alone. Caller-supplied platform or driver config could reach the
  // network, mounts or capabilities, so it is refused. So are environment and a user-namespace request.
  if (!structIsEmpty(template.platform_config) || !structIsEmpty(template.driver_config)) {
    throw refusal(scope, "create.runtime_config");
  }
  if (template.user_namespaces === true) {
    throw refusal(scope, "create.user_namespaces");
  }
  refuseIsolationSelection(spec.isolation_backend, scope);
  if (hasEntries(spec.environment) || hasEntries(template.environment)) {
    throw refusal(scope, "create.environment");
  }
  // The runtime is PID 1 whatever the argv, so an empty argv is not refused. An empty argument is still refused, as at HEAD.
  if ((spec.command ?? []).some((argument) => argument === "")) {
    throw refusal(scope, "create.command");
  }
  const launch = launchMaterialOf(spec.launch_authentication);
  const authentication = launch === undefined ? undefined : decodeLaunchAuthentication(launch, config.gatewayId, scope);
  // The control socket and the SSH socket must fit a unix socket address on the host, and the control socket in the container.
  // Checked before any write or libpod call.
  const channel = atStage(scope, "create.identity", () => channelPathsOf(secretDirOf(config.secretRoot, containerName)));
  atStage(scope, "create.socket_path", () => {
    assertSocketPathsFit([channel.controlSocket, channel.sshSocket, CONTAINER_CONTROL_SOCKET]);
  });
  // The container's mounts are the sandbox binding, which the lifecycle verifies the container against. Its workspace is the directory
  // the registry entry for this sandbox names, verified now.
  const workspaceDir = resolveSandboxWorkspace(config, sandboxName, scope);
  // The session's effective directory grants (Realm for AI Surfaces), read from the grant
  // store the daemon owns: this driver runs host-side in the daemon's trust domain, so it
  // reads the record directly. A store that cannot be read grants nothing — the create
  // proceeds ungranted rather than widened on a guess, and the daemon's grant service has
  // already logged the unreadable store at restore.
  const sessionId = containerName.startsWith(REALM_SANDBOX_NAME_PREFIX) ? containerName.slice(REALM_SANDBOX_NAME_PREFIX.length) : "";
  let grantRecords: readonly DirectoryGrant[] = [];
  if (isSessionId(sessionId)) {
    try {
      grantRecords = new DirectoryGrantStore(config.stateDir).load(sessionId);
    } catch {
      grantRecords = [];
    }
  }
  // Re-pinned at this use (F-1) and lattice-checked (F-2): a swapped or protected
  // directory is never bind-mounted; it folds out ungranted like an unreadable store.
  const effectiveGrants = pinnedEffectiveGrants(
    grantRecords,
    workspaceDir,
    Date.now(),
    neverGrantablePaths(config.stateDir, [config.sandboxStateRoot, config.secretRoot]),
  ).grants;
  const binding = atStage(scope, "create.identity", () =>
    sandboxBindingOf(
      { workspaceRoot: workspaceDir, stateRoot: config.sandboxStateRoot, secretRoot: config.secretRoot },
      containerName,
      effectiveGrants,
    ),
  );
  return {
    sandboxName,
    sandboxId,
    workspace,
    launch,
    authentication,
    spec: {
      sandboxName: containerName,
      image: template.image,
      workspaceDir: binding.workspaceRoot,
      stateDir: binding.stateDir,
      channelDir: binding.channelDir,
      ...(binding.grants.length === 0 ? {} : { grantMounts: binding.grants }),
      ...(resources === undefined ? {} : { resources }),
    },
  };
}

// The launch material a request carries, or undefined when it carries none. proto3 bytes arrive empty when unset, so an empty
// buffer is no material.
function launchMaterialOf(value: Uint8Array | null | undefined): Uint8Array | undefined {
  return value === undefined || value === null || value.length === 0 ? undefined : value;
}

// The gateway's verification keys as the runtime's bootstrap names them: each PEM as text. A key that is not UTF-8 is refused.
export function runtimeKeysOf(authentication: LaunchAuthentication): RuntimeVerificationKey[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return authentication.verificationKeys.map((key) => {
    try {
      return { keyId: key.keyId, publicKeyPem: decoder.decode(key.publicKeyPem) };
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
  });
}

// The sandbox's resources from the request (Realm 20, E15: a session spec can only tighten). Each non-empty CPU and memory value
// must be a positive whole number of nanocpus or bytes at or under the realm profile's, and the values the request sets for one
// resource (its request and its limit) must agree. An empty value means the request did not set it, and the profile's applies. The
// pids limit is the driver's own configuration (config.pidsLimit), which OpenShell's create has no field for, and is bounded by the
// profile the same way. Returns undefined when the result is the profile exactly, so an untightened sandbox is created as before.
function resolveResources(
  resources: ResourceQuantityMessage | null | undefined,
  config: DriverResourceConfig,
  scope: RefusalScope,
): ContainerResources | undefined {
  const profile = profileResources();
  const cpus = [resources?.cpu_request, resources?.cpu_limit].filter((value): value is string => value !== undefined && value !== "").map(cpuNanos);
  const memories = [resources?.memory_request, resources?.memory_limit].filter((value): value is string => value !== undefined && value !== "").map(memoryBytes);
  const nanoCpus = cpus[0] ?? profile.nanoCpus;
  const memory = memories[0] ?? profile.memoryBytes;
  const resolved: ContainerResources = { nanoCpus, memoryBytes: memory, pidsLimit: config.pidsLimit ?? profile.pidsLimit };
  const agree = cpus.every((value) => value === nanoCpus) && memories.every((value) => value === memory);
  if (!agree || !Number.isInteger(nanoCpus) || !Number.isInteger(memory) || !resourcesWithinProfile(resolved)) {
    throw refusal(scope, "create.resources");
  }
  return resolved.nanoCpus === profile.nanoCpus && resolved.memoryBytes === profile.memoryBytes && resolved.pidsLimit === profile.pidsLimit
    ? undefined
    : resolved;
}

// A Kubernetes-style CPU quantity ("2", "0.5", "2000m") as nanocpus. An unparseable value gives undefined, which never
// matches the profile.
function cpuNanos(quantity: string): number | undefined {
  const match = CPU_QUANTITY_PATTERN.exec(quantity);
  if (match === null) {
    return undefined;
  }
  const cores = Number(match[1]) * (match[2] === "m" ? 0.001 : 1);
  return cores * NANOCPUS_PER_CORE;
}

// A memory quantity ("1Gi", "1024Mi", "1073741824") as bytes. An unparseable value gives undefined.
function memoryBytes(quantity: string): number | undefined {
  const match = MEMORY_QUANTITY_PATTERN.exec(quantity);
  if (match === null) {
    return undefined;
  }
  const unit = MEMORY_UNIT_BYTES[match[2] ?? ""];
  return unit === undefined ? undefined : Number(match[1]) * unit;
}

// google.protobuf.Struct as the loader delivers it: {fields: {...}}. An unset Struct is null.
function structIsEmpty(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value !== "object") {
    return false;
  }
  const fields: unknown = "fields" in value ? value.fields : value;
  return fields === null || fields === undefined || (typeof fields === "object" && Object.keys(fields).length === 0);
}

function hasEntries(map: Readonly<Record<string, string>> | null | undefined): boolean {
  return map !== null && map !== undefined && Object.keys(map).length > 0;
}
