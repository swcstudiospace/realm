// Pure construction of the host-side Landlock ruleset for a designated (session-wide) Muse SSH
// session (design section 3, C2). Nothing here reads the filesystem or the environment: the caller
// probes the kernel Landlock ABI and passes canonical absolute paths (the root from selectionOf's
// realpath, the control socket from controlSocketPath). The native launcher in landlock-launch/
// applies the rendered rules and execs the agent under them, so every descendant inherits the
// restrictions, including children the agent spawns itself.
//
// The grant shape is deliberately narrow: read-write only on the bound project root, /tmp and
// /dev/null (the one writable device in the narrow shape: shell redirects to it must succeed; no
// other device is writable there — the controlling-terminal device /dev/tty joins the read-write
// set only under the muse-ssh-only grantTerminalDevice input, see the TERMINAL DEVICE note
// below); read-only on the system paths an agent binary needs, plus the Muse config
// directory; LIST (READ_DIR only, never READ_FILE) on "/" and the parent of the Muse config
// directory — the agent's Agent Definition source opens both anchors as O_RDONLY directories,
// and EACCES there is fatal to it where an absent directory (ENOENT) is skipped; FILE_RO
// (READ_FILE only, on exact files, never a subtree) on the agent's startup config sources
// under home — its personal rules file and the SKILL.md files under the closed home skill
// roots — because EACCES reading any of them is fatal at startup while every other denied
// startup probe (sys paths, devices, benign paths) is continued past; RO on the
// /proc subtree (inside SYSTEM_READ_ONLY_PATHS) because the agent's MCP startup
// thread enumerates every pid's stat file there and the first EACCES is fatal at
// mcp_startup (full-syscall trace: ~969 denied opens confined, all succeeding
// unconfined; Landlock has no per-pid glob and a future pid can never be named by
// an exact FILE_RO grant, so the subtree is the only shape that reaches dynamic
// pid entries) — disclose: a same-uid confined agent can read other processes'
// proc files (stat, status, environ); EXECUTE and READ_DIR on the subtree add
// nothing, REFER / and LIST / already grant them beneath /, so READ_FILE is the
// only exercised right; CONNECT
// (unix socket, Landlock ABI >= 5) only to the daemon control socket;
// REFER on the ancestors of
// those paths (traversal and cross-directory links into them), never read or write there. The
// only write anywhere under stateDir is the muse-ssh active marker directory (see
// museSshActiveDir below), so the audit chain and the rest of daemon state stay
// writable only by processes outside the confined tree. If the writable root would swallow
// stateDir or the Muse config, the confinement cannot be honoured and the result is unavailable
// rather than a weaker ruleset.
//
// The write-deny variant (writeDenyRootRead, passed only by the muse-ssh ssh-session caller)
// replaces the per-path read-only sets with one read-only subtree on "/": READ_FILE | READ_DIR |
// EXECUTE everywhere (the native launcher's RO mapping), while WRITE stays exactly on the
// read-write set (workspace root, /tmp, /dev/null, /dev/tty when grantTerminalDevice is set,
// the agent state dir, the marker dir).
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
// TERMINAL DEVICE (user-approved waiver, 2026-12-16): grantTerminalDevice (passed only by the
// muse-ssh ssh-session caller) adds read-write on the exact /dev/tty device file. Confined, the
// agent opens its controlling terminal RDWR at teardown; without this grant Landlock answers
// EACCES and the session crashes (exit 1), where the unconfined open answers ENXIO (no
// controlling terminal) and is tolerated — a confined full-syscall trace showed the six
// /dev/tty EACCES denials as the only confined-only denials. The exact device path is the whole
// grant: never the /dev directory and never a /dev/pts subtree — opening /dev/tty reaches the
// session's own pts slave through the kernel tty layer, and a PTY launcher probe proved the
// confined write lands on the terminal with no pts grant. The grant is optional at launch
// time: the native launcher skips the /dev/tty rule when the device cannot be opened
// (ENOENT/ENXIO, e.g. a launch with no controlling terminal) instead of exiting 97, so a host
// without a terminal device still launches and the confined open then answers ENXIO. Disclose
// the residual risk: a confined same-uid agent granted RW /dev/tty can write arbitrary bytes
// (escape sequences included) to the user's terminal — the accepted cost of this waiver; the
// grant still names only the session's own controlling terminal, reached through /dev/tty.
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
// On a host whose kernel reports Landlock ABI < 5 the CONNECT grant cannot exist (the right
// itself arrived with ABI 5), so the rules are built identically minus the CONNECT leg — the
// owner-ruled adaptation for ABI 4 hosts (P-SPE-26, 2026-12-15). That reduction is never
// silent: the available result carries the probed landlockAbi and whether CONNECT confinement
// is active (connect), and the caller records both in the session's admission audit line.

import { isAbsolute, posix } from "node:path";
import { SchemaInvalidError } from "../../contract/validate.js";

// The filesystem/network rules for one confined session, as absolute paths. Each array is frozen.
export interface ConfinementRules {
  readonly readWrite: readonly string[];
  readonly readOnly: readonly string[];
  // Directories the confined agent may list (READ_DIR) but never read files from: exactly "/"
  // and the parent of museConfigDir (the Agent Definition anchor directories).
  readonly listOnly: readonly string[];
  // Exact files the confined agent may read (READ_FILE only, never a subtree): the startup
  // config sources enumerated by the caller under the closed home-derived shapes (see
  // STARTUP_SKILL_ROOTS and isStartupReadSource). Sibling files under the same directories
  // stay denied.
  readonly readFiles: readonly string[];
  readonly connect: readonly string[];
  readonly refer: readonly string[];
}

// Inputs to buildConfinementRules. landlockAbi is the highest Landlock ABI the host kernel reports
// (sys_landlock_create_ruleset with LANDLOCK_CREATE_RULESET_VERSION); unix-socket CONNECT needs
// ABI >= 5. museConfigDir defaults to the .config/muse directory under home when omitted.
// agentBinDir (the directory of the agent command being spawned) and agentStateDir (the agent's
// per-user state directory) are optional: a caller that does not know them gets exactly the
// pre-agent grant set, and the ssh-session caller always supplies both.
export interface ConfinementInput {
  readonly root: string;
  readonly stateDir: string;
  readonly controlSocket: string;
  readonly home: string;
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
  // Terminal device grant (muse-ssh host only; ssh-session passes true): read-write on the
  // exact /dev/tty device file beside /dev/null, so the confined agent's teardown open of
  // its controlling terminal answers ENXIO (tolerated) instead of Landlock EACCES (fatal).
  // Omitted/false gets exactly the pre-terminal read-write set; the narrow shape never
  // grants a terminal device. See the TERMINAL DEVICE note in the header.
  readonly grantTerminalDevice?: boolean;
  readonly landlockAbi: number;
}

// Whether confinement can be applied on this host, and with which rules. Unavailable is a
// fail-closed outcome: the caller must not launch the agent unconfined. An available result
// also surfaces the probed landlockAbi and whether the unix CONNECT leg is active (connect),
// so a reduced profile on an ABI < 5 host is visible to every reader of the result.
export type ConfinementAvailability =
  | {
      readonly available: true;
      readonly rules: ConfinementRules;
      readonly landlockAbi: number;
      readonly connect: boolean;
    }
  | { readonly available: false; readonly reason: string };

// The first Landlock ABI with unix-socket CONNECT (kernel 6.10).
export const LANDLOCK_ABI_UNIX_CONNECT_MIN = 5;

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

// The one writable device: shell redirects to /dev/null must succeed. No other device is writable.
// (Same precedent as the openshell sandbox profile's SANDBOX_WRITABLE_DEVICE_PATHS.)
const WRITABLE_DEVICE_PATHS: readonly string[] = Object.freeze(["/dev/null"]);

// The controlling-terminal device, granted read-write only under grantTerminalDevice
// (muse-ssh only): the confined agent opens /dev/tty RDWR at teardown, and Landlock EACCES
// there is fatal where ENXIO (no controlling terminal) is tolerated. Exact path only — never
// the /dev directory and never a /dev/pts subtree (see the header TERMINAL DEVICE note).
const TERMINAL_DEVICE_PATH: string = "/dev/tty";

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
  const grantTerminalDevice = input.grantTerminalDevice === true;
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
  // ABI < LANDLOCK_ABI_UNIX_CONNECT_MIN: the rules below are built without the CONNECT leg
  // (connect: false on the result); every other grant is unchanged.
  const connect = input.landlockAbi >= LANDLOCK_ABI_UNIX_CONNECT_MIN;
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
  const readWriteGrants = freezeDeduped([
    root,
    "/tmp",
    ...WRITABLE_DEVICE_PATHS,
    ...(grantTerminalDevice ? [TERMINAL_DEVICE_PATH] : []),
    ...(agentStateDir === undefined ? [] : [agentStateDir]),
    ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
  ]);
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
      ]);
  // A startup source already covered by the writable root, another deliberate writable
  // grant, or a read-only subtree needs no FILE_RO line: the wider grant wins (the
  // workspace read-write grant first), and a restated exact-file grant would add nothing.
  // The blanket /tmp and /dev/null grants do not suppress FILE_RO lines.
  const coveringGrants = [
    root,
    ...(agentStateDir === undefined ? [] : [agentStateDir]),
    ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
    ...readOnlyGrants,
  ];
  const readFileGrants = freezeDeduped(
    startupSources.filter((source) => !coveringGrants.some((grant) => isWithinOrEqual(grant, source))),
  );
  const rules: ConfinementRules = {
    readWrite: readWriteGrants,
    readOnly: readOnlyGrants,
    // LIST anchors derived from the normalized museConfigDir, never caller-named: "/" (the
    // system-config probe anchor) and its parent. READ_DIR only, so file contents under either
    // anchor stay denied unless a grant above names them. Under write-deny RO / already grants
    // READ_DIR everywhere, so both anchors are covered and drop.
    listOnly: writeDenyRootRead ? Object.freeze([]) : freezeDeduped(["/", posix.dirname(museConfigDir)]),
    readFiles: readFileGrants,
    connect: connect ? Object.freeze([controlSocket]) : Object.freeze([]),
    refer: freezeDeduped([
      ...ancestorDirs(root),
      ...WRITABLE_DEVICE_PATHS.flatMap((p) => ancestorDirs(p)),
      ...(grantTerminalDevice ? ancestorDirs(TERMINAL_DEVICE_PATH) : []),
      ...ancestorDirs(museConfigDir),
      ...ancestorDirs(controlSocket),
      ...(agentBinDir === undefined ? [] : ancestorDirs(agentBinDir)),
      ...(agentStateDir === undefined ? [] : ancestorDirs(agentStateDir)),
      ...(museSshActiveDir === undefined ? [] : ancestorDirs(museSshActiveDir)),
      ...keptInstallDirs.flatMap((entry) => ancestorDirs(entry)),
      // Traversal to each exact startup file: REFER (EXECUTE) on its ancestors, never read.
      ...readFileGrants.flatMap((source) => ancestorDirs(source)),
    ]),
  };
  return { available: true, rules, landlockAbi: input.landlockAbi, connect };
}

// Renders rules in the line format the native launcher reads: one "KIND absolute-path" line per
// grant, kinds RW, RO, FILE_RO, LIST, REFER and CONNECT, each line newline-terminated.
export function renderConfinementRulesFile(rules: ConfinementRules): string {
  const lines: string[] = [];
  for (const path of rules.readWrite) {
    lines.push(`RW ${path}`);
  }
  for (const path of rules.readOnly) {
    lines.push(`RO ${path}`);
  }
  for (const path of rules.readFiles) {
    lines.push(`FILE_RO ${path}`);
  }
  for (const path of rules.listOnly) {
    lines.push(`LIST ${path}`);
  }
  for (const path of rules.refer) {
    lines.push(`REFER ${path}`);
  }
  for (const path of rules.connect) {
    lines.push(`CONNECT ${path}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}