// The refusal log of the compute driver (phase 9.5). Every refusal that the create check (planCreate), the launch-material decoder,
// or a create stage (compute-driver.ts) raises writes one line: the RPC it arrived on, the check that refused it,
// and the catalogue code. The RPC and the check are closed sets of constant names, so a line never carries a value, a path, a key
// or a token. An operator reads the check name to see why a create was refused.
//
// Adoption lines (RES-02) share this sink. An adoption writes one line for each container it keeps and one for each it removes, with
// the closed cause it was removed for. They name a container id and a cause, and no other value (logAdoptionKept, logAdoptionRemoved).

import { makeRealmError, RealmError, type ErrorCode } from "../../core/errors.js";
import { ADOPTION_CAUSES, type AdoptionCause } from "./lifecycle.js";

// The driver entry point a refusal arrived on. Both are compute RPCs.
const DRIVER_RPCS = ["ValidateSandboxCreate", "CreateSandbox"] as const;
export type DriverRpc = (typeof DRIVER_RPCS)[number];

// The checks that refuse a create. Each names one rule, and none names a value.
const REFUSAL_CHECKS = [
  "create.sandbox",
  "create.identity",
  "create.workspace",
  // No live sandbox of this driver still runs on the pinned root, and no other create holds it.
  "create.pinned_root_held",
  "create.spec",
  "create.image",
  "create.gpu",
  "create.resources",
  "create.runtime_config",
  "create.user_namespaces",
  "create.isolation_backend",
  "create.environment",
  "create.command",
  "create.launch_authentication",
  // The state directory is new, and its root exists or was created for it.
  "create.state_dir",
  // The sandbox's secret directory does not exist yet.
  "create.secret_dir",
  // The control socket path fits a unix socket address on the host and in the container.
  "create.socket_path",
  // The launch material is written to the secret directory.
  "create.launch_material",
  // The channel directory, the runtime's TLS identity and its channel are built.
  "create.channel",
  // The bootstrap and the descriptor agree before the lifecycle runs.
  "create.runtime_files",
  // The lifecycle creates the container, and the runtime's files are written before it starts.
  "create.container",
  // The runtime's listener, the removal of its key, and the host supervisor start.
  "create.start",
  "launch.json",
  "launch.fields",
  "launch.supervisor",
  "launch.session_id",
  "launch.runtime_generation",
  "launch.session_rotation",
  "launch.auth_epoch",
  "launch.token",
  "launch.expires_at",
  "launch.gateway_id",
  "launch.verification_keys",
  "launch.key_id",
  "launch.key_bytes",
  "launch.key_material",
] as const;
export type RefusalCheck = (typeof REFUSAL_CHECKS)[number];

// Receives one refusal line without its newline. The driver writes to stderr unless a caller injects another sink.
export type RefusalLog = (line: string) => void;

export interface RefusalScope {
  readonly rpc: DriverRpc;
  readonly log: RefusalLog;
}

function stderrRefusalLog(line: string): void {
  process.stderr.write(`${line}\n`);
}

// The scope of one RPC: its name, and the sink the driver was configured with (stderr when none).
export function refusalScope(rpc: DriverRpc, log: RefusalLog | undefined): RefusalScope {
  return { rpc, log: log ?? stderrRefusalLog };
}

// Whether a name belongs to a closed set. The refusal line writes only set members, so no other name reaches the log.
function isDriverRpc(value: string): value is DriverRpc {
  const rpcs: readonly string[] = DRIVER_RPCS;
  return rpcs.includes(value);
}

function isRefusalCheck(value: string): value is RefusalCheck {
  const checks: readonly string[] = REFUSAL_CHECKS;
  return checks.includes(value);
}

// Writes the refusal line for a check. The line names the RPC, the check and the code, and no value.
function logRefusal(scope: RefusalScope, check: RefusalCheck, code: ErrorCode): void {
  if (!isDriverRpc(scope.rpc) || !isRefusalCheck(check)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  scope.log(`realm compute driver refused: rpc=${scope.rpc} check=${check} code=${code}`);
}

// Writes the refusal line and returns the error to throw. A refusal carries SCHEMA_INVALID unless the caller names the code of
// the state it refuses on, and that code is logged too.
export function refusal(scope: RefusalScope, check: RefusalCheck, code: ErrorCode = "SCHEMA_INVALID"): RealmError {
  logRefusal(scope, check, code);
  return makeRealmError(code);
}

// Logs a stage's refusal when the error the stage raised is SCHEMA_INVALID. The check names the stage. Any other error writes nothing.
export function logStageRefusal(scope: RefusalScope, check: RefusalCheck, error: unknown): void {
  if (error instanceof RealmError && error.code === "SCHEMA_INVALID") {
    logRefusal(scope, check, "SCHEMA_INVALID");
  }
}

// Whether a name belongs to the adoption cause set. A name outside it is never written.
function isAdoptionCause(value: string): value is AdoptionCause {
  const causes: readonly string[] = ADOPTION_CAUSES;
  return causes.includes(value);
}

// The container id an adoption line names: a container id or name. A value of any other shape is refused, so no line can carry a
// separator or a line break.
const ADOPTION_CONTAINER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

// Writes the adoption line of a kept container: its id, and nothing else.
export function logAdoptionKept(log: RefusalLog | undefined, containerId: string): void {
  if (!ADOPTION_CONTAINER_ID.test(containerId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const sink = log ?? stderrRefusalLog;
  sink(`realm compute driver adoption adopted: container=${containerId}`);
}

// Writes the line of a kept container whose supervisor could not be respawned: its sandbox, the catalogue code, and whether
// the sandbox was removed (no: it stays registered as failed).
export function logRespawnFailed(log: RefusalLog | undefined, sandboxName: string, code: ErrorCode, removed: boolean): void {
  const sink = log ?? stderrRefusalLog;
  sink(`realm compute driver adoption respawn failed: sandbox=${supervisorNameOf(sandboxName)} code=${code} removed=${removed ? "yes" : "no"}`);
}

// Writes the adoption line of a removed container: its id, and the closed cause it was removed for.
export function logAdoptionRemoved(log: RefusalLog | undefined, containerId: string, cause: AdoptionCause): void {
  if (!ADOPTION_CONTAINER_ID.test(containerId) || !isAdoptionCause(cause)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const sink = log ?? stderrRefusalLog;
  sink(`realm compute driver adoption removed: container=${containerId} cause=${cause}`);
}

// The supervisor lines: a host supervisor's spawn, its exit, and a spawn that failed. They name a sandbox, a process id, an exit code,
// a signal or a catalogue code, and no value. They go to the driver's stderr log, not to an injected RefusalLog, which carries the
// refusal and adoption lines alone. A sandbox name outside the container-name shape is written as invalid, so no line can carry a
// separator or a line break.
const SUPERVISOR_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function supervisorNameOf(sandboxName: string | undefined): string {
  if (sandboxName === undefined) {
    return "none";
  }
  return SUPERVISOR_NAME.test(sandboxName) ? sandboxName : "invalid";
}

// Writes the line of a supervisor that spawned: its sandbox and its process id.
export function logSupervisorSpawned(sandboxName: string | undefined, pid: number | undefined): void {
  stderrRefusalLog(`realm compute driver supervisor spawned: sandbox=${supervisorNameOf(sandboxName)} pid=${String(pid ?? "none")}`);
}

// Writes the line of a supervisor that exited, however it exited: its pid, the exit code, and the signal that ended it.
export function logSupervisorExited(
  sandboxName: string | undefined,
  pid: number | undefined,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  stderrRefusalLog(
    `realm compute driver supervisor exited: sandbox=${supervisorNameOf(sandboxName)} pid=${String(pid ?? "none")} code=${String(code ?? "none")} signal=${signal ?? "none"}`,
  );
}

// Writes the line of a supervisor that could not be spawned: its sandbox and the catalogue code of the refusal.
export function logSupervisorSpawnFailed(sandboxName: string | undefined, code: ErrorCode): void {
  stderrRefusalLog(`realm compute driver supervisor spawn failed: sandbox=${supervisorNameOf(sandboxName)} code=${code}`);
}

// Writes the line of a supervisor whose output log could not be opened: its sandbox and the system error code. Its output is discarded.
export function logSupervisorLogUnavailable(sandboxName: string | undefined, code: string): void {
  stderrRefusalLog(`realm compute driver supervisor log unavailable: sandbox=${supervisorNameOf(sandboxName)} code=${code} output=discarded`);
}
