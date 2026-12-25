// Session-container hardening profile and the fail-closed inspect verifier (RT-01, D-47, D-51).
// OpenShell's Podman driver creates the session container; Realm verifies it after create
// against this profile and destroys it on any failure (D-47). The verifier reads a libpod
// inspect object, which is untrusted input. Every property is checked on its own. A missing,
// mistyped, or unrecognised field fails that property, and nothing defaults to a safe value.
//
// The field paths below are the libpod inspect fields the route table treats as provisional
// (libpod-routes.ts, podman.md Q5). They are confirmed only by the gated suite on Podman 5.x.
// The capability check is not an inspect property. Podman 5.7.1 does not report KernelCaps, so the five capability sets of the
// container's init process are proven live, from its host /proc status, by kernel-caps.ts (D-51).
// Some properties read evidence that the host attaches to the inspect, never values the engine reports. The seccomp-keyring
// property reads the verdict seccomp-evidence.ts derives from the container's OCI config. The rlimit, sysctl, masked-path and
// read-only-path properties read the fields create-evidence.ts projects from the same config. The live-seccomp and live-no-new-privs
// properties read the Seccomp and NoNewPrivs values that kernel-caps.ts reads from the init process's /proc status. A caller must
// attach all of it (attachRuntimeEvidence in create-evidence.ts) before verifyInspect, and a property whose evidence is absent fails.
//
// Every sandbox container has the same shape: a read-write channel mount for the sandbox runtime, and a noexec tmpfs for the
// runtime's CA material. The binding names the channel directory, which sandboxBindingOf always derives.
// It also has one read-write scratch volume at /scratch, named for the session (R2). See scratchVolumeNameOf.

import { createHash } from "node:crypto";
import { makeRealmError } from "../core/errors.js";
import { OCI_RUNTIME_FIELD } from "./create-evidence.js";
import { DESKTOP_PROOF_IMAGE, refuseAttach } from "./desktop-attach.js";
import { KERNEL_STATUS_FIELD } from "./kernel-caps.js";
import { keyringEvidenceHolds } from "./seccomp-evidence.js";
import { SECCOMP_PROFILE_FILE_NAME } from "./driver/seccomp-profile.js";
import type { SandboxGrantMount } from "./driver/sandbox-binding.js";

// NON-ADMISSION (ADR-0019, Phase 70 G1): the Phase 70 desktop proof image is
// refused by the session verifyInspect hardening check until a Phase 71+
// change admits it. The repository markers cover the exact proof reference,
// tag variants (`:...`), digest-pinned variants (`@sha256:...`), and mirror
// renames that keep the desktop repository name. A desktop binding image
// fails the image-digest property below (fail-closed, OPENSHELL_START_FAILED
// via HardeningRefusal), never replaced by the runtime image.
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

const WORKLOAD_UID = 1001;
const WORKLOAD_GID = 1001;
const PIDS_LIMIT = 512;
const SUPERVISOR_CA_DESTINATION = "/run/openshell-supervisor-ca";
const TMPFS_SIZES: Readonly<Record<string, string>> = Object.freeze({
  "/tmp": "256m",
  "/run": "16m",
  [SUPERVISOR_CA_DESTINATION]: "4m",
});
const RUNTIME_SYSCTLS: Readonly<Record<string, string>> = Object.freeze({
  "net.ipv4.ip_unprivileged_port_start": "0",
  "net.ipv6.conf.all.disable_ipv6": "1",
  "net.ipv6.conf.default.disable_ipv6": "1",
});

// Numeric limits and the frozen profile values live here and nowhere else (D-52).
export const HARDENING_PROFILE = Object.freeze({
  privileged: false,
  capAdd: Object.freeze([] as readonly string[]),
  securityOpt: Object.freeze(["no-new-privileges"]),
  readonlyRootfs: true,
  tmpfs: Object.freeze(["/tmp", "/run"]),
  pidsLimit: PIDS_LIMIT,
  memoryBytes: 1024 * 1024 * 1024,
  nanoCpus: 2_000_000_000,
  // Aggregate budget of all concurrent sessions (C7): 10 GiB of memory. The per-container memoryBytes above stays as it is.
  aggregateMemoryBytes: 10 * 1024 * 1024 * 1024,
  // Aggregate budget of all concurrent sessions (C7): 20e9 nanoCpus (oversubscribed against 8 host CPUs; safe for interactive dev sandboxes, which time-slice). The per-container nanoCpus above stays as it is.
  // Capacity tuning 2026-12-06: 5th session approved; 31GiB host (18GiB available), worst-case 5x1GiB=5GiB fits headroom; per-sandbox 2-CPU/1GiB caps unchanged, new cap min(5,5)=5.
  // Capacity tuning 2026-12-10: owner-approved raise to 10 sessions on the same host measurements (31GiB total, 18GiB available, 8 CPUs); worst-case 10x1GiB=10GiB fits available RAM with headroom, CPU 20e9 oversubscribes 2.5x and time-slices; per-sandbox 2-CPU/1GiB caps unchanged, new cap min(10,10)=10.
  aggregateNanoCpus: 20_000_000_000,
  networkMode: "none",
  socketNames: Object.freeze(["docker.sock", "podman.sock"]),
  // Mount destinations inside the container (R1, D-51). The workspace path is the in-sandbox path that the
  // OpenShell policy grants read-write (SANDBOX_WORKSPACE_PATH, OQ-P3-02). No document fixes the state path:
  // Realm chooses it, and the gated suite must confirm that the OpenShell driver mounts the state dir there.
  workspaceDestination: "/workspace",
  stateDestination: "/realm-state",
  // The channel the sandbox runtime and the host supervisor share: its bootstrap, TLS files and control socket.
  channelDestination: "/run/openshell/channel",
  // The scratch volume's destination (R2). The session's named volume is mounted read-write here, and it is the only mount
  // beyond the three binds.
  scratchDestination: "/scratch",
  // A tmpfs of the runtime's CA material, mounted noexec and mode 1713. The runtime creates its owned material directory under this mount.
  supervisorCaDestination: SUPERVISOR_CA_DESTINATION,
  // The workload identity of the sandbox process. The user namespace maps the realm account to this uid and gid.
  workloadUid: WORKLOAD_UID,
  workloadGid: WORKLOAD_GID,
  // The user the container runs as, as the create body names it and as the inspect reports it in Config.User.
  workloadUser: `${String(WORKLOAD_UID)}:${String(WORKLOAD_GID)}`,
  // The name of the seccomp profile file the sandbox container runs under. It carries the digest of the embedded profile, so the
  // evidence digest changes when the profile does.
  seccompProfileFile: SECCOMP_PROFILE_FILE_NAME,
  // The options every scratch tmpfs (/tmp and /run) carries. Nothing executes from either: the workload's execute rights are
  // limited by Landlock to the system paths (SANDBOX_SYSTEM_READ_ONLY_PATHS), /tmp is granted read-write only, the AgentOS
  // heartbeat in /tmp is a data file, and the runtime binary lives under /usr/local/lib/realm. The CA tmpfs carries its own
  // options (SUPERVISOR_CA_TMPFS_OPTIONS).
  tmpfsOptions: Object.freeze(["noexec", "nosuid", "nodev"]),
  // The size cap of every tmpfs. A tmpfs page counts against the container's memory limit, so each cap leaves the rest of the
  // 1 GiB for the processes: /tmp holds the sidecar's temporary state, the heartbeat and the workload's scratch files, /run holds
  // only small runtime files (the channel is a separate bind mount), and the CA tmpfs holds a certificate and a key.
  tmpfsSizes: TMPFS_SIZES,
  // The resource limits the create body sets and the verifier reads back from the OCI config. nofile bounds open descriptors and
  // core 0 disables core dumps. The create body sets no RLIMIT_NPROC: the kernel counts it per real host uid, and the container's
  // processes run as the realm account's own uid, so a limit would be shared with the realm account's other host processes (the
  // daemon, driver, gateway, podman API and supervisor) and a fork in the sandbox could fail with EAGAIN while the host is busy.
  // The container-scoped process bound is the cgroup pids limit (pidsLimit).
  rlimits: Object.freeze([
    Object.freeze({ type: "RLIMIT_NOFILE", limit: 4096 }),
    Object.freeze({ type: "RLIMIT_CORE", limit: 0 }),
  ]),
  // Every sysctl the create body sets, which the OCI config must carry (the engine may add defaults of its own). The sandbox runtime binds loopback ports below
  // 1024 as the workload uid, so the network namespace lowers the unprivileged port start to 0. IPv6 is disabled in the same
  // namespace (RT-05), so the sandbox has IPv4 loopback only. The sysctls are per network namespace, and the sandbox has no
  // network beyond loopback. The sandbox runtime itself checks the low-port value at startup and refuses to run otherwise.
  sysctls: RUNTIME_SYSCTLS,
  // The Podman default masked and read-only paths that the OCI config must carry. The verifier asserts that these are present, not
  // that the list is exactly Podman's, so a newer Podman that adds an entry still passes.
  maskedPaths: Object.freeze(["/proc/acpi", "/proc/kcore", "/proc/keys", "/proc/scsi", "/sys/firmware"]),
  readonlyPaths: Object.freeze(["/proc/bus", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"]),
});

// The most sessions the aggregate budget admits: the smaller of what the memory budget and the CPU budget hold at the
// per-container caps (C7). A non-positive or non-integer input, or a budget that holds no session, is a defect of the profile.
export function maxConcurrentSessions(profile: {
  memoryBytes: number;
  nanoCpus: number;
  aggregateMemoryBytes: number;
  aggregateNanoCpus: number;
}): number {
  const inputs = [profile.memoryBytes, profile.nanoCpus, profile.aggregateMemoryBytes, profile.aggregateNanoCpus];
  if (!inputs.every((value) => Number.isInteger(value) && value > 0)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const bound = Math.min(
    Math.floor(profile.aggregateMemoryBytes / profile.memoryBytes),
    Math.floor(profile.aggregateNanoCpus / profile.nanoCpus),
  );
  if (bound < 1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return bound;
}

// The number of sessions the daemon admits at once. Derived from the profile, never stored apart from it (C7).
export const MAX_CONCURRENT_SESSIONS = maxConcurrentSessions(HARDENING_PROFILE);

// The options of one tmpfs of the create body: its fixed options and its size cap. A destination without a size is a defect of
// the profile, and it is refused so that no tmpfs is created unbounded.
export function tmpfsOptionsOf(destination: string): readonly string[] {
  const size = HARDENING_PROFILE.tmpfsSizes[destination];
  if (size === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const fixed = destination === SUPERVISOR_CA_DESTINATION ? SUPERVISOR_CA_TMPFS_OPTIONS : HARDENING_PROFILE.tmpfsOptions;
  return [...fixed, `size=${size}`];
}

// The sandbox runtime is the sandbox container's main process (phase 9.5, wave 3). Its binary and the exact argv that starts it
// are one value: the create body names them, and the verifier checks PID 1 against them. The file name is the one the channel
// writes (BOOTSTRAP_FILE_NAME in driver/secret-store.ts).
export const RUNTIME_BINARY = "/usr/local/lib/realm/openshell-sandbox";
const CONTAINER_BOOTSTRAP_PATH = `${HARDENING_PROFILE.channelDestination}/bootstrap.json`;
export const RUNTIME_ARGV: readonly string[] = Object.freeze([RUNTIME_BINARY, "--bootstrap", CONTAINER_BOOTSTRAP_PATH]);
// The options the channel mount carries, as Podman's inspect reports them. Writability is not listed here: Podman reports it in the RW
// field, which the pre-start check reads, and the create asks for rw explicitly.
export const CHANNEL_MOUNT_OPTIONS: readonly string[] = Object.freeze(["noexec", "nosuid", "nodev"]);
// The options of the CA tmpfs: noexec, nosuid and nodev, and mode 1713 (sticky, owner rwx, group --x, other -wx). The
// upstream boundary rejects a CA parent unless owner, group and other all carry an execute bit; the runtime also needs
// other-write to create its material directory under the root-owned mount. The mode keeps every class from listing the
// root. The sticky bit gives no protection between processes of the same uid: the runtime and the workload run as the
// same uid, so either can remove or replace the other's entry. The material is protected by the runtime's own
// directory permissions and by Landlock, not by the sticky bit. The driver no longer verifies the owner, because
// Podman's create route refuses the uid and gid tmpfs options. The runtime creates its owned directory under the
// mount, per SUPERVISOR_CA_RUNTIME_DIR in the runtime contract.
export const SUPERVISOR_CA_TMPFS_OPTIONS: readonly string[] = Object.freeze(["noexec", "nosuid", "nodev", "mode=1713"]);

// The scratch volume (R2). Each session has one named volume, mounted read-write at the profile's scratch destination. Its name and
// labels are derived here from the session id, so the driver's create, delete and adoption and the verifier read one value.
// The realm label marks the volume as the realm's, so adoption lists only realm volumes.
export const SCRATCH_VOLUME_PREFIX = "realm-scratch-";
// The options the scratch volume's mount carries, so the volume is not executable, suid or device-bearing, as every writable mount is (R2).
const SCRATCH_VOLUME_REQUIRED_OPTIONS: readonly string[] = Object.freeze(["noexec", "nosuid", "nodev"]);
export const REALM_MANAGED_LABEL_KEY = "io.realm.managed";
export const REALM_MANAGED_LABEL_VALUE = "true";
const REALM_SESSION_LABEL_KEY = "io.realm.session";

export function scratchVolumeNameOf(sessionId: string): string {
  return `${SCRATCH_VOLUME_PREFIX}${sessionId}`;
}

export function scratchVolumeLabelsOf(sessionId: string): Readonly<Record<string, string>> {
  return Object.freeze({ [REALM_MANAGED_LABEL_KEY]: REALM_MANAGED_LABEL_VALUE, [REALM_SESSION_LABEL_KEY]: sessionId });
}

// ---- Per-sandbox container resources (Realm 20, E15, SPE-51414) ------------------------------------------------------
// The profile's pids, memory and cpu limits are the ceiling of every sandbox. A budget (policy key `budgets`: pids, memoryMb,
// cpu) tightens them for a sandbox, never raises them. The tightened values are recorded on the container itself as the label
// RESOURCES_LABEL_KEY at create, so a verifier that holds no spec (the driver's adoption after a restart) still knows what the
// container was created with: each limit must equal the label's value (the profile's when there is no label), and that value
// must be a positive integer no larger than the profile's. A container whose limits drift from its label (a `podman update`),
// or whose label asks for more than the profile, fails its limit property.
export interface ContainerResources {
  readonly nanoCpus: number;
  readonly memoryBytes: number;
  readonly pidsLimit: number;
}

export const RESOURCES_LABEL_KEY = "io.realm.resources";

// The profile's limits as resources: the ceiling.
export function profileResources(): ContainerResources {
  return { nanoCpus: HARDENING_PROFILE.nanoCpus, memoryBytes: HARDENING_PROFILE.memoryBytes, pidsLimit: HARDENING_PROFILE.pidsLimit };
}

function withinCeiling(value: unknown, ceiling: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= ceiling;
}

// True when every limit is a positive integer at or under the profile's.
export function resourcesWithinProfile(resources: ContainerResources): boolean {
  const ceiling = profileResources();
  return (
    withinCeiling(resources.nanoCpus, ceiling.nanoCpus) &&
    withinCeiling(resources.memoryBytes, ceiling.memoryBytes) &&
    withinCeiling(resources.pidsLimit, ceiling.pidsLimit)
  );
}

// The label value of a resource set: the three limits, colon-separated, in the order cpu, memory, pids.
export function encodeResources(resources: ContainerResources): string {
  return `${String(resources.nanoCpus)}:${String(resources.memoryBytes)}:${String(resources.pidsLimit)}`;
}

function decodeResources(text: unknown): ContainerResources | undefined {
  const match = typeof text === "string" ? /^([1-9][0-9]{0,18}):([1-9][0-9]{0,18}):([1-9][0-9]{0,9})$/.exec(text) : null;
  if (match === null) {
    return undefined;
  }
  const resources: ContainerResources = { nanoCpus: Number(match[1]), memoryBytes: Number(match[2]), pidsLimit: Number(match[3]) };
  return resourcesWithinProfile(resources) ? resources : undefined;
}

// The limits a container must carry: the label's when it has one (invalid or over the profile reads as undefined, so every limit
// check fails), the profile's when it has none.
function expectedResourcesOf(inspect: unknown): ContainerResources | undefined {
  const labels = field(inspect, ["Config", "Labels"]);
  if (!isRecord(labels) || !Object.hasOwn(labels, RESOURCES_LABEL_KEY)) {
    return profileResources();
  }
  return decodeResources(labels[RESOURCES_LABEL_KEY]);
}

// One limit property: the container's value equals what it was created with, and the binding's ceiling (the policy budgets,
// when the caller holds them) is not exceeded.
function resourceLimitMatches(inspect: unknown, binding: HardeningBinding, path: readonly string[], limit: keyof ContainerResources): boolean {
  const expected = expectedResourcesOf(inspect);
  return (
    expected !== undefined &&
    field(inspect, path) === expected[limit] &&
    (binding.resourceCeiling === undefined || expected[limit] <= binding.resourceCeiling[limit])
  );
}

// The properties that verifyInspect checks, in report order.
export const HARDENING_PROPERTIES = Object.freeze([
  "privileged",
  "rootless",
  "cap-add",
  "no-new-privileges",
  "read-only-root",
  "tmpfs",
  "pids-limit",
  "memory-limit",
  "cpu-limit",
  "network-mode",
  "image-digest",
  "mounts",
  "scratch-volume-type",
  "scratch-volume-name",
  "scratch-volume-session",
  "scratch-volume-destination",
  "scratch-volume-read-write",
  "scratch-volume-options",
  "init-process",
  "socket-path",
  "seccomp-keyring",
  "live-seccomp",
  "live-no-new-privs",
  "namespaces",
  "devices",
  "user",
  "security-opt",
  "memory-swap",
  "ulimits",
  "sysctls",
  "masked-paths",
  "readonly-paths",
] as const);

export type HardeningProperty = (typeof HARDENING_PROPERTIES)[number];

// What the profile is checked against. Each value comes from the caller, never from the inspect.
export interface HardeningBinding {
  // Digest-pinned image reference from RuntimeConfig.image (D-52).
  readonly image: string;
  // From libpod info, never inferred (D-51). Anything other than true fails the rootless check. The daemon sets this true
  // for a rootful Podman only under the explicit operator opt-in REALM_ALLOW_ROOTFUL_PODMAN="1"; the check itself is unchanged.
  readonly rootless: boolean;
  // The two mount sources of the session container, and no others (D-51): the workspace read-write, the state directory read-only.
  readonly workspaceRoot: string;
  readonly stateDir: string;
  // The sandbox container's channel source, read-write. The container must also carry the CA tmpfs and the channel mount, and
  // nothing else.
  readonly channelDir: string;
  // The session the sandbox belongs to. Its scratch volume is named for it, so the verifier checks the volume against this id.
  readonly sessionId: string;
  // The most the session's budgets allow each limit (policy key budgets, E15). Held by the daemon, which knows the policy; the
  // driver's adoption holds none. When present, a container whose limits are above it fails the limit property.
  readonly resourceCeiling?: ContainerResources;
  // The session's granted directories as the sandbox binding derives them (Realm for AI
  // Surfaces). Each must appear in the inspect as a bind at its derived destination, with
  // the writability of its scope, beside the four mounts every sandbox carries; a mount
  // the binding does not name (a revoked grant's, or any other) fails the mounts property
  // by the count. Absent, the pre-grant four-mount shape is checked.
  readonly grants?: readonly SandboxGrantMount[];
}

type Check = (inspect: unknown, binding: HardeningBinding) => boolean;

const CHECKS: Readonly<Record<HardeningProperty, Check>> = Object.freeze({
  privileged: (inspect) => field(inspect, ["HostConfig", "Privileged"]) === HARDENING_PROFILE.privileged,
  rootless: (_inspect, binding) => binding.rootless,
  "cap-add": (inspect) => sameStrings(field(inspect, ["HostConfig", "CapAdd"]), HARDENING_PROFILE.capAdd),
  "no-new-privileges": (inspect) => hasNoNewPrivileges(field(inspect, ["HostConfig", "SecurityOpt"])),
  "read-only-root": (inspect) =>
    field(inspect, ["HostConfig", "ReadonlyRootfs"]) === HARDENING_PROFILE.readonlyRootfs,
  // The scratch tmpfs mounts and the CA tmpfs, and no others. Each is noexec, nosuid and nodev, re-enables none of them, and
  // carries a size cap equal to the profile's size for its destination, so no tmpfs is executable or unbounded.
  tmpfs: (inspect) => {
    const tmpfs = field(inspect, ["HostConfig", "Tmpfs"]);
    return (
      isRecord(tmpfs) &&
      sameStrings(Object.keys(tmpfs), [...HARDENING_PROFILE.tmpfs, HARDENING_PROFILE.supervisorCaDestination]) &&
      Object.entries(tmpfs).every(([destination, options]) => tmpfsConforms(destination, options))
    );
  },
  "pids-limit": (inspect, binding) => resourceLimitMatches(inspect, binding, ["HostConfig", "PidsLimit"], "pidsLimit"),
  "memory-limit": (inspect, binding) => resourceLimitMatches(inspect, binding, ["HostConfig", "Memory"], "memoryBytes"),
  "cpu-limit": (inspect, binding) => resourceLimitMatches(inspect, binding, ["HostConfig", "NanoCpus"], "nanoCpus"),
  "network-mode": (inspect) => field(inspect, ["HostConfig", "NetworkMode"]) === HARDENING_PROFILE.networkMode,
  "image-digest": (inspect, binding) => {
    // NON-ADMISSION: a desktop binding image is refused here, before any
    // digest comparison. The refuseAttach call names the live caller of the
    // pure desktop-attach refusal (REALM_NOT_ACTIVE); the property failure
    // surfaces as OPENSHELL_START_FAILED via HardeningRefusal, fail-closed
    // with no fallback to the runtime image and no admit-on-unknown.
    if (isDesktopImageRef(binding.image)) {
      void refuseAttach("verifyInspect:image-digest");
      return false;
    }
    const pinned = digestOf(binding.image);
    return pinned !== undefined && field(inspect, ["ImageDigest"]) === pinned;
  },
  // The three bind mounts and the one scratch volume, and no others (D-51, R2). The workspace is read-write, as the OpenShell policy
  // grants /workspace. The state directory is read-only, which fails closed because D-51 is silent on it. The channel is read-write,
  // so the runtime can write its socket and remove its bootstrap. The scratch volume is checked by the scratch properties below.
  // An extra mount, or a read-write state mount, fails.
  mounts: (inspect, binding) => {
    const mounts = field(inspect, ["Mounts"]);
    const grants = binding.grants ?? [];
    return (
      Array.isArray(mounts) &&
      mounts.length === 4 + grants.length &&
      isMountOf(mounts, binding.workspaceRoot, HARDENING_PROFILE.workspaceDestination, true) &&
      isMountOf(mounts, binding.stateDir, HARDENING_PROFILE.stateDestination, false) &&
      isMountOf(mounts, binding.channelDir, HARDENING_PROFILE.channelDestination, true) &&
      grants.every((grant) => isMountOf(mounts, grant.source, grant.destination, grant.scope === "read-write")) &&
      scratchMountOf(inspect) !== undefined
    );
  },
  // PID 1 of a sandbox container is the sandbox runtime, started with its exact argv (phase 9.5, wave 3).
  "init-process": (inspect) =>
    field(inspect, ["Path"]) === RUNTIME_BINARY && sameArgv(field(inspect, ["Args"]), RUNTIME_ARGV.slice(1)),
  "socket-path": (inspect) => {
    const mounts = field(inspect, ["Mounts"]);
    return (
      Array.isArray(mounts) &&
      mounts.every((mount) => isRecord(mount) && pathIsClear(mount.Source) && pathIsClear(mount.Destination))
    );
  },
  // The container's seccomp profile denies the three keyring syscalls. Podman 5.7.1 does not record an API-applied profile in inspect
  // (HostConfig.SecurityOpt holds only no-new-privileges), so SecurityOpt and annotations are not read. The evidence is the verdict
  // attachSeccompEvidence derived from the container's OCI config; absent or false fails.
  "seccomp-keyring": (inspect) => keyringEvidenceHolds(inspect),
  // The live process state read from the init process's /proc status: a seccomp filter is in force (mode 2, not 0 or the strict
  // mode 1) and no_new_privs is set.
  "live-seccomp": (inspect) => field(inspect, [KERNEL_STATUS_FIELD, "Seccomp"]) === "2",
  "live-no-new-privs": (inspect) => field(inspect, [KERNEL_STATUS_FIELD, "NoNewPrivs"]) === "1",
  // The container shares no namespace with the host or with another container: none of the pid, ipc, uts, cgroup and user
  // modes is host, a joined path or a joined container.
  namespaces: (inspect) =>
    PRIVATE_NAMESPACE_FIELDS.every((name) => {
      const mode = field(inspect, ["HostConfig", name]);
      return typeof mode === "string" && !sharesNamespace(mode);
    }),
  // No host device is passed to the container. A missing or null list is not an empty list.
  devices: (inspect) => {
    const devices = field(inspect, ["HostConfig", "Devices"]);
    return Array.isArray(devices) && devices.length === 0;
  },
  // The container runs as the workload user, never as root.
  user: (inspect) => field(inspect, ["Config", "User"]) === HARDENING_PROFILE.workloadUser,
  // No option that switches off the SELinux label or unmasks a path.
  "security-opt": (inspect) => securityOptionsSafe(field(inspect, ["HostConfig", "SecurityOpt"])),
  // Swap equals the memory limit, so the container has no swap.
  "memory-swap": (inspect) => {
    const expected = expectedResourcesOf(inspect);
    return expected !== undefined && field(inspect, ["HostConfig", "MemorySwap"]) === expected.memoryBytes;
  },
  // The OCI config carries every rlimit the create body sets, each once with soft and hard equal to the limit. An engine default
  // of another type (for example RLIMIT_NPROC) is tolerated.
  ulimits: (inspect) => rlimitsMatch(field(inspect, [OCI_RUNTIME_FIELD, "rlimits"])),
  // The OCI config carries every sysctl the create body sets, which include the low-port start. An engine default is tolerated.
  sysctls: (inspect) => sysctlsMatch(field(inspect, [OCI_RUNTIME_FIELD, "sysctl"])),
  "masked-paths": (inspect) => includesEvery(field(inspect, [OCI_RUNTIME_FIELD, "maskedPaths"]), HARDENING_PROFILE.maskedPaths),
  "readonly-paths": (inspect) => includesEvery(field(inspect, [OCI_RUNTIME_FIELD, "readonlyPaths"]), HARDENING_PROFILE.readonlyPaths),
  // The scratch volume is the one mount that is not a bind (R2). Each property checks one field of it, so a refusal names the field
  // that is wrong. A tmpfs in its place fails the type and the name. A name outside the realm's scratch namespace fails the name and
  // leaves the session property alone. A name of another session fails the session. With no such mount, or more than one, every
  // property fails.
  "scratch-volume-type": (inspect) => scratchMountOf(inspect)?.["Type"] === "volume",
  "scratch-volume-name": (inspect) => {
    const name = scratchMountOf(inspect)?.["Name"];
    return typeof name === "string" && name.startsWith(SCRATCH_VOLUME_PREFIX);
  },
  "scratch-volume-session": (inspect, binding) => {
    const mount = scratchMountOf(inspect);
    const name = mount?.["Name"];
    const outside = typeof name !== "string" || !name.startsWith(SCRATCH_VOLUME_PREFIX);
    return mount !== undefined && (outside || name === scratchVolumeNameOf(binding.sessionId));
  },
  "scratch-volume-destination": (inspect) => scratchMountOf(inspect)?.["Destination"] === HARDENING_PROFILE.scratchDestination,
  "scratch-volume-read-write": (inspect) => scratchMountOf(inspect)?.["RW"] === true,
  "scratch-volume-options": (inspect) => {
    const options: unknown = scratchMountOf(inspect)?.["Options"];
    if (!Array.isArray(options)) {
      return false;
    }
    const entries: readonly unknown[] = options;
    return SCRATCH_VOLUME_REQUIRED_OPTIONS.every((option) => entries.includes(option));
  },
});

// Returns the failed property names in report order. An empty list means the inspect conforms.
export function verifyInspect(binding: HardeningBinding, inspect: unknown): readonly HardeningProperty[] {
  return HARDENING_PROPERTIES.filter((property) => !CHECKS[property](inspect, binding));
}

// The sha256 hex digest of the hardening profile, the properties the verifier checks, and the image. It is computed before the
// container is created and stored as the provisioning evidence of the sandbox. The runtime is started only after the verifier
// has accepted the container, so the evidence names a profile that was verified for that container.
export function hardeningEvidenceDigest(image: string): string {
  const canonical = JSON.stringify({ profile: HARDENING_PROFILE, properties: HARDENING_PROPERTIES, image });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function field(source: unknown, path: readonly string[]): unknown {
  let node: unknown = source;
  for (const key of path) {
    if (!isRecord(node)) {
      return undefined;
    }
    node = node[key];
  }
  return node;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// True only when the value is an array of strings with exactly the expected members, in any order.
function sameStrings(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  if (!actual.every((member): member is string => typeof member === "string")) {
    return false;
  }
  const left = [...actual].sort();
  const right = [...expected].sort();
  return left.every((member, index) => member === right[index]);
}

function hasNoNewPrivileges(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((option) => option === "no-new-privileges" || option === "no-new-privileges:true")
  );
}

// The HostConfig fields of the namespaces the sandbox must not share.
const PRIVATE_NAMESPACE_FIELDS: readonly string[] = Object.freeze(["PidMode", "IpcMode", "UTSMode", "CgroupMode", "UsernsMode"]);

// True when a namespace mode names the host, a namespace path, or another container. The empty mode and the private, shareable
// and keep-id modes are the sandbox's own.
function sharesNamespace(mode: string): boolean {
  return mode === "host" || mode.startsWith("host:") || mode.startsWith("ns:") || mode.startsWith("container:");
}

// True only when the value is an array of strings, and none of them turns off the label or unmasks a path.
function securityOptionsSafe(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  const options: readonly unknown[] = value;
  return options.every(
    (option) =>
      typeof option === "string" && option !== "label=disable" && option !== "label:disable" && !option.startsWith("unmask"),
  );
}

// The options a tmpfs must not carry: each re-enables what the profile disables (noexec, nosuid, nodev).
const TMPFS_REENABLING_OPTIONS: readonly string[] = Object.freeze(["exec", "suid", "dev"]);

const TMPFS_SIZE_PATTERN = /^([1-9][0-9]*)([kmg]?)$/i;
const TMPFS_SIZE_UNITS: Readonly<Record<string, number>> = Object.freeze({ "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 });

// A tmpfs size option value (a plain byte count, or a count with a k, m or g suffix) in bytes, or undefined when it is not a
// positive size of that form. Podman may rewrite 256m as 262144k, so sizes are compared in bytes.
export function tmpfsSizeBytes(size: string): number | undefined {
  const match = TMPFS_SIZE_PATTERN.exec(size);
  const [, count, suffix] = match ?? [];
  const unit = TMPFS_SIZE_UNITS[(suffix ?? "").toLowerCase()];
  if (count === undefined || unit === undefined) {
    return undefined;
  }
  const bytes = Number(count) * unit;
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

// True only when the value is the options string of the tmpfs at this destination and that tmpfs is noexec, nosuid and nodev,
// re-enables none of them, and carries exactly one size cap equal in bytes to the profile's size for the destination.
function tmpfsConforms(destination: string, value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const profileSize = HARDENING_PROFILE.tmpfsSizes[destination];
  const expectedBytes = profileSize === undefined ? undefined : tmpfsSizeBytes(profileSize);
  const given = value.split(",");
  const sizes = given.filter((option) => option.startsWith("size="));
  const [size] = sizes;
  return (
    expectedBytes !== undefined &&
    HARDENING_PROFILE.tmpfsOptions.every((option) => given.includes(option)) &&
    !TMPFS_REENABLING_OPTIONS.some((option) => given.includes(option)) &&
    sizes.length === 1 &&
    size !== undefined &&
    tmpfsSizeBytes(size.slice("size=".length)) === expectedBytes
  );
}

// True only when every rlimit of the profile appears in the OCI rlimits exactly once with the soft and the hard value both equal
// to the profile's limit. Entries of other types are tolerated, because the engine may add its own default (for example
// RLIMIT_NPROC) when the create body omits it; an entry that is not an object with a type is not an engine entry and fails.
function rlimitsMatch(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  const entries: readonly unknown[] = value;
  if (!entries.every((entry) => isRecord(entry) && typeof entry.type === "string")) {
    return false;
  }
  return HARDENING_PROFILE.rlimits.every((limit) => {
    const ofType = entries.filter((entry) => isRecord(entry) && entry.type === limit.type);
    const [only] = ofType;
    return ofType.length === 1 && isRecord(only) && only.soft === limit.limit && only.hard === limit.limit;
  });
}

// True only when every sysctl of the profile is present with exactly the expected string value. Extra keys are tolerated,
// because the engine may add its own defaults (for example net.ipv4.ping_group_range).
function sysctlsMatch(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(HARDENING_PROFILE.sysctls).every(([name, setting]) => value[name] === setting);
}

// True only when the value is an array of strings that holds every required path. Extra paths are allowed.
function includesEvery(value: unknown, required: readonly string[]): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  const paths: readonly unknown[] = value;
  return required.every((path) => paths.includes(path));
}

// True when exactly one mount has this source, and that mount is a bind with the expected destination and
// read-write flag. A missing or mistyped field fails it, so nothing defaults to a safe value.
function isMountOf(mounts: readonly unknown[], source: string, destination: string, rw: boolean): boolean {
  const matches = mounts.filter((mount) => isRecord(mount) && mount.Source === source);
  const only = matches[0];
  return (
    matches.length === 1 &&
    isRecord(only) &&
    only.Type === "bind" &&
    only.Destination === destination &&
    only.RW === rw
  );
}

// The one mount that is not a bind: the scratch volume mount (R2). A bind of any source is not the scratch mount, so a bind that is
// wrong fails the mounts property alone. Undefined when the mounts are not an array, or when there is not exactly one such mount.
function scratchMountOf(inspect: unknown): Readonly<Record<string, unknown>> | undefined {
  const mounts = field(inspect, ["Mounts"]);
  if (!Array.isArray(mounts)) {
    return undefined;
  }
  const entries: readonly unknown[] = mounts;
  const others = entries.filter((mount) => !(isRecord(mount) && mount["Type"] === "bind"));
  const [only] = others;
  return others.length === 1 && isRecord(only) ? only : undefined;
}

// A path is clear when it is a string and none of its segments is a container-engine socket.
function pathIsClear(value: unknown): boolean {
  return typeof value === "string" && !value.split("/").some((segment) => HARDENING_PROFILE.socketNames.includes(segment));
}

// The sha256 digest after the "@" of a digest-pinned reference, or undefined when there is none.
export function digestOf(imageRef: string): string | undefined {
  const at = imageRef.lastIndexOf("@");
  return at < 0 ? undefined : imageRef.slice(at + 1);
}

// The properties a sandbox container is refused for before it starts (phase 9.5, wave 3, F): the CA tmpfs options and the
// channel mount options. A missing or mistyped field fails its check.
export const CHANNEL_PROPERTIES = Object.freeze(["ca-tmpfs-options", "channel-mount-options"] as const);
export type ChannelProperty = (typeof CHANNEL_PROPERTIES)[number];

// The channel checks run on the container as created, before the runtime's files are written and before it starts. Reports
// in the order of ChannelProperty; an empty list means the container conforms.
export function channelOptionFailures(inspect: unknown): readonly ChannelProperty[] {
  const failures: ChannelProperty[] = [];
  if (!caTmpfsOptionsSafe(inspect)) {
    failures.push("ca-tmpfs-options");
  }
  if (!channelMountOptionsSafe(inspect)) {
    failures.push("channel-mount-options");
  }
  return failures;
}

function caTmpfsOptionsSafe(inspect: unknown): boolean {
  const options = field(inspect, ["HostConfig", "Tmpfs", HARDENING_PROFILE.supervisorCaDestination]);
  if (typeof options !== "string") {
    return false;
  }
  const given = options.split(",");
  return SUPERVISOR_CA_TMPFS_OPTIONS.every((option) => given.includes(option));
}

// The channel mount must be read-write (its RW field is true) and carry each of CHANNEL_MOUNT_OPTIONS in its Options, which is what
// Podman reports. A read-only channel is refused here, before the runtime starts.
function channelMountOptionsSafe(inspect: unknown): boolean {
  const mounts = field(inspect, ["Mounts"]);
  if (!Array.isArray(mounts)) {
    return false;
  }
  const entries: readonly unknown[] = mounts;
  const channel = entries.filter((mount) => isRecord(mount) && mount["Destination"] === HARDENING_PROFILE.channelDestination);
  const [only] = channel;
  if (channel.length !== 1 || !isRecord(only)) {
    return false;
  }
  const options = only["Options"];
  if (!Array.isArray(options)) {
    return false;
  }
  const given: readonly unknown[] = options;
  return only["RW"] === true && CHANNEL_MOUNT_OPTIONS.every((option) => given.includes(option));
}

// True only when the value is an array holding exactly the expected arguments, in order.
function sameArgv(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual)) {
    return false;
  }
  const values: readonly unknown[] = actual;
  return values.length === expected.length && values.every((value, index) => value === expected[index]);
}
