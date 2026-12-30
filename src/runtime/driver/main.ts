// The compute driver process (phase 9.4, PD-05; phase 9.5 starts the sandbox runtime on the built-in path). It runs as its own
// process under the realm account's user unit (HC-04). This module is the only place the driver reads process.env. It reads the
// configuration, validates it, writes the sandbox seccomp profile, claims the driver's socket, adopts the surviving sandboxes, and rebuilds
// the registry of each before any request can act on a container or a secret (PRD-CTR-03).

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDirectEntry, podmanSocketPath, resolveConfigPath, withRuntimeDirFallback } from "../host-paths.js";
import { loadRuntimeConfig, runtimeRootsOf, type RuntimeRoots } from "../config.js";
import { readRuntimeConfigFile } from "../config-file.js";
import { makeRealmError, RealmError } from "../../core/errors.js";
import { refuseInspectorSignal } from "../../core/inspector-signal.js";
import { HARDENING_PROFILE } from "../hardening.js";
import { LibpodClient } from "../libpod-client.js";
import {
  ComputeDriver,
  computeDriverImplementation,
  isImplementationVersion,
  loadComputeDriverService,
  type ComputeDriverConfig,
  type RuntimeHost,
} from "./compute-driver.js";
import type { DriverResourceConfig } from "./compute-driver-create.js";
import { addCleanupNote } from "./compute-driver-state.js";
import { awaitRuntimeListener } from "./channel.js";
import { installSeccompProfile } from "./seccomp-delivery.js";
import { DriverLifecycle, HardeningRefusal, type AdoptionRoots, type LifecycleLibpod } from "./lifecycle.js";
import { GATEWAY_ID_PATTERN } from "../gateway-config.js";
import { assertSha256OfFile, spawnSupervisor } from "./supervisor.js";
import { rebuildRegistry } from "./registry-rebuild.js";
import { startSocketServer, type SocketServer } from "./server.js";
import { logAdoptionKept, logAdoptionRemoved } from "./refusal.js";

export const DRIVER_ENV = Object.freeze({
  name: "REALM_DRIVER_NAME",
  socket: "REALM_DRIVER_SOCKET",
  image: "REALM_DRIVER_SANDBOX_IMAGE",
  gatewayId: "REALM_DRIVER_GATEWAY_ID",
  gatewayCa: "REALM_DRIVER_GATEWAY_CA",
  supervisorBinary: "REALM_DRIVER_SUPERVISOR_BINARY",
  gatewayEndpoint: "REALM_DRIVER_GATEWAY_ENDPOINT",
  // Optional: the lowercase hex sha256 the host supervisor file must have. Every other name here is required.
  supervisorSha256: "REALM_DRIVER_SUPERVISOR_SHA256",
  // Optional: the pids limit of every sandbox the driver creates, a whole number at or under the hardening profile's (Realm 20,
  // E15). Unset, the profile's limit applies.
  pidsLimit: "REALM_DRIVER_PIDS_LIMIT",
});

// A driver name is a short lowercase token. The gateway's [openshell.drivers.<name>] table names it.
const DRIVER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
// The same digest-pinned form the runtime config accepts (D-52).
const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
// The package manifest sits four levels above the built module, dist/src/runtime/driver/main.js. The driver runs from dist.
// The release job bumps the manifest, so the version is read at startup, never copied into source.
const PACKAGE_JSON_RELATIVE_PATH = "../../../../package.json";
// The problem a failed close after a start failure reports. It names the catalogue code, as the note on the refusal does.
const SERVER_NOT_CLOSED = "The server was not closed and its socket removed (cleanup code CLEANUP_FAILED).";

export interface DriverProcessConfig {
  readonly socketPath: string;
  readonly libpodSocketPath: string;
  readonly driver: ComputeDriverConfig & DriverResourceConfig;
  // The sha256 the host supervisor file must have, checked at load and again right before each spawn. Absent means no pin.
  readonly supervisorSha256?: string;
  // Explicit operator opt-in to accept a non-rootless Podman, set only when REALM_ALLOW_ROOTFUL_PODMAN is "1". Absent means no opt-in.
  readonly allowRootfulPodman?: boolean;
}

type Environment = Readonly<Record<string, string | undefined>>;

// Builds the process configuration from the environment and the realm config file. Socket, image, gateway and supervisor
// values stay environment variables. The three roots come from config.json through runtimeRootsOf. A stale
// REALM_DRIVER_SECRET_ROOT, REALM_DRIVER_WORKSPACE_ROOT or REALM_DRIVER_STATE_ROOT is ignored. A refusal names no value
// and no path.
export function loadDriverProcessConfig(
  env: Environment,
  implementationVersion: string,
  readConfig: (path: string) => unknown = readRuntimeConfigFile,
): DriverProcessConfig {
  const name = requiredValue(env, DRIVER_ENV.name);
  const socketPath = requiredAbsolute(env, DRIVER_ENV.socket);
  const sandboxImage = requiredValue(env, DRIVER_ENV.image);
  const roots = rootsFromConfig(env, readConfig);
  const gatewayId = requiredValue(env, DRIVER_ENV.gatewayId);
  const gatewayCaPath = requiredReadableFile(env, DRIVER_ENV.gatewayCa);
  const supervisorBinary = requiredExecutableFile(env, DRIVER_ENV.supervisorBinary);
  const gatewayEndpoint = requiredHttpsEndpoint(env, DRIVER_ENV.gatewayEndpoint);
  const supervisorSha256 = optionalSha256(env, DRIVER_ENV.supervisorSha256);
  const pidsLimit = optionalPidsLimit(env, DRIVER_ENV.pidsLimit);
  // Explicit operator opt-in to serve a non-rootless Podman. Unset (or any other value) keeps the fail-closed default.
  const allowRootfulPodman = env["REALM_ALLOW_ROOTFUL_PODMAN"] === "1";
  if (supervisorSha256 !== undefined) {
    assertSha256OfFile(supervisorBinary, supervisorSha256);
  }
  const libpodSocketPath = podmanSocketPath(env);
  if (!DRIVER_NAME_PATTERN.test(name) || !IMAGE_PATTERN.test(sandboxImage) || !GATEWAY_ID_PATTERN.test(gatewayId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (libpodSocketPath === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    socketPath,
    libpodSocketPath,
    driver: {
      driverName: name,
      sandboxImage,
      sandboxStateRoot: roots.sandboxStateRoot,
      secretRoot: roots.secretRoot,
      workspaceRoot: roots.workspaceRoot,
      stateDir: roots.stateDir,
      implementationVersion,
      gatewayId,
      supervisor: { binary: supervisorBinary, gatewayEndpoint, gatewayCaPath },
      ...(allowRootfulPodman ? { allowRootfulPodman: true } : {}),
      ...(pidsLimit === undefined ? {} : { pidsLimit }),
      // Only what the never-grantable set of directory grants is derived from.
      env: { HOME: env["HOME"], XDG_CONFIG_HOME: env["XDG_CONFIG_HOME"] },
    },
    ...(supervisorSha256 === undefined ? {} : { supervisorSha256 }),
    ...(allowRootfulPodman ? { allowRootfulPodman: true } : {}),
  };
}

function rootsFromConfig(env: Environment, readConfig: (path: string) => unknown): RuntimeRoots {
  try {
    return runtimeRootsOf(loadRuntimeConfig(readConfig(resolveConfigPath(env))));
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// Reads the build version from a package manifest. Fails closed when the file is unreadable, is not JSON, or its
// version is not a value the gateway accepts. A refusal names no value and no path.
export function readPackageVersion(packageJsonPath: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const version = typeof manifest === "object" && manifest !== null && "version" in manifest ? manifest.version : undefined;
  if (typeof version !== "string" || !isImplementationVersion(version)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return version;
}

function requiredValue(env: Environment, key: string): string {
  const value = env[key];
  if (value === undefined || value === "") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function requiredAbsolute(env: Environment, key: string): string {
  const value = requiredValue(env, key);
  if (!value.startsWith("/")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// An absolute path to a regular file the driver can read (the gateway CA).
function requiredReadableFile(env: Environment, key: string): string {
  const value = requiredAbsolute(env, key);
  try {
    if (!statSync(value).isFile()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    accessSync(value, constants.R_OK);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// An absolute path to a regular file the driver can execute (the host supervisor).
function requiredExecutableFile(env: Environment, key: string): string {
  const value = requiredAbsolute(env, key);
  try {
    if (!statSync(value).isFile()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    accessSync(value, constants.X_OK);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// A lowercase hex sha256 digest, or undefined when the variable is unset. A set value that is not that form refuses, empty included.
function optionalSha256(env: Environment, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  if (!SHA256_HEX_PATTERN.test(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// The optional pids limit: a decimal whole number in 1..the profile's pids limit. Anything else, including a value above the
// profile's, is SCHEMA_INVALID (a budget only tightens).
function optionalPidsLimit(env: Environment, key: string): number | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  const limit = /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : undefined;
  if (limit === undefined || limit > HARDENING_PROFILE.pidsLimit) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return limit;
}

// An https URL with a host: the gateway's gRPC endpoint.
function requiredHttpsEndpoint(env: Environment, key: string): string {
  const value = requiredValue(env, key);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (url.protocol !== "https:" || url.hostname === "") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// The runtime host the driver uses for the listener check and the supervisor spawn. When the process configuration carries a
// supervisor digest pin, every spawn hashes the supervisor file again and refuses with SCHEMA_INVALID on a mismatch.
export function runtimeHostOf(config: DriverProcessConfig): RuntimeHost {
  return {
    awaitListener: (controlSocket, trust) => awaitRuntimeListener(controlSocket, trust),
    spawnSupervisor: (options) =>
      spawnSupervisor(config.supervisorSha256 === undefined ? options : { ...options, expectedSha256: config.supervisorSha256 }),
  };
}

// Replacements for what startDriver reads from the process, for tests. Each one is the real one when it is absent.
export interface DriverStartSeams {
  // The libpod calls of the lifecycle and the driver. A LibpodClient on the configured socket when absent.
  readonly libpod?: LifecycleLibpod;
  // The host supervisor spawn and the listener check. The runtime host of the process configuration when absent.
  readonly runtime?: RuntimeHost;
  // The startup registry rebuild. The real one (registry-rebuild.ts) when absent.
  readonly rebuild?: typeof rebuildRegistry;
  readonly readProcStatus?: (pid: number) => string;
  readonly readOciConfig?: (path: string) => string;
}

// Builds the driver. It first writes the sandbox seccomp profile next to the driver's socket, and the libpod client names that file in
// every create. It then validates the configuration without touching libpod, and claims the driver's socket. The socket is claimed first:
// startSocketServer refuses with LOCK_CONFLICT when a live driver listens on the path and removes only a stale socket, so a second driver
// started on the same configuration is refused before it removes anything. The adoption then keeps each realm container that conforms to
// its retained binding and removes the rest, with their secret entries and volumes. The registry rebuild gives each kept sandbox its
// registry entry and a respawned host supervisor (registry-rebuild.ts). No request acts on a container or a secret ahead of either: the
// lifecycle refuses create, delete and stop with REALM_NOT_ACTIVE until the adoption has resolved, and the compute driver's readiness also
// waits for the rebuild. Create is refused until then, and List, Get and Watch wait for the rebuild rather than read a partial registry
// (PRD-CTR-03). A failed start closes the server, which removes the socket, and rethrows, so no half-started driver stays
// bound. The host supervisors of the previous generation exited when its driver's stdin pipes closed.
export async function startDriver(config: DriverProcessConfig, seams: DriverStartSeams = {}): Promise<SocketServer> {
  const seccompProfilePath = installSeccompProfile(config.socketPath);
  const libpod: LifecycleLibpod =
    seams.libpod ??
    new LibpodClient(config.libpodSocketPath, {
      seccompProfilePath,
      ...(config.allowRootfulPodman !== undefined ? { allowRootfulPodman: config.allowRootfulPodman } : {}),
    });
  const runtime = seams.runtime ?? runtimeHostOf(config);
  const lifecycle = new DriverLifecycle({
    libpod,
    env: config.driver.env,
    sandboxStateRoot: config.driver.sandboxStateRoot,
    secretRoot: config.driver.secretRoot,
    allowRootfulPodman: config.allowRootfulPodman,
    readProcStatus: seams.readProcStatus,
    readOciConfig: seams.readOciConfig,
  });
  // The readiness the compute driver waits on: the adoption has swept (lifecycle.requireSwept) and the registry rebuild below has resolved.
  // The flag is set only on resolution, so a rejected rebuild leaves the driver not ready.
  let rebuilt = false;
  const driver = new ComputeDriver(config.driver, {
    lifecycle,
    requireSwept: () => {
      lifecycle.requireSwept();
      if (!rebuilt) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
    },
    libpod,
    runtime,
  });
  const server = await startSocketServer(config.socketPath, [
    { service: loadComputeDriverService(), implementation: computeDriverImplementation(driver) },
  ]);
  try {
    const roots: AdoptionRoots = {
      workspaceStateDir: config.driver.stateDir,
      workspaceCeiling: config.driver.workspaceRoot,
      image: config.driver.sandboxImage,
    };
    const adoption = await lifecycle.adoptSurvivors(roots);
    for (const removal of adoption.removed) {
      logAdoptionRemoved(config.driver.refusalLog, removal.containerId, removal.cause);
    }
    const dropped = new Set<string>();
    await (seams.rebuild ?? rebuildRegistry)(
      { driver, lifecycle, roots, config: config.driver, runtime, onDropped: (containerId) => void dropped.add(containerId) },
      adoption.adopted,
    );
    for (const kept of adoption.adopted) {
      if (!dropped.has(kept.containerId)) {
        logAdoptionKept(config.driver.refusalLog, kept.containerId);
      }
    }
    rebuilt = true;
  } catch (error: unknown) {
    // The failure that stopped the start is the one reported. A close that also fails is named in its message, and does not replace it.
    const closed = await server.close().then(
      () => true,
      () => false,
    );
    if (closed) {
      throw error;
    }
    const refusal = error instanceof RealmError ? error : makeRealmError("INTERNAL_ERROR");
    addCleanupNote(refusal, [SERVER_NOT_CLOSED]);
    throw refusal;
  }
  return server;
}

type FatalEvent = "uncaughtException" | "unhandledRejection";

// An uncaught failure prints its catalogue code and exits 1; Node's default would print the message and stack.
export function installDriverFailureHandlers(
  writeStderr: (line: string) => void,
  exit: (code: number) => void,
  register: (event: FatalEvent, listener: (error: unknown) => void) => void = (event, listener) => void process.on(event, listener),
): void {
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    register(event, (error: unknown) => {
      writeStderr(`realm compute driver failed: ${error instanceof RealmError ? error.code : "INTERNAL_ERROR"}\n`);
      exit(1);
    });
  }
}

export async function main(): Promise<void> {
  refuseInspectorSignal();
  installDriverFailureHandlers(
    (line) => void process.stderr.write(line),
    (code) => process.exit(code),
  );
  const env = withRuntimeDirFallback({ ...process.env });
  const implementationVersion = readPackageVersion(fileURLToPath(new URL(PACKAGE_JSON_RELATIVE_PATH, import.meta.url)));
  const config = loadDriverProcessConfig(env, implementationVersion);
  const server = await startDriver(config);
  process.stdout.write(`realm compute driver ${config.driver.driverName} listening on ${server.socketPath}\n`);
  const stop = (): void => {
    server.close().then(
      () => {
        process.exit(0);
      },
      (error: unknown) => {
        // Only the catalogue code is printed. A raw error message can carry a path or a value.
        const code = error instanceof RealmError ? error.code : "INTERNAL_ERROR";
        process.stderr.write(`realm compute driver failed to stop: ${code}\n`);
        process.exit(1);
      },
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (isDirectEntry(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    // Only the catalogue code is printed. A raw error message can carry a path or a value.
    const code = error instanceof RealmError ? error.code : "INTERNAL_ERROR";
    // The cause code and the failed hardening property names are catalogue names, not values, so they are safe to print beside it.
    const cause = error instanceof RealmError && error.causeCode !== undefined ? ` cause=${error.causeCode}` : "";
    const failed = error instanceof HardeningRefusal ? ` failed=${error.failed.join(",")}` : "";
    process.stderr.write(`realm compute driver failed to start: ${code}${cause}${failed}\n`);
    process.exitCode = 1;
  });
}
