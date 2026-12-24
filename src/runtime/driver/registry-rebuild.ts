// The startup rebuild of the driver's registry (CS-3 and CS-6). DriverLifecycle.adoptSurvivors keeps each container that still conforms,
// but a restarted driver holds none of the state createSandbox keeps in memory for it: the registry entry that names the sandbox's id,
// workspace and container, and the host supervisor, which exited with the previous driver. This module rebuilds both for each adopted
// sandbox before the driver returns from startup. A survivor whose supervisor cannot be respawned is destroyed, so no sandbox is left
// half-registered, one line names it and the catalogue code, and the other survivors are still served. A survivor that cannot be
// destroyed either is registered as failed (not ready, its container stopped), so List stays complete and a Delete can retry. Only
// when not even its sandbox id can be read does the start fail, with the destruction's error.
//
// The sandbox id is read from the runtime descriptor that createSandbox wrote in the sandbox's secret directory. The launch material is
// decoded with the gateway's rules, and the supervisor is started through launchSandboxSupervisor, the spawn createSandbox uses.

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../../core/errors.js";
import { hardeningEvidenceDigest } from "../hardening.js";
import { sessionOfRealmSandbox } from "../openshell.js";
import { channelPathsOf, fixRootfulChannelOwnership, generateRuntimeTls, makeChannelDirectory, removeKeyFile, writeRuntimeFiles } from "./channel.js";
import type { ComputeDriver, ComputeDriverConfig, RuntimeHost, SandboxRecord } from "./compute-driver.js";
import { addCleanupNote, SUPERVISOR_NOT_STOPPED } from "./compute-driver-state.js";
import { runtimeKeysOf } from "./compute-driver-create.js";
import { decodeLaunchAuthentication } from "./isolation/launch.js";
import type { AdoptionRoots, DriverLifecycle } from "./lifecycle.js";
import { logRespawnFailed, refusalScope } from "./refusal.js";
import { assertRuntimeFilesAgree, buildRuntimeChannel, runtimeServerName } from "./runtime-channel.js";
import { LAUNCH_FILE_NAME, presentSecretEntries, removeSecretEntries, secretDirOf } from "./secret-store.js";
import { launchSandboxSupervisor, type SupervisorHandle } from "./supervisor.js";

// One sandbox the adoption kept: its gateway name and its container id.
export interface AdoptedSurvivor {
  readonly sandboxName: string;
  readonly containerId: string;
}

// A sandbox whose supervisor is respawned: the registry record the rebuild gives it, and the supervisor it runs under.
interface RespawnedSandbox {
  readonly record: SandboxRecord;
  readonly supervisor: SupervisorHandle;
}

// What the rebuild writes to and reads from: the driver whose registry it fills, the lifecycle that destroys a survivor it cannot
// rebuild, the driver configuration the supervisor is started from, and the runtime host that spawns it.
export interface RegistryRebuildDeps {
  readonly driver: Pick<ComputeDriver, "adoptSandbox">;
  readonly lifecycle: Pick<DriverLifecycle, "delete" | "restartAdopted">;
  readonly roots: AdoptionRoots;
  readonly config: ComputeDriverConfig;
  readonly runtime: Pick<RuntimeHost, "awaitListener" | "spawnSupervisor">;
  // Told the container id of each survivor that was not kept.
  readonly onDropped?: (containerId: string) => void;
}

// The supervisor of a survivor registered as failed: it has already exited, so the driver marks the sandbox failed and stops
// its container, as it does for any supervisor that exits.
const ABSENT_SUPERVISOR: SupervisorHandle = Object.freeze({
  exited: Promise.resolve(),
  hasExited: () => true,
  stop: () => Promise.resolve(),
});

// Rebuilds the registry entry and the supervisor of each adopted sandbox, in the order the adoption listed them. Every survivor is respawned
// before any is registered. One that fails is handled on its own (see the file header). When the rebuild does reject, the supervisors
// already started are stopped without being registered: the driver is discarded on a rejected start, and a supervisor left running would
// keep the process alive. Those containers stay, so the next start adopts them again.
export async function rebuildRegistry(deps: RegistryRebuildDeps, adopted: readonly AdoptedSurvivor[]): Promise<void> {
  const respawned: { sandboxName: string; started: RespawnedSandbox }[] = [];
  for (const { sandboxName, containerId } of adopted) {
    // Capture the sandbox id before any delete attempt: a partial delete may already have
    // removed the descriptor, and the failed registration below must not depend on re-reading it.
    const capturedSandboxId = sandboxIdIfReadable(deps.config, sandboxName);
    try {
      respawned.push({ sandboxName, started: await respawnSupervisor(deps, sandboxName, containerId) });
    } catch (error: unknown) {
      const code: ErrorCode = error instanceof RealmError ? error.code : "OPENSHELL_START_FAILED";
      try {
        await deps.lifecycle.delete(sandboxName);
        logRespawnFailed(deps.config.refusalLog, sandboxName, code, true);
        deps.onDropped?.(containerId);
      } catch (removal: unknown) {
        const failed = failedRecordOf(deps.config, sandboxName, containerId, capturedSandboxId);
        if (failed === undefined) {
          const stops = await Promise.allSettled(respawned.map(({ started }) => started.supervisor.stop()));
          // The cleanup's own failure is reported: a container left standing is the graver fault.
          const refusal = removal instanceof RealmError ? removal : makeRealmError("CLEANUP_FAILED");
          // A supervisor that did not stop is named beside the failure, which it does not replace.
          if (stops.some((stop) => stop.status === "rejected")) {
            addCleanupNote(refusal, [SUPERVISOR_NOT_STOPPED]);
          }
          throw refusal;
        }
        logRespawnFailed(deps.config.refusalLog, sandboxName, code, false);
        respawned.push({ sandboxName, started: failed });
      }
    }
  }
  for (const { sandboxName, started } of respawned) {
    deps.driver.adoptSandbox(sandboxName, started.record, started.supervisor);
  }
}

// Starts the host supervisor of one adopted sandbox and returns its registry record. The checks are the ones createSandbox runs before it
// starts a supervisor: the descriptor names the sandbox, the launch material decodes for this gateway, and it carries the SSH host key the
// supervisor binds with. The refusals are logged under CreateSandbox, the RPC whose checks they are, and name no value.
async function respawnSupervisor(
  deps: RegistryRebuildDeps,
  sandboxName: string,
  containerId: string,
): Promise<RespawnedSandbox> {
  const { config } = deps;
  const sessionId = sessionOfRealmSandbox(sandboxName);
  if (sessionId === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const secretDir = secretDirOf(config.secretRoot, sandboxName);
  const channel = channelPathsOf(secretDir);
  const sandboxId = sandboxIdOf(channel.descriptor);
  const authentication = decodeLaunchAuthentication(
    readSecretFile(join(secretDir, LAUNCH_FILE_NAME)),
    config.gatewayId,
    refusalScope("CreateSandbox", config.refusalLog),
  );
  if (!authentication.supervisor.hasSshHostPrivateKey) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  // The runtime in the adopted container is bound to the previous driver's supervisor and consumed its bootstrap and TLS key, so a new
  // supervisor cannot attach to it. The container restarts, and the runtime's channel is rebuilt while it is stopped: the entries the
  // previous generation left (its channel and TLS directories, ssh socket, descriptor and auth bundle) are removed, the leaf is issued
  // again, and the bootstrap, descriptor and auth bundle are written from the retained launch material, as a create writes them. A failed
  // step leaves the survivor to the destroy path in rebuildRegistry.
  const serverName = runtimeServerName(authentication.supervisor.sessionId);
  const trust: { caPem: string } = { caPem: "" };
  await deps.lifecycle.restartAdopted(sandboxName, deps.roots, async () => {
    removeSecretEntries(
      secretDir,
      presentSecretEntries(secretDir).filter((path) => basename(path) !== LAUNCH_FILE_NAME),
    );
    makeChannelDirectory(channel);
    trust.caPem = await generateRuntimeTls(channel, serverName);
    const files = buildRuntimeChannel({
      sandboxId,
      containerName: sandboxName,
      image: config.sandboxImage,
      gatewayId: authentication.gatewayId,
      supervisor: authentication.supervisor,
      verificationKeys: runtimeKeysOf(authentication),
      serverName,
      trustAnchorPem: trust.caPem,
      controlSocketHostPath: channel.controlSocket,
      evidenceDigest: hardeningEvidenceDigest(config.sandboxImage),
    });
    assertRuntimeFilesAgree(files.bootstrap, files.descriptor);
    writeRuntimeFiles(channel, files);
    if (config.allowRootfulPodman) {
      fixRootfulChannelOwnership(channel, join(config.sandboxStateRoot, sandboxName));
    }
  });
  await deps.runtime.awaitListener(channel.controlSocket, { caPem: trust.caPem, serverName });
  // The handshake completed, so the runtime has loaded its key, as at create.
  removeKeyFile(channel.privateKey);
  const supervisor = await launchSandboxSupervisor(deps.runtime, {
    binary: config.supervisor.binary,
    gatewayEndpoint: config.supervisor.gatewayEndpoint,
    gatewayCaPath: config.supervisor.gatewayCaPath,
    image: config.sandboxImage,
    sandboxId,
    sandboxName,
    secretDir,
    sshSocketPath: channel.sshSocket,
  });
  // A supervisor that exited before the rebuild registers it is a failed start, as it is for a create.
  if (supervisor.hasExited()) {
    throw makeRealmError("OPENSHELL_START_FAILED");
  }
  // createSandbox keeps the gateway's workspace identifier in memory only, and no artifact retains it. The adopted record therefore carries
  // the session the sandbox name names, which is the key the realm binds the sandbox's workspace by.
  return {
    record: {
      id: sandboxId,
      workspace: sessionId,
      containerName: sandboxName,
      runtimeIdentity: containerId,
      supervisorExited: false,
    },
    supervisor,
  };
}

// The failed registration of a survivor that could be neither respawned nor destroyed, or undefined when its sandbox id
// cannot be read.
function sandboxIdIfReadable(config: ComputeDriverConfig, sandboxName: string): string | undefined {
  try {
    return sandboxIdOf(channelPathsOf(secretDirOf(config.secretRoot, sandboxName)).descriptor);
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      return undefined;
    }
    throw error;
  }
}

function failedRecordOf(
  config: ComputeDriverConfig,
  sandboxName: string,
  containerId: string,
  capturedId?: string,
): RespawnedSandbox | undefined {
  const sessionId = sessionOfRealmSandbox(sandboxName);
  if (sessionId === undefined) {
    return undefined;
  }
  const id = capturedId ?? sandboxIdIfReadable(config, sandboxName);
  if (id === undefined) {
    return undefined;
  }
  return {
    record: { id, workspace: sessionId, containerName: sandboxName, runtimeIdentity: containerId, supervisorExited: true },
    supervisor: ABSENT_SUPERVISOR,
  };
}

// The gateway's sandbox id, as the runtime descriptor names it (boundary_id). A file that is missing, is not JSON, or lacks the id refuses
// with SCHEMA_INVALID, and the refusal names no value.
function sandboxIdOf(descriptorPath: string): string {
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(descriptorPath, "utf8"));
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const id = typeof document === "object" && document !== null && "boundary_id" in document ? document.boundary_id : undefined;
  if (typeof id !== "string" || id === "") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return id;
}

// The bytes of a file in a sandbox's secret directory. A file that cannot be read refuses with SCHEMA_INVALID and names no path.
function readSecretFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}
