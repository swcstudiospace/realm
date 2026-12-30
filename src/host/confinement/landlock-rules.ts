// Pure construction of the host-side Landlock ruleset for a designated (session-wide) Muse SSH
// session (design section 3, C2). Nothing here reads the filesystem or the environment: the caller
// probes the kernel Landlock ABI and passes canonical absolute paths (the root from selectionOf's
// realpath, the control socket from controlSocketPath). The native launcher in landlock-launch/
// applies the rendered rules and execs the agent under them, so every descendant inherits the
// restrictions, including children the agent spawns itself.
//
// The grant shape is deliberately narrow: read-write only on the bound project root, the
// session's private temporary directory (tmpDir, never the shared /tmp) and the devices
// /dev/null and /dev/tty (shell redirects to /dev/null must succeed, and the agent opens its
// controlling terminal O_RDWR from startup through teardown — a denial is fatal where ENXIO,
// no controlling terminal, is tolerated; no other device is writable); read-only on the system
// paths an agent binary needs, plus the Muse config directory; CONNECT (unix socket, Landlock
// ABI >= 9) only to the daemon control socket; REFER on the ancestors of those paths
// (traversal and cross-directory links into them), never read or write there; LIST (never
// READ_FILE) on exactly one anchor — the filesystem root — which the agent's Agent Definition
// filesystem source enumerates at startup; and FILE_RO (READ_FILE on exact files, never a
// directory) on the personal rules file (<home>/.claude/CLAUDE.md) and the other startup
// config sources the caller names under the closed home skill roots. RO on the /proc subtree
// (inside SYSTEM_READ_ONLY_PATHS) is there because the agent's MCP startup thread reads every
// pid's stat file and Landlock has no per-pid glob; a same-uid confined agent can therefore
// read other processes' proc files (stat, status, environ). The
// only write anywhere under stateDir is the muse-ssh active marker directory (see
// museSshActiveDir below), so the audit chain and the rest of daemon state stay
// writable only by processes outside the confined tree. If the writable root would swallow
// stateDir or the Muse config, the confinement cannot be honoured and the result is unavailable
// rather than a weaker ruleset.
//
// The write-deny variant (writeDenyRootRead, passed only by the muse-ssh ssh-session caller)
// replaces the per-path read-only sets with one read-only subtree on "/": READ_FILE | READ_DIR |
// EXECUTE everywhere (the native launcher's RO mapping), while WRITE stays exactly on the
// read-write set (workspace root, private temporary directory, /dev/null, /dev/tty, the
// agent state dir, the marker dir).
// System dirs, /proc, the install trees, the agent binary dir and the startup files need no
// per-path grants under this shape — each is already readable beneath RO / — so the builder
// drops every covered RO/FILE_RO/LIST entry at build time (the existing covered-drop logic,
// with "/" as the covering grant). The closed-set validations above still run unchanged:
// malformed startup/install shapes throw, and every overlap that would widen WRITE (the root
// or the agent state dir swallowing stateDir, the Muse config, the control socket or the
// binary dir) still reports unavailable; only the read-privacy refusals this model retires
// stop applying (a marker dir or install tree sitting beneath the RO / grant is covered, not
// a conflict — Landlock unions overlapping rules, so the RW subtree still writes).
// SECURITY POSTURE (user-approved design decision, 2026-12-15): the confined agent runs as
// the same uid, so under this model it can READ any file the user can read — including
// ~/.config/realm, daemon state under stateDir, and other processes' proc files (environ
// included). Confinement protects WRITES outside the read-write set only; it is not a
// read-discretion boundary. This ends the per-file grant rounds the narrow shape required.
//
// TERMINAL DEVICE (user-approved waiver, 2026-12-16; DEV grant added by the 2026-12-29
// gate fix): read-write on the exact /dev/tty device file, never the /dev directory and
// never a /dev/pts subtree — opening /dev/tty reaches the session's own pts slave through
// the kernel tty layer. The native launcher skips that one rule when the device cannot be
// opened (ENOENT/ENXIO) instead of exiting 97. The grant is the launcher's DEV kind:
// read-write plus LANDLOCK_ACCESS_FS_IOCTL_DEV on that exact file. The 2026-12-16 shape
// granted no ioctl anywhere, and on Landlock ABI >= 5 kernels that leaves the agent's
// terminal ioctls (TCGETS and friends, on a freshly opened /dev/tty) refused with EACCES;
// muse 1.5.5 then dies seconds after start with a fatal "Resource temporarily
// unavailable (os error 11)", so the designated session could not stay live at all
// (2026-12-29 gate diagnosis on the Texas kernel, ABI 8; bisection over the handled set
// isolates IOCTL_DEV handling as the trigger). The ioctl grant reaches no other device:
// /dev/null stays a plain RW grant, and an RW grant on /dev/tty itself still takes no
// ioctl (the launcher tests pin both). Keystroke injection is refused separately: the
// launcher's seccomp filter answers TIOCSTI and TIOCLINUX with EPERM on every descriptor,
// the ones inherited from the session included (Landlock never covered those), whatever
// dev.tty.legacy_tiocsti says. Residual risk: a confined agent can write arbitrary bytes
// (escape sequences included) to the user's terminal and issue its other terminal ioctls.
//
// Two caller-supplied agent directories extend the shape without widening it. agentBinDir is
// the directory holding the agent command the session will exec: agent installs live outside
// the system paths (the Muse install is ~/.local/bin), so without a grant there the confined
// exec itself dies with Landlock EACCES (the SPE-48298 exit-126 defect). It is granted
// read-only — the native launcher maps RO to READ_FILE | READ_DIR | EXECUTE, which is all an
// exec needs — and never writable, so a confined agent cannot replace the binary it or a
// later session runs. The launcher keeps its update bookkeeping inside that directory
// (.muse-release-info.json, .muse-update-checked-at); under a read-only grant those writes
// fail and the launcher proceeds on its cached release info — a degraded update check, not
// a failed session. agentStateDir is the agent's own per-user state directory
// (~/.local/share/muse: session index, runtime state), granted read-write because the agent
// writes there continuously through a session; it is the one deliberate writable grant
// outside the project root, and it is refused on any overlap with the daemon stateDir, the
// Muse config directory, the control socket or agentBinDir, each of which must keep its own
// stricter profile. museSshActiveDir is the one further writable grant under stateDir
// itself: exactly <stateDir>/hosts/muse-ssh-active, the directory holding the live
// presence markers (<pid>.json) the confined MCP process writes through the session.
// It is the only stateDir path ever granted write access, and only in that exact
// canonical shape — its ancestors (stateDir included) get REFER (traverse) only.
//
// installReadDirs adds the running realm install's own code subtrees (the compiled
// dist tree and its node_modules) as read-only grants: the confined agent spawns the
// realm MCP child under the same ruleset, and node loading that child's module graph
// dies with EACCES without them (confined-launcher probe: the load fails inside
// node_modules with dist alone granted, and succeeds with both). The caller derives
// the directories host-side from its own module realpath; the builder drops any
// entry already covered by a wider grant and refuses (unavailable) any entry that
// overlaps the state directory or covers the root, the Muse config directory, an
// agent directory or the control socket.
//
// Owner-granted additional directories (additionalDirs, Realm for AI Surfaces) extend the
// shape in the same spirit: each is one directory the owner granted this session, at the
// scope on the grant record — read-write joins the writable set, read-only the read-only
// set (under write-deny RO / already covers it), ancestors of both join REFER. They are the only caller-supplied paths in the rules,
// and they are held to the same standard as every built-in grant: any overlap with a
// protected path makes the whole ruleset unavailable rather than weaker.
//
// The CONNECT grant needs LANDLOCK_ACCESS_FS_RESOLVE_UNIX, which mainline Landlock has from
// ABI 9 (Linux 7.1). No network right ever covers unix sockets: the net bits are port rights,
// and bit 0x4 is UDP bind from ABI 10. On a host whose kernel cannot restrict unix-socket
// connect, the rules are built identically minus the CONNECT leg.
// The caller probes the right itself (the launcher's --probe-connect-unix mode) and passes
// the answer in as landlockConnectUnix; the leg is included only at ABI >= 9 with the probe
// reporting the right. In the reduced profile Landlock does not restrict unix-socket connect:
// a confined agent can reach the user's sockets (systemd-run --user, a container engine, the
// daemon socket), so the session is NOT a host boundary. The builder still reports it, with
// connect false; the caller (ssh-session) refuses it unless the policy sets
// allowUnrestrictedUnixSockets to true, and audits an accepted one (hostBoundary false).

import { isAbsolute, posix } from "node:path";
import { SchemaInvalidError, type DirectoryGrantScope } from "../../contract/validate.js";

// The filesystem/network rules for one confined session, as absolute paths. Each array is frozen.
export interface ConfinementRules {
  readonly readWrite: readonly string[];
  readonly readOnly: readonly string[];
  readonly connect: readonly string[];
  readonly refer: readonly string[];
  // Directory listing only (READ_DIR | EXECUTE in the launcher): never file contents.
  // Exactly the one Agent Definition enumeration anchor — see the header comment.
  readonly listOnly: readonly string[];
  // Single exact files granted READ_FILE only (the launcher's FILE_RO kind): never a
  // directory, never a subtree. The personal rules file and the caller's startup sources.
  readonly fileReadOnly: readonly string[];
  // Exact device files granted read-write plus device ioctl (the launcher's DEV kind):
  // exactly the session's controlling terminal, /dev/tty. See the TERMINAL DEVICE note
  // in the header: on ABI >= 5 kernels an RW grant alone leaves the agent's terminal
  // ioctls refused, and the agent dies at startup.
  readonly devices: readonly string[];
}

// Inputs to buildConfinementRules. landlockAbi is the highest Landlock ABI the host kernel reports
// (sys_landlock_create_ruleset with LANDLOCK_CREATE_RULESET_VERSION); unix-socket CONNECT needs
// ABI >= 9 and the right itself, which landlockConnectUnix carries (see its field comment).
// museConfigDir defaults to the .config/muse directory under home when omitted.
// agentBinDir (the directory of the agent command being spawned) and agentStateDir (the agent's
// per-user state directory) are optional: a caller that does not know them gets exactly the
// pre-agent grant set, and the ssh-session caller always supplies both.
export interface ConfinementInput {
  readonly root: string;
  readonly stateDir: string;
  readonly controlSocket: string;
  readonly home: string;
  // The session's private temporary directory, the only temporary space granted read-write.
  readonly tmpDir: string;
  readonly museConfigDir?: string;
  readonly agentBinDir?: string;
  readonly agentStateDir?: string;
  // Exactly <stateDir>/hosts/muse-ssh-active when supplied (validated in
  // buildConfinementRules); the one stateDir subtree granted read-write.
  readonly museSshActiveDir?: string;
  // Exact startup config files to grant read-only, enumerated by the caller from the closed
  // home-derived roots (STARTUP_SKILL_ROOTS plus the personal rules file). Every entry is
  // validated against those shapes in buildConfinementRules; anything else throws. Omitted
  // gets exactly the pre-FILE_RO grant set.
  readonly startupReadFiles?: readonly string[];
  // Host-derived read-only subtrees of the running realm install (the compiled dist
  // tree and its node_modules), so the confined realm MCP child can load its own
  // code. Entries already covered by a wider grant drop silently; an entry that
  // overlaps stateDir or covers the root, the Muse config directory, an agent
  // directory or the control socket reports unavailable. Omitted gets exactly the
  // pre-install grant set.
  readonly installReadDirs?: readonly string[];
  // Write-deny model (muse-ssh host only; ssh-session passes true): one read-only subtree on
  // "/" replaces every per-path read grant, while writes stay on the read-write set. Covered
  // read-only, FILE_RO and LIST entries drop at build time; all closed-set validations still
  // run. Omitted/false gets exactly the narrow per-path grant set described above.
  readonly writeDenyRootRead?: boolean;
  readonly landlockAbi: number;
  // The caller's probe of the unix CONNECT right itself (the launcher's
  // --probe-connect-unix mode): true only when a ruleset carrying
  // LANDLOCK_ACCESS_FS_RESOLVE_UNIX can actually be created on the running kernel.
  // Consulted only when landlockAbi >= LANDLOCK_ABI_UNIX_CONNECT_MIN — below that the leg
  // is dropped on the ABI alone — and there an absent or false value drops the leg
  // (connect: false on the result): the right is never inferred from the ABI number.
  readonly landlockConnectUnix?: boolean;
  // Owner-granted additional directories (Realm for AI Surfaces): each was granted to this
  // session by the owner (realm grant-dir add), resolved to the session's effective grants
  // by the caller (src/core/directory-grants.ts) and re-pinned there, so a path here is the
  // directory that was granted, not a directory that later took its place. A read-write
  // grant joins readWrite, a read-only grant joins readOnly, and every grant's ancestors
  // join refer. A grant inside the root adds no line (the root's own grant covers it). A
  // grant that contains the root, or that overlaps a protected path — the state directory,
  // the Muse config directory, the control socket, the agent bin/state directories or the
  // muse-ssh active marker directory — makes the rules unavailable, so the session does
  // not launch: a grant can widen a session, never unprotect what confines it.
  readonly additionalDirs?: readonly { readonly path: string; readonly scope: DirectoryGrantScope }[];
}

// Whether confinement can be applied on this host, and with which rules. Unavailable is a
// fail-closed outcome: the caller must not launch the agent unconfined. An available result
// also surfaces the probed landlockAbi and whether the unix CONNECT leg is active (connect),
// so a reduced profile — a kernel without the CONNECT right — is visible to every reader of
// the result.
export type ConfinementAvailability =
  | {
      readonly available: true;
      readonly rules: ConfinementRules;
      readonly landlockAbi: number;
      readonly connect: boolean;
    }
  | { readonly available: false; readonly reason: string };

// The first Landlock ABI that can restrict unix-socket CONNECT by path
// (LANDLOCK_ACCESS_FS_RESOLVE_UNIX, kernel 7.1).
export const LANDLOCK_ABI_UNIX_CONNECT_MIN = 9;

// System paths a confined agent binary reads and executes. Missing entries are skipped by the
// launcher; a present one is never writable. "/proc" rides the same list: RO on the procfs
// subtree is the only Landlock shape that reaches dynamic pid entries (see the header note),
// and the launcher's missing-path skip is the host-side stat check for a host without procfs.
const SYSTEM_READ_ONLY_PATHS: readonly string[] = Object.freeze([
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/etc",
  "/opt",
  "/proc",
]);

// The closed set of home-relative skill roots whose <name>/SKILL.md files are startup config
// sources (posix segments under home). The last entry is the one plugin skill tree outside the
// usual roots that the agent loads at startup. Anything outside these roots plus the personal
// rules file (<home>/.claude/CLAUDE.md) is never a startup read source.
export const STARTUP_SKILL_ROOTS: readonly string[] = Object.freeze([
  ".claude/skills",
  ".agents/skills",
  "agent-skills",
  ".codex/skills",
  "src/repos/gsd-pstack/omp-plugin/skills",
]);

// True when a normalized absolute path is exactly a startup config source under the normalized
// home: the personal rules file, or <root>/<one segment>/SKILL.md for a closed skill root.
// Sibling files (secrets included) under the same directories never match.
function isStartupReadSource(home: string, path: string): boolean {
  if (path === posix.join(home, ".claude", "CLAUDE.md")) {
    return true;
  }
  for (const root of STARTUP_SKILL_ROOTS) {
    const base = posix.join(home, root);
    if (!path.startsWith(`${base}/`)) {
      continue;
    }
    const rest = path.slice(base.length + 1).split("/");
    if (rest.length === 2 && rest[0] !== "" && rest[1] === "SKILL.md") {
      return true;
    }
  }
  return false;
}

// The writable devices: shell redirects to /dev/null must succeed, and the agent opens its
// controlling terminal (/dev/tty) O_RDWR throughout the session. No other device is
// writable. Both are non-directories, so the launcher gives them file-only rights.
// (Same precedent as the openshell sandbox profile's SANDBOX_WRITABLE_DEVICE_PATHS.)
const WRITABLE_DEVICE_PATHS: readonly string[] = Object.freeze(["/dev/null", "/dev/tty"]);

// The one writable device that renders as a DEV rule (read-write plus device ioctl)
// instead of RW: the controlling terminal. /dev/null needs no ioctl and stays RW.
const TERMINAL_DEVICE_PATH = "/dev/tty";

// Validates and normalizes one absolute path input. Newlines and NUL are rejected because the
// rules file is line-based: a path containing one would inject extra rules.
function normalizeAbsolutePath(value: string, field: string): string {
  if (value === "" || value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new SchemaInvalidError(`${field} must be a non-empty path without control characters`);
  }
  if (!isAbsolute(value)) {
    throw new SchemaInvalidError(`${field} must be an absolute path: ${value}`);
  }
  const normalized = posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

// True when child is parent itself or sits beneath it. Both inputs are normalized absolute paths.
function isWithinOrEqual(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

// Every ancestor directory of a normalized absolute path, top-down, ending at the parent.
function ancestorDirs(path: string): readonly string[] {
  const segments = path.split("/").filter((segment) => segment !== "");
  const ancestors: string[] = ["/"];
  let current = "";
  for (const segment of segments.slice(0, -1)) {
    current = `${current}/${segment}`;
    ancestors.push(current);
  }
  return ancestors;
}

function freezeDeduped(paths: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(paths)]);
}

// Builds the confinement rules for one designated session, or reports why confinement is
// unavailable on this host. Malformed inputs (relative paths, control characters, a bogus ABI)
// throw SchemaInvalidError; a host or layout that cannot honour the rules returns unavailable.
export function buildConfinementRules(input: ConfinementInput): ConfinementAvailability {
  const root = normalizeAbsolutePath(input.root, "root");
  const stateDir = normalizeAbsolutePath(input.stateDir, "stateDir");
  const controlSocket = normalizeAbsolutePath(input.controlSocket, "controlSocket");
  const home = normalizeAbsolutePath(input.home, "home");
  const tmpDir = normalizeAbsolutePath(input.tmpDir, "tmpDir");
  const museConfigDir = normalizeAbsolutePath(
    input.museConfigDir ?? posix.join(home, ".config", "muse"),
    "museConfigDir",
  );
  const agentBinDir =
    input.agentBinDir === undefined ? undefined : normalizeAbsolutePath(input.agentBinDir, "agentBinDir");
  const agentStateDir =
    input.agentStateDir === undefined ? undefined : normalizeAbsolutePath(input.agentStateDir, "agentStateDir");
  const museSshActiveDir =
    input.museSshActiveDir === undefined ? undefined : normalizeAbsolutePath(input.museSshActiveDir, "museSshActiveDir");
  // The marker directory is not a caller-chosen grant: it must be exactly the canonical
  // <stateDir>/hosts/muse-ssh-active (the presence module's dir for a muse-ssh session),
  // so no caller can widen stateDir write access by naming a sibling or the stateDir
  // itself. A wrong shape is a malformed input, refused like a relative path.
  if (museSshActiveDir !== undefined && museSshActiveDir !== posix.join(stateDir, "hosts", "muse-ssh-active")) {
    throw new SchemaInvalidError("museSshActiveDir must be exactly <stateDir>/hosts/muse-ssh-active");
  }
  if (!Number.isInteger(input.landlockAbi) || !(input.landlockAbi >= 0)) {
    throw new SchemaInvalidError("landlockAbi must be a non-negative integer");
  }
  const writeDenyRootRead = input.writeDenyRootRead === true;
  // Startup files are never caller-named arbitrary paths: each must match a closed
  // home-derived shape (the personal rules file, or <closed skill root>/<name>/SKILL.md).
  // A sibling secret, a deeper or shallower SKILL.md, or a path outside home is malformed.
  const startupSources = (input.startupReadFiles ?? []).map((value) =>
    normalizeAbsolutePath(value, "startupReadFiles"),
  );
  for (const source of startupSources) {
    if (!isStartupReadSource(home, source)) {
      throw new SchemaInvalidError(
        `startupReadFiles entry is not a closed home-derived startup source: ${source}`,
      );
    }
  }
  if (startupSources.some((source) => isWithinOrEqual(stateDir, source))) {
    return {
      available: false,
      reason: "a startup read source sits inside the state directory; daemon state cannot be readable there",
    };
  }
  // Install read directories are host-derived subtrees (the compiled dist tree and
  // its node_modules), never a caller-chosen widening: each must be a clean absolute
  // path, an entry already covered by a wider grant drops (the wider grant wins,
  // exactly like a covered startup source), and any other overlap with the protected
  // layout below reports unavailable rather than a weaker ruleset.
  const installDirs = freezeDeduped(
    (input.installReadDirs ?? []).map((value) => normalizeAbsolutePath(value, "installReadDirs")),
  );
  const installCoveringGrants = [
    // Under the write-deny model RO / covers every install tree, so each entry drops below
    // instead of reporting unavailable for sitting beneath a read-only grant.
    ...(writeDenyRootRead ? ["/"] : []),
    root,
    ...SYSTEM_READ_ONLY_PATHS,
    museConfigDir,
    ...(agentBinDir === undefined ? [] : [agentBinDir]),
    ...(agentStateDir === undefined ? [] : [agentStateDir]),
    ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
  ];
  const keptInstallDirs = installDirs.filter(
    (entry) => !installCoveringGrants.some((grant) => isWithinOrEqual(grant, entry)),
  );
  for (const entry of keptInstallDirs) {
    if (isWithinOrEqual(entry, stateDir) || isWithinOrEqual(stateDir, entry)) {
      return {
        available: false,
        reason: "a realm install read directory overlaps the state directory; daemon state cannot stay unreadable there",
      };
    }
    if (isWithinOrEqual(entry, root)) {
      return {
        available: false,
        reason: "a realm install read directory covers the writable root; refusing a wider read-only grant there",
      };
    }
    if (isWithinOrEqual(entry, museConfigDir)) {
      return {
        available: false,
        reason: "a realm install read directory covers the Muse config directory; refusing a wider grant there",
      };
    }
    if (agentBinDir !== undefined && isWithinOrEqual(entry, agentBinDir)) {
      return {
        available: false,
        reason: "a realm install read directory covers the agent binary directory; refusing a wider grant there",
      };
    }
    if (agentStateDir !== undefined && isWithinOrEqual(entry, agentStateDir)) {
      return {
        available: false,
        reason: "a realm install read directory covers the agent state directory; refusing a wider grant there",
      };
    }
    if (isWithinOrEqual(entry, controlSocket)) {
      return {
        available: false,
        reason: "the control socket is inside a realm install read directory; refusing filesystem read to it",
      };
    }
  }
  if (input.landlockConnectUnix !== undefined && typeof input.landlockConnectUnix !== "boolean") {
    throw new SchemaInvalidError("landlockConnectUnix must be a boolean when supplied");
  }
  const additionalDirs = (input.additionalDirs ?? []).map((grant, index) => {
    // The scope arrives typed, but the rules are built from values a caller assembled;
    // the widened local keeps the runtime check a real one.
    const scope: string = grant.scope;
    if (scope !== "read-only" && scope !== "read-write") {
      throw new SchemaInvalidError(`additionalDirs[${String(index)}].scope must be read-only or read-write`);
    }
    return { path: normalizeAbsolutePath(grant.path, `additionalDirs[${String(index)}].path`), scope: grant.scope };
  });
  // The CONNECT leg needs both the ABI and the right itself: below
  // LANDLOCK_ABI_UNIX_CONNECT_MIN the leg is dropped on the ABI alone, and at or above it
  // the leg is dropped unless the caller's probe reports the right (landlockConnectUnix).
  // Either way the rules below are built without the CONNECT leg (connect: false on the
  // result) and every other grant is unchanged.
  const connect = input.landlockAbi >= LANDLOCK_ABI_UNIX_CONNECT_MIN && input.landlockConnectUnix === true;
  if (isWithinOrEqual(root, stateDir) || isWithinOrEqual(stateDir, root)) {
    return {
      available: false,
      reason: "the state directory overlaps the writable root; daemon state cannot stay unwritable",
    };
  }
  if (isWithinOrEqual(root, museConfigDir) || isWithinOrEqual(museConfigDir, root)) {
    return {
      available: false,
      reason: "the Muse config directory overlaps the writable root; it cannot stay read-only",
    };
  }
  if (isWithinOrEqual(root, controlSocket)) {
    return {
      available: false,
      reason: "the control socket is inside the writable root; refusing filesystem write to it",
    };
  }
  if (
    [stateDir, museConfigDir].some((path) => isWithinOrEqual(tmpDir, path) || isWithinOrEqual(path, tmpDir)) ||
    isWithinOrEqual(tmpDir, controlSocket)
  ) {
    return {
      available: false,
      reason: "the private temporary directory overlaps a protected path; refusing filesystem write there",
    };
  }
  if (agentBinDir !== undefined) {
    if (isWithinOrEqual(root, agentBinDir) || isWithinOrEqual(agentBinDir, root)) {
      return {
        available: false,
        reason: "the agent binary directory overlaps the writable root; it cannot stay read-only",
      };
    }
    if (isWithinOrEqual(stateDir, agentBinDir) || isWithinOrEqual(agentBinDir, stateDir)) {
      return {
        available: false,
        reason: "the agent binary directory overlaps the state directory; daemon state cannot stay unwritable",
      };
    }
  }
  if (agentStateDir !== undefined) {
    if (isWithinOrEqual(agentStateDir, stateDir) || isWithinOrEqual(stateDir, agentStateDir)) {
      return {
        available: false,
        reason: "the agent state directory overlaps the daemon state directory; daemon state cannot stay unwritable",
      };
    }
    if (isWithinOrEqual(agentStateDir, museConfigDir) || isWithinOrEqual(museConfigDir, agentStateDir)) {
      return {
        available: false,
        reason: "the agent state directory overlaps the Muse config directory; it cannot stay read-only",
      };
    }
    if (isWithinOrEqual(agentStateDir, controlSocket)) {
      return {
        available: false,
        reason: "the control socket is inside the agent state directory; refusing filesystem write to it",
      };
    }
    if (
      agentBinDir !== undefined &&
      (isWithinOrEqual(agentStateDir, agentBinDir) || isWithinOrEqual(agentBinDir, agentStateDir))
    ) {
      return {
        available: false,
        reason: "the agent state directory overlaps the agent binary directory; it cannot stay read-only",
      };
    }
  }
  if (museSshActiveDir !== undefined) {
    if (isWithinOrEqual(root, museSshActiveDir) || isWithinOrEqual(museSshActiveDir, root)) {
      return {
        available: false,
        reason: "the muse-ssh active marker directory overlaps the writable root; daemon state cannot stay unwritable",
      };
    }
    // Under the write-deny model RO / covers the marker dir by design and the read-write
    // union still grants the write there, so a read-only overlap refuses only outside it.
    const readOnlyOverlaps = (writeDenyRootRead
      ? []
      : [
          ...SYSTEM_READ_ONLY_PATHS,
          museConfigDir,
          ...(agentBinDir === undefined ? [] : [agentBinDir]),
          ...keptInstallDirs,
        ]
    ).some(
      (readOnly) =>
        isWithinOrEqual(readOnly, museSshActiveDir) || isWithinOrEqual(museSshActiveDir, readOnly),
    );
    if (readOnlyOverlaps) {
      return {
        available: false,
        reason: "the muse-ssh active marker directory overlaps a read-only grant; it must stay the only writable stateDir subtree",
      };
    }
    if (
      agentStateDir !== undefined &&
      (isWithinOrEqual(agentStateDir, museSshActiveDir) || isWithinOrEqual(museSshActiveDir, agentStateDir))
    ) {
      return {
        available: false,
        reason: "the muse-ssh active marker directory overlaps the agent state directory; daemon state cannot stay unwritable",
      };
    }
    if (isWithinOrEqual(museSshActiveDir, controlSocket)) {
      return {
        available: false,
        reason: "the control socket is inside the muse-ssh active marker directory; refusing filesystem write to it",
      };
    }
  }
  // The granted directories, judged against everything the ruleset must keep protected.
  // A grant that contains the root would swallow the root's own profile; a grant that
  // overlaps a protected path would unprotect it. Both are unavailable, never a weaker
  // ruleset. A grant inside the root is covered by the root's grant and adds no line.
  const grantProtected: readonly (readonly [string, string])[] = [
    [stateDir, "the state directory"],
    [museConfigDir, "the Muse config directory"],
    ...(agentBinDir === undefined ? [] : [[agentBinDir, "the agent binary directory"] as const]),
    ...(agentStateDir === undefined ? [] : [[agentStateDir, "the agent state directory"] as const]),
    ...(museSshActiveDir === undefined ? [] : [[museSshActiveDir, "the muse-ssh active marker directory"] as const]),
  ];
  for (const grant of additionalDirs) {
    if (isWithinOrEqual(grant.path, root) && grant.path !== root) {
      return {
        available: false,
        reason: `a granted directory contains the writable root (${grant.path}); refusing to widen the root's profile`,
      };
    }
    if (isWithinOrEqual(grant.path, controlSocket)) {
      return {
        available: false,
        reason: `a granted directory contains the control socket (${grant.path}); refusing filesystem access to it`,
      };
    }
    for (const [protectedPath, label] of grantProtected) {
      if (isWithinOrEqual(grant.path, protectedPath) || isWithinOrEqual(protectedPath, grant.path)) {
        return {
          available: false,
          reason: `a granted directory overlaps ${label} (${grant.path}); the session does not launch`,
        };
      }
    }
  }
  const grantsOutsideRoot = additionalDirs.filter((grant) => !isWithinOrEqual(root, grant.path));
  // Overlapping grants compose to the narrower scope: a grant at or inside a read-only one is
  // read-only, so no arrangement of grants widens past the narrowest grant that covers a path.
  const effectiveGrantScope = (grant: { readonly path: string; readonly scope: DirectoryGrantScope }): DirectoryGrantScope =>
    additionalDirs.some(
      (other) => isWithinOrEqual(other.path, grant.path) && other.scope === "read-only",
    )
      ? "read-only"
      : grant.scope;
  const grantedReadWrite = grantsOutsideRoot.filter((grant) => effectiveGrantScope(grant) === "read-write").map((grant) => grant.path);
  const grantedReadOnly = grantsOutsideRoot.filter((grant) => effectiveGrantScope(grant) === "read-only").map((grant) => grant.path);
  // Write-deny keeps no read-only line for realm's own code or the startup sources, so a
  // read-write grant is held off them here: it must not make the confined agent's realm
  // child, its private temporary directory or its startup rules writable.
  for (const path of grantedReadWrite) {
    if (
      [...installDirs, tmpDir].some((kept) => isWithinOrEqual(path, kept) || isWithinOrEqual(kept, path)) ||
      startupSources.some((source) => isWithinOrEqual(path, source))
    ) {
      return {
        available: false,
        reason: `a read-write granted directory overlaps realm's install, temporary or startup paths (${path}); the session does not launch`,
      };
    }
  }
  const readWriteGrants = freezeDeduped([
    root,
    tmpDir,
    ...WRITABLE_DEVICE_PATHS.filter((path) => path !== TERMINAL_DEVICE_PATH),
    ...(agentStateDir === undefined ? [] : [agentStateDir]),
    ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
    ...grantedReadWrite,
  ]);
  // The shared temporary directory holds other sessions' and users' files (sockets included):
  // no grant may be it or contain it.
  if (readWriteGrants.some((grant) => isWithinOrEqual(grant, "/tmp"))) {
    return {
      available: false,
      reason: "a writable grant covers the shared /tmp; only the private temporary directory beneath it may be writable",
    };
  }
  // Write-deny: the single RO / subtree carries every read; the per-path read-only sets
  // (system dirs, /proc, Muse config, agent binary dir, install trees) are covered by it
  // and drop here. Writes are unaffected — they live only on readWriteGrants above.
  const readOnlyGrants = writeDenyRootRead
    ? freezeDeduped(["/"])
    : freezeDeduped([
        ...SYSTEM_READ_ONLY_PATHS,
        museConfigDir,
        ...(agentBinDir === undefined ? [] : [agentBinDir]),
        ...keptInstallDirs,
        ...grantedReadOnly,
      ]);
  // A startup source already covered by the writable root, another deliberate writable
  // grant, or a read-only subtree needs no FILE_RO line: the wider grant wins (the
  // workspace read-write grant first), and a restated exact-file grant would add nothing.
  // The temporary directory and device grants do not suppress FILE_RO lines.
  const coveringGrants = [
    root,
    ...(agentStateDir === undefined ? [] : [agentStateDir]),
    ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
    ...grantedReadWrite,
    ...readOnlyGrants,
  ];
  // The personal rules file is an exact file under home, outside every other grant (home
  // itself is never granted), so the narrow shape needs its own file-only grant; a missing
  // file is tolerated by the launcher.
  const fileGrants = freezeDeduped(
    [posix.join(home, ".claude", "CLAUDE.md"), ...startupSources].filter(
      (source) => !coveringGrants.some((grant) => isWithinOrEqual(grant, source)),
    ),
  );
  const rules: ConfinementRules = {
    readWrite: readWriteGrants,
    readOnly: readOnlyGrants,
    connect: connect ? Object.freeze([controlSocket]) : Object.freeze([]),
    refer: freezeDeduped([
      ...ancestorDirs(root),
      ...WRITABLE_DEVICE_PATHS.flatMap((p) => ancestorDirs(p)),
      ...ancestorDirs(tmpDir),
      ...ancestorDirs(museConfigDir),
      ...ancestorDirs(controlSocket),
      ...(agentBinDir === undefined ? [] : ancestorDirs(agentBinDir)),
      ...(agentStateDir === undefined ? [] : ancestorDirs(agentStateDir)),
      ...(museSshActiveDir === undefined ? [] : ancestorDirs(museSshActiveDir)),
      ...keptInstallDirs.flatMap((entry) => ancestorDirs(entry)),
      // Traversal to each exact file: REFER (EXECUTE) on its ancestors, never read.
      ...fileGrants.flatMap((source) => ancestorDirs(source)),
      ...additionalDirs.flatMap((grant) => ancestorDirs(grant.path)),
    ]),
    // LIST is neither a read nor a write grant — it exposes directory names, never file
    // contents — so the anchor deliberately takes no part in the overlap refusals above:
    // "/" ancestors every path by construction and cannot swallow any protected subtree.
    // Under write-deny RO / already grants the listing.
    listOnly: writeDenyRootRead ? Object.freeze([]) : Object.freeze(["/"]),
    fileReadOnly: fileGrants,
    devices: Object.freeze([TERMINAL_DEVICE_PATH]),
  };
  return { available: true, rules, landlockAbi: input.landlockAbi, connect };
}

// Renders rules in the line format the native launcher reads: one "KIND absolute-path" line per
// grant, kinds RW, RO, REFER, LIST, FILE_RO, CONNECT and DEV, each line newline-terminated.
export function renderConfinementRulesFile(rules: ConfinementRules): string {
  const lines: string[] = [];
  for (const path of rules.readWrite) {
    lines.push(`RW ${path}`);
  }
  for (const path of rules.devices) {
    lines.push(`DEV ${path}`);
  }
  for (const path of rules.readOnly) {
    lines.push(`RO ${path}`);
  }
  for (const path of rules.refer) {
    lines.push(`REFER ${path}`);
  }
  for (const path of rules.listOnly) {
    lines.push(`LIST ${path}`);
  }
  for (const path of rules.fileReadOnly) {
    lines.push(`FILE_RO ${path}`);
  }
  for (const path of rules.connect) {
    lines.push(`CONNECT ${path}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
