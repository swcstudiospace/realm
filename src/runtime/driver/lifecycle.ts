// Hardened container lifecycle of the driver (phase 9.3, PRD-CTR-01..03). create builds the container from a
// typed spec, runs the caller's before-start step, starts it, and proves it conforms before it is returned. delete removes a
// sandbox's own containers, its own state directory, and its secret entries. adoptSurvivors runs at every driver start, before the driver
// serves a request that acts on a container, a volume or a secret. It keeps each realm container that still conforms to its retained
// binding, removes the rest, and removes the secret entries of each sandbox it keeps no container for. startDriver rebuilds the registry
// from what it keeps (registry-rebuild.ts).
//
// Everything here goes through the closed libpod client (PD-11). The verifier is the same one session-execution
// uses (PD-13): verifyInspect over HARDENING_PROFILE, with the host evidence (the OCI config's fields and the init process's
// /proc status) attached first by attachRuntimeEvidence. The checks the verifier does not make are added here, after it. The
// state root is a constructor argument; this module reads no host environment. The secret directories are handled by secret-store.ts.

import { lstatSync, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ERROR_CODES, makeRealmError, RealmError, type ErrorCode } from "../../core/errors.js";
import { bindRoot, isInsideRoot } from "../../fs/root.js";
import { readWorkspaceEntry, verifyWorkspaceEntry } from "../../session/workspace-registry.js";
import { attachRuntimeEvidence } from "../create-evidence.js";
import { KERNEL_STATUS_FIELD, LIVE_PROPERTIES, liveCapabilityFailures, readHostProcStatus, type LiveProperty } from "../kernel-caps.js";
import { readHostOciConfig } from "../seccomp-evidence.js";
import {
  channelOptionFailures,
  CHANNEL_PROPERTIES,
  HARDENING_PROPERTIES,
  scratchVolumeLabelsOf,
  scratchVolumeNameOf,
  verifyInspect,
  type ChannelProperty,
  type HardeningBinding,
  type HardeningProperty,
} from "../hardening.js";
import {
  validateContainerSpec,
  type ContainerSpec,
  type LibpodClient,
  type LibpodContainerSummary,
  type LibpodInspect,
} from "../libpod-client.js";
import {
  isRealmSandboxName,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
  sessionOfRealmSandbox,
} from "../openshell.js";
import { listRealmContainers } from "../sweep.js";
import { CONTAINER_STOP_GRACE_MS } from "../teardown-stages.js";
import { LAUNCH_FILE_NAME, presentSecretEntries, presentTeardownEntries, removeSecretDirIfEmpty, removeSecretEntries, secretDirExists, secretDirOf, secretDirsUnder } from "./secret-store.js";
import { assertStrictlyInside } from "./fs-guards.js";
import {
  assertGrantSourcesClear,
  assertNoOverlap,
  assertNoOverlapPair,
  assertSandboxStateDir,
  assertSpecBinding,
  assertStateDirClear,
  assertWorkspaceHasNoSocket,
} from "./lifecycle-guards.js";
import { sandboxBindingOf } from "./sandbox-binding.js";
import { grantedSandboxBindingOf } from "../session-grants.js";
import type { EnvironmentLike } from "../../session/paths.js";

// The grace an adopted sandbox's container gets before the adoption restart kills it. The workload ended with the previous driver's
// generation, and the runtime ignores SIGTERM, so a long grace only holds the driver's start (and the daemon's health re-attach, which
// must not overlap the restart) for 10 s.
const ADOPTION_RESTART_GRACE_MS = 1_000;

// C1. The options every workspace mount must carry, so the workspace is not executable, suid or device-bearing.

// The libpod calls the lifecycle needs. The closed client satisfies it.
export type LifecycleLibpod = Pick<
  LibpodClient,
  | "info"
  | "createContainer"
  | "startContainer"
  | "inspectContainer"
  | "stopContainer"
  | "removeContainer"
  | "listContainersByLabel"
  | "createVolume"
  | "inspectVolume"
  | "listVolumesByLabel"
  | "removeVolume"
>;

// A step run after the container exists and before it starts. The driver writes the runtime's files here, so they are in place
// when the runtime starts and are removed by the driver when the create refuses.
export type BeforeStart = (containerId: string) => Promise<void>;

export interface DriverLifecycleOptions {
  readonly libpod: LifecycleLibpod;
  // Absolute root of the per-sandbox state directories. A sandbox's state directory is exactly <root>/<sandboxName>.
  readonly sandboxStateRoot: string;
  // Absolute root of the per-sandbox secret directories, <root>/<sandboxName>. It is never bound into a container and
  // must lie outside the state root. delete and adoptSurvivors remove the sandbox's secret entries from it.
  readonly secretRoot: string;
  // Reads the text of a host process's status file. The create-time check reads the init process through it (D-51).
  readonly readProcStatus?: ((pid: number) => string) | undefined;
  // Reads the text of a container's OCI config file. The create-time check reads its seccomp section through it. Bounded to 1 MiB by default.
  readonly readOciConfig?: ((path: string) => string) | undefined;
  // Explicit operator opt-in to accept a non-rootless Podman engine, from REALM_ALLOW_ROOTFUL_PODMAN=1 through the driver
  // configuration. Absent keeps the fail-closed default.
  readonly allowRootfulPodman?: boolean | undefined;
  // The host environment the never-grantable set of directory grants is derived from (HOME, XDG_CONFIG_HOME).
  readonly env?: EnvironmentLike | undefined;
  // Reads the device of a path without following a symlink. The workspace scan compares the device of every directory under the
  // workspace with the device of the workspace's real path, so a mount of another filesystem nested in the workspace is refused.
  // A same-filesystem bind mount shares its parent's device and is not detected. lstatSync by default.
  readonly lstat?: ((path: string) => Pick<Stats, "dev">) | undefined;
  // Removes a sandbox's state directory tree. The default removes it without following a symlink inside the tree.
  readonly removeDirectory?: ((dir: string) => void) | undefined;
}

// The driver configuration an adoption rebuilds a survivor's binding from. The lifecycle holds none of these values: the state
// directory that holds the workspace registry, the pinned workspace ceiling and the sandbox image are the driver's configuration.
export interface AdoptionRoots {
  // The driver's state directory. The workspace registry, which names each sandbox's workspace, lives under it.
  readonly workspaceStateDir: string;
  // The pinned workspace ceiling. A survivor's workspace must lie inside it.
  readonly workspaceCeiling: string;
  // The one digest-pinned sandbox image the driver creates.
  readonly image: string;
}

// The outcome of an adoption. adopted lists the containers kept, each with its sandbox name. removed lists every other realm
// container, with the cause it was removed for, once a listing proved it gone. secretsRemoved names the sandboxes whose secret
// entries were removed.
export interface DriverAdoption {
  readonly adopted: { sandboxName: string; containerId: string }[];
  readonly removed: { containerId: string; cause: AdoptionCause }[];
  readonly secretsRemoved: string[];
  // The realm volumes removed because no adopted sandbox references them, each with its cause, once a listing proved them gone.
  readonly volumesRemoved: { name: string; cause: string }[];
}

// A property a container is refused for: the verifier's properties (D-51), the workspace mount's options and the terminal check
// made after start (C1, C6), and the channel options checked before start (phase 9.5, F).
// "mounts-options" is the workspace mount's options (C1). "tty" is a container that has a terminal (C6).
const LIFECYCLE_OWN_PROPERTIES = Object.freeze(["mounts-options", "tty"] as const);
export type LifecycleProperty = HardeningProperty | LiveProperty | (typeof LIFECYCLE_OWN_PROPERTIES)[number] | ChannelProperty;

// The closed set of causes an adoption removal names. refusal.ts writes only these names on a removal line, so no other value reaches
// the log. It is the lifecycle properties, the two rebuild causes, and the catalogue codes a verifier can raise.
export const ADOPTION_CAUSES = Object.freeze([
  "no-record",
  "no-artifacts",
  ...HARDENING_PROPERTIES,
  ...LIVE_PROPERTIES,
  ...LIFECYCLE_OWN_PROPERTIES,
  ...CHANNEL_PROPERTIES,
  ...ERROR_CODES,
] as const);
export type AdoptionCause = (typeof ADOPTION_CAUSES)[number];

// The refusal of a container that fails a create check. Its property is the first failed property, and its message
// lists every failed property in report order, with that first name first. The refusal is a RealmError with the
// OPENSHELL_START_FAILED code, and causeCode is the libpod code the refusal rests on, when there is one.
export class HardeningRefusal extends RealmError {
  readonly property: LifecycleProperty;
  readonly failed: readonly [LifecycleProperty, ...LifecycleProperty[]];

  constructor(failed: readonly [LifecycleProperty, ...LifecycleProperty[]], causeCode?: ErrorCode) {
    super("OPENSHELL_START_FAILED", causeCode);
    this.property = failed[0];
    this.failed = failed;
    this.message = `${this.reason} Failed hardening properties, in report order: ${failed.join(", ")}.`;
  }
}

// Why a survivor is removed without a failed property. no-record: nothing is retained for its sandbox, or the container is not
// named as its sandbox. no-artifacts: something is retained, but the binding cannot be rebuilt from it.
type RemovalCause = "no-record" | "no-artifacts";

export interface Adoption {
  readonly kind: "adopt";
  readonly sandboxName: string;
  readonly containerId: string;
}

export interface Removal {
  readonly kind: "remove";
  readonly containerId: string;
  readonly cause: AdoptionCause;
  readonly sandboxName: string;
}

// A realm volume to remove, with the cause it is removed for.
export interface VolumePlan {
  readonly name: string;
  readonly cause: string;
}

type Verdict = Adoption | Removal;

// A sandbox directory under the secret root. Its entries are read before any container is removed.
interface SecretDir {
  readonly name: string;
  readonly path: string;
}

export interface SecretPlan extends SecretDir {
  readonly entries: readonly string[];
}

export class DriverLifecycle {
  private readonly libpod: LifecycleLibpod;
  private readonly sandboxStateRoot: string;
  private readonly secretRoot: string;
  private readonly readProcStatus: (pid: number) => string;
  private readonly readOciConfig: (path: string) => string;
  private readonly allowRootfulPodman: boolean;
  private readonly env: EnvironmentLike | undefined;
  private readonly lstat: (path: string) => Pick<Stats, "dev">;
  private readonly removeDirectory: (dir: string) => void;
  private swept = false;
  // The sandbox names this start adopted. A create of such a name is refused until delete removes the sandbox.
  private readonly adopted = new Set<string>();
  // F-8: adopted stopped containers whose live failures were waived on
  // unevidenced live proof; cleared only by restartAdopted's full
  // startAndVerify, so a waived adoption is never silently served as proven.
  private readonly unprovenAdopted = new Set<string>();

  constructor(options: DriverLifecycleOptions) {
    if (!isAbsolute(options.sandboxStateRoot)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    assertSecretRoot(options.secretRoot, options.sandboxStateRoot);
    this.libpod = options.libpod;
    this.sandboxStateRoot = options.sandboxStateRoot;
    this.secretRoot = options.secretRoot;
    this.readProcStatus = options.readProcStatus ?? readHostProcStatus;
    this.readOciConfig = options.readOciConfig ?? readHostOciConfig;
    this.allowRootfulPodman = options.allowRootfulPodman ?? false;
    this.env = options.env;
    this.lstat = options.lstat ?? lstatSync;
    this.removeDirectory = options.removeDirectory ?? removeTree;
  }

  // Adopts the realm containers that still conform and removes every other one. It replaces the destroy-all sweep of earlier drivers at a start that
  // keeps live sandboxes. Every listing, inspect and retained artifact is read before the first removal, so a failure there rejects the
  // adoption with nothing removed, and the next start retries. A container is adopted only when its binding rebuilds from its retained
  // artifacts and it passes the checks create runs after start. A removal counts only when a listing taken after all of them no longer
  // holds the container; an unproven removal rejects the adoption with REALM_STOPPING. The secret entries of a sandbox
  // with no adopted container are removed after the removals are proven, and each removal is confirmed by a presence check. The method
  // sets swept only when it resolves, so create, delete and stop refuse with REALM_NOT_ACTIVE until then.
  async adoptSurvivors(roots: AdoptionRoots): Promise<DriverAdoption> {
    this.swept = false;
    const listed = await bounded(listRealmContainers(this.libpod));
    const secretDirs = secretDirsUnder(this.secretRoot);
    const info = await bounded(this.libpod.info());
    const inspected = await this.inspectAll(listed);
    // F-10: clear prior adoption verdicts only after every await above, so
    // an in-flight create interleaving during listing/inspection still
    // sees the prior waived gate; F-3: a fresh adoption re-judges every
    // survivor and must not block a now-proven one, so clear before
    // verdictOf re-adds this round's waived names.
    this.adopted.clear();
    this.unprovenAdopted.clear();
    const verdicts = inspected.map(({ container, inspect }) => this.verdictOf(container, inspect, roots, info.rootless || this.allowRootfulPodman));
    const adoptions = verdicts.filter((verdict): verdict is Adoption => verdict.kind === "adopt");
    const removals = verdicts.filter((verdict): verdict is Removal => verdict.kind === "remove");
    const keptSandboxes = new Set(adoptions.map((adoption) => adoption.sandboxName));
    const secretPlan: SecretPlan[] = secretDirs
      .filter((dir) => !keptSandboxes.has(dir.name))
      .map((dir) => ({ ...dir, entries: presentSecretEntries(dir.path) }));
    // The realm volumes are listed before the first removal, as the containers are, so a failed listing rejects the adoption with nothing removed.
    const volumes = await listRealmVolumes(this.libpod);
    const removalFailure = await this.removeContainers(removals);
    const survivors = new Set((await bounded(listRealmContainers(this.libpod))).map((container) => container.id));
    if (removals.some((removal) => survivors.has(removal.containerId))) {
      throw makeRealmError("REALM_STOPPING", removalFailure);
    }
    // A realm volume that no adopted sandbox references goes after the containers, since a volume in use is not removed. Its removal is
    // proven by a listing, as the containers' is. An unproven removal rejects the adoption with REALM_STOPPING. A volume a kept sandbox uses
    // is never in the plan.
    const volumePlan = orphanVolumesOf(volumes, adoptions, removals);
    const volumeFailure = await this.removeVolumes(volumePlan);
    const stillListed = new Set(await listRealmVolumes(this.libpod));
    if (volumePlan.some((volume) => stillListed.has(volume.name))) {
      throw makeRealmError("REALM_STOPPING", volumeFailure);
    }
    const secretsRemoved = removeSecretPlan(secretPlan);
    for (const adoption of adoptions) {
      this.adopted.add(adoption.sandboxName);
    }
    this.swept = true;
    return {
      adopted: adoptions.map(({ sandboxName, containerId }) => ({ sandboxName, containerId })),
      removed: removals.map(({ containerId, cause }) => ({ containerId, cause })),
      volumesRemoved: volumePlan.map(({ name, cause }) => ({ name, cause })),
      secretsRemoved,
    };
  }

  // Creates, starts, and verifies one sandbox container, and returns its id. A conforming container is kept. Any
  // other outcome removes it before the error is thrown. Every refusal that the spec and the host can decide comes
  // before the first libpod request: the spec, the state directory, the workspace, the channel, and the name being free.
  // beforeStart runs once the container exists and before it starts; if it fails, the container is removed.
  async create(spec: ContainerSpec, beforeStart?: BeforeStart): Promise<string> {
    this.requireSwept();
    validateContainerSpec(spec);
    // The sweep removes only realm-prefixed names, so a container with any other name would escape it.
    if (!isRealmSandboxName(spec.sandboxName)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    // The session the sandbox belongs to names its scratch volume and is part of its binding (R2). A name without one is refused.
    const sessionId = sessionOfRealmSandbox(spec.sandboxName);
    if (sessionId === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const sandboxBinding = sandboxBindingOf(
      { workspaceRoot: spec.workspaceDir, stateRoot: this.sandboxStateRoot, secretRoot: this.secretRoot },
      spec.sandboxName,
      (spec.grantMounts ?? []).map((mount) => ({ id: mount.grantId, path: mount.source, scope: mount.scope })),
    );
    assertSpecBinding(spec, sandboxBinding);
    assertSandboxStateDir(this.sandboxStateRoot, spec);
    assertNoOverlap(spec.workspaceDir, this.sandboxStateRoot, spec.stateDir);
    assertNoOverlapPair(spec.workspaceDir, spec.channelDir);
    assertGrantSourcesClear(spec, this.sandboxStateRoot, sandboxBinding);
    assertStateDirClear(spec.stateDir);
    assertWorkspaceHasNoSocket(spec.workspaceDir, this.lstat);
    const info = await this.libpod.info();
    // A container of this name is a live sandbox this create did not make, so it is refused and never removed. The
    // check is by name, so a container without the sandbox label is refused too. A sandbox this start adopted is refused
    // by name as well, even when its container is gone, until delete removes it.
    // F-8 enforcement: an adopted stopped sandbox whose waived live
    // failures have not been re-proven by restartAdopted (which clears
    // unprovenAdopted) is not served: no create takes its name over and
    // stop refuses until the restart re-verifies it.
    this.requireProvenAdopted(spec.sandboxName);
    const existing = await this.libpod.inspectContainer(spec.sandboxName);
    if (existing !== null || this.adopted.has(spec.sandboxName)) {
      throw makeRealmError("SANDBOX_NAME_IN_USE");
    }
    // The session's scratch volume is created before the container, which mounts it. A volume of the same name that is already there
    // belongs to a session that still holds it, so this create refuses it and does not take it over.
    const volume = scratchVolumeNameOf(sessionId);
    if ((await bounded(this.libpod.inspectVolume(volume))) !== null) {
      throw makeRealmError("SANDBOX_NAME_IN_USE");
    }
    try {
      await bounded(this.libpod.createVolume(volume, scratchVolumeLabelsOf(sessionId)));
    } catch (error) {
      // A 409 is a volume of the name that this create did not make, so it is rethrown and nothing is removed. Any other failure
      // may have left this create's volume, so it is removed by name and the removal is proven by a listing.
      if (codeOf(error) === "SANDBOX_NAME_IN_USE") {
        throw error;
      }
      const removeCause = await this.discardVolume(volume);
      if (error instanceof RealmError && removeCause !== undefined) {
        reportSurvivor(error, volume, removeCause, "volume");
      }
      throw error;
    }
    const binding: HardeningBinding = { image: spec.image, rootless: info.rootless || this.allowRootfulPodman, sessionId, ...sandboxBinding };
    try {
      return await this.createSandboxContainer(spec, binding, beforeStart);
    } catch (error) {
      // The container's own failure has already removed the container, so this create's volume is removed after it, with proof.
      const removeCause = await this.discardVolume(volume);
      if (error instanceof RealmError && removeCause !== undefined) {
        reportSurvivor(error, volume, removeCause, "volume");
      }
      throw error;
    }
  }

  // Creates the sandbox container on the session's scratch volume, runs the before-start step, starts the container and verifies it.
  // Each failure removes the container before it is thrown, and the error is rethrown unchanged: an engine refusal of the create is
  // already OPENSHELL_START_FAILED, as the libpod client makes it. No fallback mount, container or volume is made.
  private async createSandboxContainer(spec: ContainerSpec, binding: HardeningBinding, beforeStart?: BeforeStart): Promise<string> {
    let id: string;
    try {
      id = await this.libpod.createContainer(spec);
    } catch (error) {
      // A 409 means another container already owns the name. This create did not make it, so the error is rethrown
      // and nothing is removed.
      if (codeOf(error) === "SANDBOX_NAME_IN_USE") {
        throw error;
      }
      // Any other failure may have left this create's own container. It is removed by name only when its labels show
      // it is this spec's sandbox, so a foreign container of the name is left alone.
      const removeCause = await this.discardOwnedByName(spec);
      if (error instanceof RealmError && removeCause !== undefined) {
        reportSurvivor(error, spec.sandboxName, removeCause);
      }
      throw error;
    }
    await this.checkBeforeStart(id);
    if (beforeStart !== undefined) {
      try {
        await beforeStart(id);
      } catch (error) {
        const removeCause = await this.discard(id);
        if (error instanceof RealmError && removeCause !== undefined) {
          reportSurvivor(error, id, removeCause);
        }
        throw error;
      }
    }
    await this.startAndVerify(id, binding);
    return id;
  }

  // Force-removes the containers that are this sandbox's own, then removes the sandbox's state directory. The removal kills a
  // running container itself, so no separate stop runs first and a failing stop cannot hold the removal back.
  // A container is this sandbox's own only when it carries the managed and sandbox-name labels, and its name is the
  // sandbox name. Every role of the sandbox counts. The name must be a realm sandbox name and one container-name-safe
  // segment. The directory is checked before any container is touched, and a symlink or other non-directory is refused,
  // never followed. Then the sandbox's secret entries (launch material, descriptor, auth bundle, channel) are removed from
  // its secret directory, and that directory when empty.
  async delete(sandboxName: string): Promise<void> {
    this.requireSwept();
    // F-2: delete is the destructive cleanup path, so it is NOT gated on
    // proven adoption: a waived stopped adoption whose container is gone
    // must still be removable, or it wedges permanently when
    // restartAdopted cannot succeed. Create and stop stay gated.
    const dir = sandboxDirOf(this.sandboxStateRoot, sandboxName);
    const dirExists = sandboxDirExists(dir);
    // The secret directory follows the same name rule. Its entries are checked here, before any container is touched, so a
    // symbolic link or other wrong-kind entry there refuses the delete with nothing removed.
    const secretDir = secretDirOf(this.secretRoot, sandboxName);
    // Data-loss guard: a delete removes only this sandbox's state directory and its secret entries, and each must lie strictly inside
    // its root. The pinned workspace root lies outside both roots (the driver checks this at construction), so it is never removed.
    assertStrictlyInside(dir, this.sandboxStateRoot);
    assertStrictlyInside(secretDir, this.secretRoot);
    const secretEntries = presentTeardownEntries(secretDir);
    const listed = await this.libpod.listContainersByLabel(OPENSHELL_SANDBOX_NAME_LABEL_KEY, sandboxName);
    for (const container of listed) {
      if (await isSandboxOwned(this.libpod, container, sandboxName)) {
        await this.libpod.removeContainer(container.id, { force: true });
      }
    }
    // The sandbox's containers are gone, so an adopted record of the name no longer refuses a create of it.
    this.adopted.delete(sandboxName);
    this.unprovenAdopted.delete(sandboxName);
    // The sandbox's scratch volume goes after its container, since a container holds its volume while it exists. The removal is
    // proven by a listing. An unproven removal keeps the sandbox's state directory and secret entries, so a retry of delete can finish.
    const volume = scratchVolumeOfSandbox(sandboxName);
    if (volume !== undefined) {
      const removeCause = await this.discardVolume(volume);
      if (removeCause !== undefined) {
        throw makeRealmError("CLEANUP_FAILED", removeCause);
      }
    }
    if (dirExists) {
      try {
        this.removeDirectory(dir);
      } catch {
        // The removal's own error can carry the path, so it is not passed on. Only the catalogue code is reported.
        throw makeRealmError("CLEANUP_FAILED");
      }
    }
    removeSecretEntries(secretDir, secretEntries);
    removeSecretDirIfEmpty(secretDir);
  }

  // Stops a sandbox's container by its name, for a sandbox whose host supervisor exited. The container is kept, so a later
  // delete removes it. A stop that fails is thrown to the caller.
  async stop(sandboxName: string): Promise<void> {
    this.requireSwept();
    this.requireProvenAdopted(sandboxName);
    await this.libpod.stopContainer(sandboxName, CONTAINER_STOP_GRACE_MS);
  }

  // F-3: refuses to serve a sandbox adopted on waived live proof until
  // restartAdopted's startAndVerify has re-proven it. The serving paths
  // (create, stop) check here, so serving never depends on a caller
  // happening to go through restartAdopted first. Delete is the cleanup
  // path and is not gated (see delete).
  private requireProvenAdopted(sandboxName: string): void {
    if (this.unprovenAdopted.has(sandboxName)) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  }

  // Restarts an adopted sandbox's container and proves it conforms again. The runtime in a container stays bound to the host supervisor that
  // first attached to it, that supervisor exited with the previous driver, and the runtime consumed its bootstrap, so a new supervisor is
  // refused ("already bound to another supervisor") and a plain restart exits ("read boundary config ... No such file"). The container is
  // stopped, prepare rebuilds the runtime's channel while nothing runs, and the start then gives the runtime a fresh process that reads it.
  // The workspace and scratch volume are host-backed and survive; the processes inside the container do not. A container that does not
  // conform after the restart is removed, as create removes one.
  async restartAdopted(sandboxName: string, roots: AdoptionRoots, prepare: () => Promise<void>): Promise<void> {
    this.requireSwept();
    if (!this.adopted.has(sandboxName) && !this.unprovenAdopted.has(sandboxName)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const info = await bounded(this.libpod.info());
    const binding = this.rebuildBinding(sandboxName, roots, info.rootless || this.allowRootfulPodman);
    if (typeof binding === "string") {
      throw makeRealmError("OPENSHELL_START_FAILED");
    }
    // F-4: only a failure in startAndVerify (whose refuse() discarded the
    // container) clears unprovenAdopted. A stop/prepare failure leaves the
    // container undiscarded, so the waived adoption stays gated: create/stop
    // still refuse until a restart actually re-verifies (or discards) it.
    try {
      await bounded(this.libpod.stopContainer(sandboxName, ADOPTION_RESTART_GRACE_MS));
      await prepare();
    } catch (error: unknown) {
      // F-2: a stop/prepare failure never established live proof: drop the
      // adopted standing (hydration/registry seeding must not treat the
      // survivor as adopted) while keeping it unproven-gated and retryable
      // through restartAdopted above.
      this.adopted.delete(sandboxName);
      throw error;
    }
    try {
      await this.startAndVerify(sandboxName, binding);
    } catch (error: unknown) {
      this.unprovenAdopted.delete(sandboxName);
      throw error;
    }
    this.unprovenAdopted.delete(sandboxName);
  }

  // Starts the created container and proves it conforms. The verifier runs first, then the live capability proof and the two
  // checks it does not make. Any failure removes the container by id before the error is thrown. A State.Pid of 0, or one the
  // host cannot read, leaves the kernel capability sets unattached, so the live proof fails. The refusal keeps the original
  // hardening or start cause. A failed removal is named in its message, with the survivor's id and the cleanup code, and does
  // not replace that cause.
  private async startAndVerify(id: string, binding: HardeningBinding): Promise<void> {
    let failed: readonly LifecycleProperty[] | null = null;
    let causeCode: ErrorCode | undefined;
    try {
      await this.libpod.startContainer(id);
      const inspect = await this.libpod.inspectContainer(id);
      if (inspect !== null) {
        const attached = attachRuntimeEvidence(inspect, this.readOciConfig, this.readProcStatus);
        failed = [
          ...verifyInspect(binding, attached),
          ...liveCapabilityFailures(attached),
          ...postCreateFailures(inspect),
        ];
      }
    } catch (error) {
      causeCode = codeOf(error);
    }
    if (failed?.length === 0) {
      return;
    }
    await this.refuse(id, failed ?? [], causeCode);
  }

  // Removes the container by id, then throws the refusal for the failed properties. A failed removal is named in the refusal's
  // message, with the survivor's id and the cleanup code, and does not replace the refusal.
  private async refuse(id: string, failed: readonly LifecycleProperty[], causeCode: ErrorCode | undefined): Promise<never> {
    const removeCause = await this.discard(id);
    const [first, ...rest] = failed;
    const refusal =
      first !== undefined
        ? new HardeningRefusal([first, ...rest], causeCode)
        : makeRealmError("OPENSHELL_START_FAILED", causeCode);
    if (removeCause !== undefined) {
      reportSurvivor(refusal, id, removeCause);
    }
    throw refusal;
  }

  // The channel options of a container as created, checked before the runtime's files are written and before it starts (phase
  // 9.5, F). A container that cannot be inspected, or whose options do not match, is removed and refused, so it never runs.
  private async checkBeforeStart(id: string): Promise<void> {
    let failed: readonly LifecycleProperty[] | null = null;
    let causeCode: ErrorCode | undefined;
    try {
      const inspect = await this.libpod.inspectContainer(id);
      if (inspect !== null) {
        failed = channelOptionFailures(inspect);
      }
    } catch (error) {
      causeCode = codeOf(error);
    }
    if (failed?.length === 0) {
      return;
    }
    await this.refuse(id, failed ?? [], causeCode);
  }

  // Removes the container of the spec's name when it carries this spec's managed label and sandbox-name label. A
  // container that cannot be inspected, or that carries other labels, is not proven to be this create's, so it stays.
  private async discardOwnedByName(spec: ContainerSpec): Promise<ErrorCode | undefined> {
    let inspect: LibpodInspect | null;
    try {
      inspect = await this.libpod.inspectContainer(spec.sandboxName);
    } catch (error) {
      // Not inspected, so the container is not proven to be this create's, and it stays. The failure is reported beside the
      // original one, as a failed removal is.
      return asRealmError(error).code;
    }
    if (inspect === null || !carriesSandboxLabels(inspect, spec.sandboxName)) {
      return undefined;
    }
    return this.discard(spec.sandboxName);
  }

  // Force-removes a container by id or name. A container already gone counts as removed. Returns the code of a
  // failed removal, so a survivor can be reported beside the original failure.
  private async discard(target: string): Promise<ErrorCode | undefined> {
    try {
      await this.libpod.removeContainer(target, { force: true });
      return undefined;
    } catch (error) {
      return asRealmError(error).code;
    }
  }

  // Removes a scratch volume by name, then proves it gone with a listing of the realm's volumes. Returns undefined when the listing no
  // longer holds it. Otherwise returns the code that keeps it: the removal's own code when it failed, CLEANUP_FAILED when the removal
  // returned and the volume is still listed, or the listing's code when the listing itself failed.
  private async discardVolume(volume: string): Promise<ErrorCode | undefined> {
    let removeCause: ErrorCode | undefined;
    try {
      await bounded(this.libpod.removeVolume(volume));
    } catch (error: unknown) {
      removeCause = asRealmError(error).code;
    }
    let listed: readonly string[];
    try {
      listed = await listRealmVolumes(this.libpod);
    } catch (error: unknown) {
      return asRealmError(error).code;
    }
    return listed.includes(volume) ? (removeCause ?? "CLEANUP_FAILED") : undefined;
  }

  // Removes each planned volume and returns the code of the first failed removal. A failed removal does not stop the others; the
  // listing that follows decides which volume is gone.
  private async removeVolumes(plan: readonly VolumePlan[]): Promise<ErrorCode | undefined> {
    let failure: ErrorCode | undefined;
    for (const volume of plan) {
      try {
        await bounded(this.libpod.removeVolume(volume.name));
      } catch (error: unknown) {
        failure ??= asRealmError(error).code;
      }
    }
    return failure;
  }

  // Inspects every listed container. A container the engine reports absent is not a survivor. A failed inspect rejects the adoption,
  // with the code it carries, before any removal.
  private async inspectAll(
    listed: readonly LibpodContainerSummary[],
  ): Promise<{ container: LibpodContainerSummary; inspect: LibpodInspect }[]> {
    const inspected: { container: LibpodContainerSummary; inspect: LibpodInspect }[] = [];
    for (const container of listed) {
      let inspect: LibpodInspect | null;
      try {
        inspect = await bounded(this.libpod.inspectContainer(container.id));
      } catch (error: unknown) {
        throw asRealmError(error);
      }
      if (inspect !== null) {
        inspected.push({ container, inspect });
      }
    }
    return inspected;
  }

  // The verdict on one survivor. It is adopted when its name matches its sandbox, its binding rebuilds from its retained artifacts, and it
  // passes the checks create runs after start. Otherwise it is removed, with the cause.
  private verdictOf(container: LibpodContainerSummary, inspect: LibpodInspect, roots: AdoptionRoots, rootless: boolean): Verdict {
    const sandboxName = container.labels?.[OPENSHELL_SANDBOX_NAME_LABEL_KEY] ?? "";
    if (!namedAs(inspect, sandboxName)) {
      return { kind: "remove", containerId: container.id, cause: "no-record", sandboxName };
    }
    const binding = this.rebuildBinding(sandboxName, roots, rootless);
    if (typeof binding === "string") {
      return { kind: "remove", containerId: container.id, cause: binding, sandboxName };
    }
    const { cause: failure, waivedLive } = this.verificationFailure(inspect, binding, container.id, sandboxName);
    if (failure !== undefined) {
      return { kind: "remove", containerId: container.id, cause: failure, sandboxName };
    }
    // F-7: only a stopped adoption that actually waived a live failure is
    // unproven; a stopped container that passed every evidenced check (no
    // failure waived) keeps the ordinary adopted error contract.
    if (waivedLive) this.unprovenAdopted.add(sandboxName);
    return { kind: "adopt", sandboxName, containerId: container.id };
  }

  // The binding a sandbox's container must carry, rebuilt from the artifacts the driver retains for the sandbox: its workspace registry
  // entry, which names the workspace root, and its launch material. The state and channel directories are derived from the name, as create
  // derives them. The image comes from the driver's configuration and rootless from the engine. Returns the cause when the binding cannot be
  // rebuilt: no-record when nothing is retained for the sandbox, otherwise no-artifacts.
  private rebuildBinding(sandboxName: string, roots: AdoptionRoots, rootless: boolean): HardeningBinding | RemovalCause {
    try {
      const sessionId = sessionOfRealmSandbox(sandboxName);
      const entry = sessionId === undefined ? null : readWorkspaceEntry(roots.workspaceStateDir, sessionId);
      if (entry === null && !secretDirExists(this.secretRoot, sandboxName)) {
        return "no-record";
      }
      if (sessionId === undefined || entry === null || !isInsideRoot(bindRoot(roots.workspaceCeiling), entry.workspaceRoot)) {
        return "no-artifacts";
      }
      const workspaceRoot = verifyWorkspaceEntry(entry).realPath;
      const secretDir = secretDirOf(this.secretRoot, sandboxName);
      if (!presentSecretEntries(secretDir).includes(join(secretDir, LAUNCH_FILE_NAME))) {
        return "no-artifacts";
      }
      // A still-active grant's mount is expected, and a revoked grant's mount is no longer in the binding, so it reads as
      // drift and the sandbox is removed: revocation takes full effect at this verify.
      const binding = grantedSandboxBindingOf({
        stateDir: roots.workspaceStateDir,
        sessionId,
        roots: { workspaceRoot, stateRoot: this.sandboxStateRoot, secretRoot: this.secretRoot },
        sandboxName,
        env: this.env,
      });
      return {
        image: roots.image,
        rootless,
        sessionId,
        workspaceRoot: binding.workspaceRoot,
        stateDir: binding.stateDir,
        channelDir: binding.channelDir,
        grants: binding.grants,
      };
    } catch {
      // An artifact that cannot be read or verified leaves the binding unbuilt, so the container is not verified.
      return "no-artifacts";
    }
  }

  // The first failed property of a survivor against its rebuilt binding, with the checks create runs after start: the verifier, the live
  // capability proof, and the workspace and terminal checks. Undefined when it conforms. A check that throws fails the survivor with the
  // code its error carries.
  private verificationFailure(inspect: LibpodInspect, binding: HardeningBinding, containerId?: string, sandboxName?: string): { readonly cause: AdoptionCause | undefined; readonly waivedLive: boolean } {
    try {
      const attached = attachRuntimeEvidence(inspect, this.readOciConfig, this.readProcStatus);
      // The live-process properties read the init process's /proc status. Only an explicitly
      // present State with Running===false defers the live failures that rest on missing
      // evidence (no process to read after a host reboot stops every container); an unknown
      // run state (missing/malformed State, Running not exactly true/false) fails closed, and
      // a live failure proved by attached evidence (a read status with a bad Seccomp/
      // NoNewPrivs field, or attached capability sets with a bit set) is never waived. The
      // deferral is not a waiver: an adopted stopped container is restarted through
      // restartAdopted, whose startAndVerify runs the full check set on the running container.
      // F-2: the waiver binds to the container identity, not the boolean
      // alone: both the raw and attached inspect must name this container
      // (Id + Name) and still read explicitly stopped. A container
      // restarted/recreated or swapped for a differently-configured one
      // with the same id between listing and inspect fails closed here
      // instead of waiving on the new container's unevidenced live proof.
      const identityMatches = (candidate: LibpodInspect): boolean => {
        if (containerId === undefined || sandboxName === undefined) return false;
        const id: unknown = candidate["Id"];
        if (typeof id === "string" && id !== "" && id !== containerId) return false;
        if (typeof id !== "string" || id === "") return false;
        return namedAs(candidate, sandboxName);
      };
      const explicitlyStopped = isExplicitlyStoppedInspect(inspect) && isExplicitlyStoppedInspect(attached) && identityMatches(inspect) && identityMatches(attached);
      const rawKernelStatus: unknown = inspect[KERNEL_STATUS_FIELD];
      const capProofEvidenced = (value: unknown, present: boolean): boolean => {
        if (!present) return false;
        // F-4: null/undefined is absence on either source (libpod spells a
        // stopped container's missing caps null), never corrupt evidence.
        if (value === undefined || value === null) return false;
        // F-5: an array is never a capability record (isRecord excludes
        // arrays); a present array is malformed proof, evidenced fail-closed
        // like any other non-record value below, never unevidenced.
        if (Array.isArray(value)) return true;
        if (isRecord(value)) {
          const hasCapField = Object.entries(value).some(
            ([name, entry]) =>
              /^cap(?:inh|prm|eff|bnd|amb)$/i.test(name) &&
              entry !== undefined &&
              entry !== null &&
              !(typeof entry === "string" && entry.trim() === ""),
          );
          if (!hasCapField) return false;
          // A complete all-zero record is good proof, not evidence of failure: it must
          // not block the waiver when the failure came only from the synthesized empty
          // attached placeholder. A partial/malformed/bad record is evidenced. Every
          // cap-named entry counts, not only the exact-case five: a non-zero entry under
          // another spelling (e.g. capbnd) beside exact-case all-zero fields is evidenced
          // bad caps, never good proof, so a stopped survivor carrying it is not waived.
          const isZeroMask = (entry: unknown): boolean => typeof entry === "string" && /^0+$/.test(entry.trim());
          const completeGood =
            ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every((fieldName) => isZeroMask(value[fieldName])) &&
            Object.entries(value).every(([name, entry]) => !/^cap(?:inh|prm|eff|bnd|amb)$/i.test(name) || isZeroMask(entry));
          return !completeGood;
        }
        // F-6/F-2: a malformed non-record KernelCaps is corrupt evidence, not
        // an absent proof: liveCapabilityFailures counts it as a failure, so
        // waiving it for a stopped container would adopt on corrupt inspect
        // evidence. Fail closed (evidenced) for any non-empty/non-null value;
        // only an absent, null or empty-string placeholder is unevidenced.
        return typeof value === "string" ? value.trim() !== "" : true;
      };
      const evidenced = (property: LifecycleProperty): boolean => {
        if (property === "cap-drop") {
          // F-53/F-65: the waiver rests on Running===false alone, so an empty
          // KernelCaps placeholder synthesized by the host attach when no Cap
          // lines were read (a stopped container has no init process, and a
          // stale Pid may still be readable) is unevidenced, exactly like a
          // wholly absent record, and waivable pending restartAdopted's
          // re-verification -- adoption must not turn on whether a pid
          // happened to be readable. Only a real proof (any non-empty Cap
          // value, attached or raw) or a malformed non-record raw proof is
          // evidence and fails closed.
          // F-5 supersedes the earlier F-6 reading: an empty raw record is
          // indistinguishable from the synthesized placeholder.
          // F-5: an empty raw KernelCaps record is the same unevidenced
          // placeholder as an absent one (libpod may report {} for a stopped
          // container with no caps to report); do not fail closed on its
          // mere presence.
          // Both sources count under the one reading in capProofEvidenced:
          // the attached KernelCaps (derived from the init pid's /proc
          // status) and the raw inspect record. A stopped container's stale
          // pid can only produce the empty placeholder (no Cap lines read),
          // never a real Cap value, so a real value on either source is
          // evidence and fails closed, while a placeholder or a complete
          // all-zero record is not evidence.
          // F-2: a live cap-drop failure proved by attached host evidence is
          // evidenced even when a complete all-zero (raw or attached) record
          // reads as good proof under capProofEvidenced's trimmed/masked
          // comparison: liveCapabilityFailures is the ground truth for the
          // attached proof, so any cap field present there with a live
          // failure fails closed instead of being waived.
          const attachedCaps: unknown = attached["KernelCaps"];
          const attachedHasCapField =
            isRecord(attachedCaps) &&
            Object.entries(attachedCaps).some(
              ([name, entry]) =>
                /^cap(?:inh|prm|eff|bnd|amb)$/i.test(name) &&
                entry !== undefined &&
                entry !== null &&
                !(typeof entry === "string" && entry.trim() === ""),
            );
          // Bad cap evidence under any KernelCaps spelling in either source counts: a live failure plus a non-complete-good record (or non-record) under any spelling is fail-closed even when both exact-spelling records read as complete-good. A complete all-zero record is good proof, never evidence.
          const anyBadCapEvidence = (source: Readonly<Record<string, unknown>>): boolean =>
            Object.entries(source).some(([name, value]) => {
              if (!/^kernelcaps$/i.test(name)) return false;
              if (Array.isArray(value)) return true;
              if (!isRecord(value)) return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
              const hasCapField = Object.entries(value).some(
                ([fieldName, entry]) =>
                  /^cap(?:inh|prm|eff|bnd|amb)$/i.test(fieldName) &&
                  entry !== undefined &&
                  entry !== null &&
                  !(typeof entry === "string" && entry.trim() === ""),
              );
              if (!hasCapField) return false;
              const isZeroMask = (entry: unknown): boolean => typeof entry === "string" && /^0+$/.test(entry.trim());
              const completeGood =
                ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every((fieldName) => isZeroMask(value[fieldName])) &&
                Object.entries(value).every(([fieldName, entry]) => !/^cap(?:inh|prm|eff|bnd|amb)$/i.test(fieldName) || isZeroMask(entry));
              return !completeGood;
            });
          const liveCapDrop = liveCapabilityFailures(attached).includes("cap-drop");
          return (
            capProofEvidenced(attached["KernelCaps"], "KernelCaps" in attached) ||
            capProofEvidenced(inspect["KernelCaps"], "KernelCaps" in inspect) ||
            (attachedHasCapField && liveCapDrop) ||
            (liveCapDrop && (anyBadCapEvidence(attached) || anyBadCapEvidence(inspect)))
          );
        }
        const field = property === "live-seccomp" ? "Seccomp" : property === "live-no-new-privs" ? "NoNewPrivs" : undefined;
        if (field === undefined) {
          return true;
        }
        // A field present in any KernelStatus record with a non-empty value --
        // string (bad value) or non-string (malformed/corrupt) -- is evidence and
        // fails closed. An empty/whitespace string is a synthesized placeholder
        // (F-13), and a field absent from every record is unevidenced.
        const fieldEvidenced = (record: unknown): boolean => {
          if (!isRecord(record) || !(field in record)) return false;
          const entry: unknown = record[field];
          const good = field === "Seccomp" ? "2" : "1";
          // F-3: null/undefined is absence on either source, never evidence.
          return typeof entry === "string"
            ? entry.trim() !== "" && entry.trim() !== good
            : entry !== undefined && entry !== null;
        };
        if (fieldEvidenced(rawKernelStatus)) {
          return true;
        }
        if (fieldEvidenced(attached[KERNEL_STATUS_FIELD])) {
          return true;
        }
        // A malformed non-record KernelStatus in either source is evidence too, even
        // when the other source is a record without the field (e.g. a synthesized
        // empty record): check the non-record values before the record check can
        // waive them. A record entry itself is not counted here; fieldEvidenced
        // already judged its fields above.
        const presentValue = (source: Readonly<Record<string, unknown>>): boolean => {
          if (!(KERNEL_STATUS_FIELD in source)) return false;
          const entry: unknown = source[KERNEL_STATUS_FIELD];
          if (isRecord(entry)) return false;
          // F-3: null/undefined KernelStatus is absence (common libpod
          // spelling for stopped containers), not corrupt evidence.
          return typeof entry === "string" ? entry.trim() !== "" : entry !== undefined && entry !== null;
        };
        if (presentValue(inspect)) {
          return true;
        }
        if (presentValue(attached)) {
          return true;
        }
        return false;
      };
      // F-9/F-5: dedupe by property, preferring live:true, so a cap-drop reported by both
      // verifyInspect and liveCapabilityFailures is waived (or not) exactly once -- except a
      // cap-drop already reported by verifyInspect (a static inspect failure) is never
      // upgraded to live by the live proof, else it would be waived for a stopped container
      // on missing live evidence alone though the static failure is evidenced in inspect.
      const byProperty = new Map<LifecycleProperty, { property: LifecycleProperty; live: boolean; fromVerify: boolean }>();
      const addEntry = (property: LifecycleProperty, live: boolean, fromVerify = false): void => {
        const prev = byProperty.get(property);
        // A cap-drop reported by verifyInspect is static by source, never by
        // evidence: a later live entry must not upgrade it (and thereby make
        // it waivable for a stopped container), whatever the proof shows.
        const keepStatic = property === "cap-drop" && (fromVerify || prev?.fromVerify === true);
        byProperty.set(property, {
          property,
          live: keepStatic ? false : live || prev?.live === true,
          fromVerify: fromVerify || prev?.fromVerify === true,
        });
      };
      for (const property of verifyInspect(binding, attached)) addEntry(property, LIVE_VERIFY_PROPERTIES.has(property), true);
      for (const property of liveCapabilityFailures(attached)) addEntry(property, true);
      for (const property of postCreateFailures(inspect)) addEntry(property, false);
      const entries: readonly { readonly property: LifecycleProperty; readonly live: boolean }[] = [...byProperty.values()];
      const waivedLive = explicitlyStopped && entries.some((entry) => entry.live && !evidenced(entry.property));
      const failed = entries
        .filter((entry) => !(explicitlyStopped && entry.live && !evidenced(entry.property)))
        .map((entry) => entry.property);
      return { cause: failed[0], waivedLive };
    } catch (error: unknown) {
      return { cause: asRealmError(error).code, waivedLive: false };
    }
  }

  // Force-removes each container. A failed removal is not reported here: the listing that follows decides whether it is gone. Returns
  // the code of the first failed removal, which a rejection keeps.
  private async removeContainers(removals: readonly Removal[]): Promise<ErrorCode | undefined> {
    let failure: ErrorCode | undefined;
    for (const removal of removals) {
      try {
        await bounded(this.libpod.removeContainer(removal.containerId, { force: true }));
      } catch (error: unknown) {
        if (failure === undefined) {
          failure = asRealmError(error).code;
        }
      }
    }
    return failure;
  }

  // Refuses with REALM_NOT_ACTIVE until adoptSurvivors has resolved. create, delete and stop call it first; the compute driver calls it
  // before a create writes anything to disk, so no request touches the state or secret roots ahead of the adoption.
  requireSwept(): void {
    if (!this.swept) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  }
}

import { LIVE_VERIFY_PROPERTIES, isExplicitlyStoppedInspect, codeOf, asRealmError, bounded, removeSecretPlan, listRealmVolumes, scratchVolumeOfSandbox, orphanVolumesOf, reportSurvivor, isRecord, postCreateFailures, carriesSandboxLabels, isSandboxOwned, namedAs, sandboxDirOf, sandboxDirExists, removeTree, assertSecretRoot } from "./lifecycle-helpers.js";
