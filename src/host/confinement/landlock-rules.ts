// Pure construction of the host-side Landlock ruleset for a designated (session-wide) Muse SSH
// session (design section 3, C2). Nothing here reads the filesystem or the environment: the caller
// probes the kernel Landlock ABI and passes canonical absolute paths (the root from selectionOf's
// realpath, the control socket from controlSocketPath). The native launcher in landlock-launch/
// applies the rendered rules and execs the agent under them, so every descendant inherits the
// restrictions, including children the agent spawns itself.
//
// The grant shape is deliberately narrow: read-write only on the bound project root, /tmp and
// the writable devices /dev/null and /dev/tty (shell redirects to /dev/null must succeed,
// and the agent opens its controlling terminal /dev/tty O_RDWR from startup through
// teardown — denied, a no-terminal arrival hangs to EOF and dies with a fatal
// "Permission denied (os error 13)" crash instead of the unconfined clean exit; no other
// device is writable); read-only on the system paths an agent binary needs, plus the Muse config
// directory; CONNECT (unix socket, Landlock ABI >= 5) only to the daemon control socket;
// REFER on the ancestors of
// those paths (traversal and cross-directory links into them), never read or write there; and
// LIST (READ_DIR only, never READ_FILE) on exactly one anchor — the filesystem root —
// which the agent's Agent Definition filesystem source enumerates at startup, and FILE_RO
// (READ_FILE on one exact file, never a directory) on the personal rules file
// (<home>/.claude/CLAUDE.md) the runtime host reads at startup. muse-bin 1.5.0 dies without
// both: a denied root listing is "Agent Definition filesystem source failed: IoError", and
// a denied rules file is "runtime host failed to start: failed to read rules file at
// .../.claude/CLAUDE.md: Permission denied" (each strace-isolated one grant at a time
// against the 1.4.28-era ruleset, which carried neither grant). The
// only write anywhere under stateDir is the muse-ssh active marker directory (see
// museSshActiveDir below), so the audit chain and the rest of daemon state stay
// writable only by processes outside the confined tree. If the writable root would swallow
// stateDir or the Muse config, the confinement cannot be honoured and the result is unavailable
// rather than a weaker ruleset.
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
// Owner-granted additional directories (additionalDirs, Realm for AI Surfaces) extend the
// shape in the same spirit: each is one directory the owner granted this session, at the
// scope on the grant record — read-write joins the writable set, read-only the read-only
// set, ancestors of both join REFER. They are the only caller-supplied paths in the rules,
// and they are held to the same standard as every built-in grant: any overlap with a
// protected path makes the whole ruleset unavailable rather than weaker.
//
// On a host whose kernel reports Landlock ABI < 5 the CONNECT grant cannot exist (the right
// itself arrived with ABI 5), so the rules are built identically minus the CONNECT leg — the
// owner-ruled adaptation for ABI 4 hosts (P-SPE-26, 2026-12-15). The same reduction applies
// on a kernel that reports ABI >= 5 without implementing the right: the right is not in
// mainline Landlock (net rights there are TCP bind/connect only), so an ABI >= 5 kernel can
// still refuse a ruleset carrying it with EINVAL — Texas's kernel 7.0 (ABI 8) is exactly
// that case. There the caller probes the right itself (the launcher's --probe-connect-unix
// mode) and passes the answer in as landlockConnectUnix; the leg is included only when the
// probe reports the right. Either reduction is never silent: the available result carries
// the probed landlockAbi and whether CONNECT confinement is active (connect), and the
// caller records both in the session's admission audit line.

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
  // directory, never a subtree. Exactly the personal rules file — see the header comment.
  readonly fileReadOnly: readonly string[];
}

// Inputs to buildConfinementRules. landlockAbi is the highest Landlock ABI the host kernel reports
// (sys_landlock_create_ruleset with LANDLOCK_CREATE_RULESET_VERSION); unix-socket CONNECT needs
// ABI >= 5 and the right itself, which landlockConnectUnix carries (see its field comment).
// museConfigDir defaults to the .config/muse directory under home when omitted.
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
  readonly landlockAbi: number;
  // The caller's probe of the unix CONNECT right itself (the launcher's
  // --probe-connect-unix mode): true only when a ruleset carrying
  // LANDLOCK_ACCESS_NET_CONNECT_UNIX can actually be created on the running kernel.
  // Consulted only when landlockAbi >= LANDLOCK_ABI_UNIX_CONNECT_MIN — below that the leg
  // is dropped on the ABI alone — and there an absent or false value drops the leg
  // (connect: false on the result): the right is never inferred from the ABI number,
  // because a kernel can report ABI >= 5 without implementing it, and rules built on the
  // inference fail ruleset creation with EINVAL at launch.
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
// so a reduced profile — an ABI < 5 host, or an ABI >= 5 host whose kernel lacks the CONNECT
// right — is visible to every reader of the result.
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
// launcher; a present one is never writable.
const SYSTEM_READ_ONLY_PATHS: readonly string[] = Object.freeze([
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/etc",
  "/opt",
]);

// The writable devices: shell redirects to /dev/null must succeed, and the agent opens its
// controlling terminal (/dev/tty) O_RDWR throughout the session. No other device is
// writable. Both are non-directories, so the launcher gives them file-only rights.
// (Same precedent as the openshell sandbox profile's SANDBOX_WRITABLE_DEVICE_PATHS.)
const WRITABLE_DEVICE_PATHS: readonly string[] = Object.freeze(["/dev/null", "/dev/tty"]);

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
  // the leg is dropped unless the caller's probe reports the right (landlockConnectUnix) —
  // an ABI >= 5 kernel without the right would refuse the ruleset at creation. Either way
  // the rules below are built without the CONNECT leg (connect: false on the result) and
  // every other grant is unchanged.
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
    const readOnlyOverlaps = [
      ...SYSTEM_READ_ONLY_PATHS,
      museConfigDir,
      ...(agentBinDir === undefined ? [] : [agentBinDir]),
    ].some(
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
  // Overlapping grants compose to the narrower scope: a grant contained in another takes
  // the intersection of both scopes, so no arrangement of grants widens past the narrowest
  // grant that covers a path.
  const effectiveGrantScope = (grant: { readonly path: string; readonly scope: DirectoryGrantScope }): DirectoryGrantScope =>
    additionalDirs.some(
      (other) => other.path !== grant.path && isWithinOrEqual(other.path, grant.path) && other.scope === "read-only",
    )
      ? "read-only"
      : grant.scope;
  const grantedReadWrite = grantsOutsideRoot.filter((grant) => effectiveGrantScope(grant) === "read-write").map((grant) => grant.path);
  const grantedReadOnly = grantsOutsideRoot.filter((grant) => effectiveGrantScope(grant) === "read-only").map((grant) => grant.path);
  const rules: ConfinementRules = {
    readWrite: freezeDeduped([
      root,
      "/tmp",
      ...WRITABLE_DEVICE_PATHS,
      ...(agentStateDir === undefined ? [] : [agentStateDir]),
      ...(museSshActiveDir === undefined ? [] : [museSshActiveDir]),
      ...grantedReadWrite,
    ]),
    readOnly: freezeDeduped([
      ...SYSTEM_READ_ONLY_PATHS,
      museConfigDir,
      ...(agentBinDir === undefined ? [] : [agentBinDir]),
      ...grantedReadOnly,
    ]),
    connect: connect ? Object.freeze([controlSocket]) : Object.freeze([]),
    refer: freezeDeduped([
      ...ancestorDirs(root),
      ...WRITABLE_DEVICE_PATHS.flatMap((p) => ancestorDirs(p)),
      ...ancestorDirs(museConfigDir),
      ...ancestorDirs(controlSocket),
      ...(agentBinDir === undefined ? [] : ancestorDirs(agentBinDir)),
      ...(agentStateDir === undefined ? [] : ancestorDirs(agentStateDir)),
      ...(museSshActiveDir === undefined ? [] : ancestorDirs(museSshActiveDir)),
      ...additionalDirs.flatMap((grant) => ancestorDirs(grant.path)),
    ]),
    // LIST is neither a read nor a write grant — it exposes directory names, never file
    // contents — so the anchor deliberately takes no part in the overlap refusals above:
    // "/" ancestors every path by construction and cannot swallow any protected subtree.
    listOnly: freezeDeduped(["/"]),
    // The personal rules file is an exact file under home, outside every other grant
    // (home itself is never granted), so it needs its own file-only grant; a missing file
    // is tolerated by the launcher, so hosts without one are unaffected.
    fileReadOnly: freezeDeduped([posix.join(home, ".claude", "CLAUDE.md")]),
  };
  return { available: true, rules, landlockAbi: input.landlockAbi, connect };
}

// Renders rules in the line format the native launcher reads: one "KIND absolute-path" line per
// grant, kinds RW, RO, REFER, LIST, FILE_RO and CONNECT, each line newline-terminated.
export function renderConfinementRulesFile(rules: ConfinementRules): string {
  const lines: string[] = [];
  for (const path of rules.readWrite) {
    lines.push(`RW ${path}`);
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