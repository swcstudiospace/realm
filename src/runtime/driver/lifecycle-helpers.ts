// The driver lifecycle's verification and volume helpers (split from
// lifecycle.ts for the module-size ratchet): the live-property set, the
// inspect readers, and the orphan-volume sweep support the DriverLifecycle
// class composes. Types stay with lifecycle.ts and are imported as types.

import { rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../../core/errors.js";
import { withTimeout } from "../../core/timeout.js";
import type { LibpodContainerSummary, LibpodInspect } from "../libpod-client.js";
import { CONTAINER_ID_PATTERN } from "../libpod-routes.js";
import {
  isRealmSandboxName,
  OPENSHELL_MANAGED_LABEL_KEY,
  OPENSHELL_MANAGED_LABEL_VALUE,
  OPENSHELL_SANDBOX_NAME_LABEL_KEY,
  sessionOfRealmSandbox,
} from "../openshell.js";
import {
  HARDENING_PROFILE,
  REALM_MANAGED_LABEL_KEY,
  REALM_MANAGED_LABEL_VALUE,
  SCRATCH_VOLUME_PREFIX,
  scratchVolumeNameOf,
} from "../hardening.js";
import { SWEEP_CALL_TIMEOUT_MS } from "../sweep.js";
import { isInsideInclusive, lstatOrAbsent } from "./fs-guards.js";
import type { Adoption, LifecycleLibpod, LifecycleProperty, Removal, SecretPlan, VolumePlan } from "./lifecycle.js";
import { presentSecretEntries, removeSecretDirIfEmpty, removeSecretEntries } from "./secret-store.js";

// The verifier properties that read the live init process of a container (its /proc status):
// the seccomp mode and the no_new_privs flag. cap-drop (the live capability proof) is likewise
// live-only and is added as a live entry in verificationFailure; see there.
// F-5: cap-drop is deliberately absent: a verifyInspect cap-drop is a static failure and must
// stay live:false (see the dedupe in verificationFailure); only liveCapabilityFailures adds it live.
const WORKSPACE_REQUIRED_OPTIONS: readonly string[] = Object.freeze(["noexec", "nosuid", "nodev"]);

export const LIVE_VERIFY_PROPERTIES: ReadonlySet<LifecycleProperty> = new Set(["live-seccomp", "live-no-new-privs"]);

// True only when the inspect explicitly reports a stopped container: a present State record
// whose Running is exactly false. A missing or malformed State, or any other Running value,
// is unknown and fails closed in verificationFailure.
export function isExplicitlyStoppedInspect(inspect: LibpodInspect): boolean {
  const state: unknown = inspect["State"];
  return isRecord(state) && state["Running"] === false;
}

// The catalogue code of a RealmError, or undefined for any other error.
export function codeOf(error: unknown): ErrorCode | undefined {
  return error instanceof RealmError ? error.code : undefined;
}

// The RealmError a failure reports. A failure that is not a RealmError has no catalogue code of its own, so it is SCHEMA_INVALID, as the
// sweep reports it.
export function asRealmError(error: unknown): RealmError {
  return error instanceof RealmError ? error : makeRealmError("SCHEMA_INVALID");
}

// Bounds one libpod call by the realm listing's per-call bound, so a hung engine cannot block the adoption. A call that does not answer in time
// gives PODMAN_MACHINE_DOWN, as the realm listing's does.
export function bounded<T>(call: Promise<T>): Promise<T> {
  return withTimeout(call, SWEEP_CALL_TIMEOUT_MS, "PODMAN_MACHINE_DOWN");
}

// Removes the planned secret entries of each sandbox directory, confirms by a presence check that none is left, then removes the directory
// when it is empty. Returns the sandboxes whose entries were removed.
export function removeSecretPlan(plan: readonly SecretPlan[]): string[] {
  const removed: string[] = [];
  for (const { name, path, entries } of plan) {
    removeSecretEntries(path, entries);
    if (presentSecretEntries(path).length > 0) {
      throw makeRealmError("CLEANUP_FAILED");
    }
    removeSecretDirIfEmpty(path);
    if (entries.length > 0) {
      removed.push(name);
    }
  }
  return removed;
}

// The realm's scratch volumes: the volumes the realm labels as its own whose name carries the scratch prefix. The listing is bounded.
export async function listRealmVolumes(libpod: LifecycleLibpod): Promise<string[]> {
  const names = await bounded(libpod.listVolumesByLabel(REALM_MANAGED_LABEL_KEY, REALM_MANAGED_LABEL_VALUE));
  return names.filter((name) => name.startsWith(SCRATCH_VOLUME_PREFIX));
}

// The scratch volume of a sandbox, named for its session, or undefined when the sandbox name carries no session.
export function scratchVolumeOfSandbox(sandboxName: string): string | undefined {
  const sessionId = sessionOfRealmSandbox(sandboxName);
  return sessionId === undefined ? undefined : scratchVolumeNameOf(sessionId);
}

// The realm volumes no adopted sandbox references, each with the cause it is removed for: the cause of its sandbox's removal in this
// adoption, or no-container when no container of its sandbox was removed here.
export function orphanVolumesOf(
  volumes: readonly string[],
  adoptions: readonly Adoption[],
  removals: readonly Removal[],
): VolumePlan[] {
  const kept = new Set<string>();
  for (const adoption of adoptions) {
    const volume = scratchVolumeOfSandbox(adoption.sandboxName);
    if (volume !== undefined) {
      kept.add(volume);
    }
  }
  const causes = new Map<string, string>();
  for (const removal of removals) {
    const volume = scratchVolumeOfSandbox(removal.sandboxName);
    if (volume !== undefined) {
      causes.set(volume, removal.cause);
    }
  }
  return volumes.filter((name) => !kept.has(name)).map((name) => ({ name, cause: causes.get(name) ?? "no-container" }));
}

// Adds the survivor's id and the cleanup code to a refusal's message. The refusal keeps its code, its property, and
// its original cause; only the message gains the note. The kind names what survived: a container or a volume.
export function reportSurvivor(
  refusal: RealmError,
  survivorId: string,
  cleanupCode: ErrorCode,
  kind: "container" | "volume" = "container",
): void {
  refusal.message = `${refusal.message} Cleanup failed: ${kind} ${survivorId} survived (cleanup code ${cleanupCode}).`;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The checks the verifier does not make. C1: every workspace mount carries noexec, nosuid and nodev. C6: the
// container has no terminal. A missing field fails closed.
export function postCreateFailures(inspect: LibpodInspect): LifecycleProperty[] {
  const failures: LifecycleProperty[] = [];
  if (!workspaceOptionsSafe(inspect)) {
    failures.push("mounts-options");
  }
  if (!ttyOff(inspect)) {
    failures.push("tty");
  }
  return failures;
}

function workspaceOptionsSafe(inspect: LibpodInspect): boolean {
  const mounts: unknown = inspect["Mounts"];
  if (!Array.isArray(mounts)) {
    return false;
  }
  const entries: readonly unknown[] = mounts;
  const workspace = entries.filter(
    (mount) => isRecord(mount) && mount["Destination"] === HARDENING_PROFILE.workspaceDestination,
  );
  return (
    workspace.length > 0 &&
    workspace.every((mount) => isRecord(mount) && hasWorkspaceOptions(mount["Options"]))
  );
}

function hasWorkspaceOptions(options: unknown): boolean {
  if (!Array.isArray(options)) {
    return false;
  }
  const entries: readonly unknown[] = options;
  return WORKSPACE_REQUIRED_OPTIONS.every((option) => entries.includes(option));
}

function ttyOff(inspect: LibpodInspect): boolean {
  const config: unknown = inspect["Config"];
  return isRecord(config) && config["Tty"] === false;
}

// True when the inspect carries this spec's managed label and sandbox-name label.
export function carriesSandboxLabels(inspect: LibpodInspect, sandboxName: string): boolean {
  const config: unknown = inspect["Config"];
  const labels: unknown = isRecord(config) ? config["Labels"] : undefined;
  return (
    isRecord(labels) &&
    labels[OPENSHELL_MANAGED_LABEL_KEY] === OPENSHELL_MANAGED_LABEL_VALUE &&
    labels[OPENSHELL_SANDBOX_NAME_LABEL_KEY] === sandboxName
  );
}

// A listed container is the sandbox's own only when it carries the managed and sandbox-name labels, and its name is
// the sandbox name. Any other container that carries the sandbox-name label is left alone.
export async function isSandboxOwned(
  libpod: LifecycleLibpod,
  container: LibpodContainerSummary,
  sandboxName: string,
): Promise<boolean> {
  const labels: Readonly<Record<string, string>> = container.labels ?? {};
  if (
    labels[OPENSHELL_MANAGED_LABEL_KEY] !== OPENSHELL_MANAGED_LABEL_VALUE ||
    labels[OPENSHELL_SANDBOX_NAME_LABEL_KEY] !== sandboxName
  ) {
    return false;
  }
  const inspect = await libpod.inspectContainer(container.id);
  return inspect !== null && namedAs(inspect, sandboxName);
}

// True when the inspect's name is the sandbox name. Podman reports the bare name; a leading slash, if present, is
// removed once so both forms match.
export function namedAs(inspect: LibpodInspect, sandboxName: string): boolean {
  const name: unknown = inspect["Name"];
  if (typeof name !== "string") {
    return false;
  }
  return (name.startsWith("/") ? name.slice(1) : name) === sandboxName;
}

// The sandbox's own state directory: the state root joined with the sandbox name. The name must be a realm sandbox name
// and one container-name-safe segment, which admits no separator, so the join stays under the root.
export function sandboxDirOf(root: string, sandboxName: string): string {
  if (!isRealmSandboxName(sandboxName) || !CONTAINER_ID_PATTERN.test(sandboxName)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return join(root, sandboxName);
}

// True when the sandbox directory exists and is a real directory. Absent is false. A symlink or any other entry
// is refused, so it is never removed or followed.
export function sandboxDirExists(dir: string): boolean {
  const stat = lstatOrAbsent(dir, "SCHEMA_INVALID");
  if (stat === null) {
    return false;
  }
  if (!stat.isDirectory()) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return true;
}

// Removes a sandbox directory and its contents. rm does not follow a symlink inside the tree.
export function removeTree(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// The secret root must be absolute, must be neither the bound state directory nor inside it, and must not be a
// symbolic link. A missing secret root is allowed; the store creates it at the first write, and the adoption and delete
// then have nothing to remove there.
export function assertSecretRoot(secretRoot: string, stateRoot: string): void {
  if (!isAbsolute(secretRoot) || isInsideInclusive(resolve(stateRoot), resolve(secretRoot))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const stat = lstatOrAbsent(resolve(secretRoot), "SCHEMA_INVALID");
  if (stat !== null && stat.isSymbolicLink()) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}
