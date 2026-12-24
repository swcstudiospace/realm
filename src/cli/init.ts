// realm init (ONB-01; P15-O1, D-1507). Writes the two templates a realm needs before its first `realm up`:
// config.json (image, stateDir, workspaceRoot) at resolveConfigPath(env), and policy.json at
// defaultPolicyPath(stateDir) with mode fail-closed written explicitly, the workspace as its only root, and
// egressAllow for registry.npmjs.org:443 and github.com:443 (Phase 99).
// Every check runs before the first write. An existing target or a symlink is refused and never read. The
// image comes from --image only and is validated by loadRuntimeConfig, the daemon's own validator, so init
// never writes a config the daemon would refuse and never invents a digest. Nothing here reads process.env:
// the environment and the working directory arrive as parameters from runCli.

import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { RealmError, type ErrorCode } from "../core/errors.js";
import { packageVersion } from "../core/package-version.js";
import { syncDirectory, tempFileName } from "../fs/atomic-write.js";
import { createHostAdapter, type HostAdapterDeps, type RecipeHostAdapter } from "../host/adapter.js";
import { hostEnvFrom } from "../host/env.js";
import { defaultManifestFor } from "../host/manifest.js";
import { HOST_RUNTIMES } from "../host/runtimes.js";
import type { HostEnv, HostId, HostRuntimeEntry } from "../host/types.js";
import { nullLogger } from "../observe/logger.js";
import { loadRuntimeConfig, runtimeRootsOf, type RuntimeRoots } from "../runtime/config.js";
import { defaultPolicyPath, resolveConfigPath } from "../runtime/host-paths.js";
import { channelPathsOf } from "../runtime/driver/channel.js";
import { secretDirOf } from "../runtime/driver/secret-store.js";
import { realmSandboxName } from "../runtime/openshell.js";
import { controlSocketPath, sessionIdOfWorkspace, type EnvironmentLike } from "../session/paths.js";

export const INIT_USAGE =
  "realm init: usage: realm init --image <name@sha256:64-hex-digest> [--workspace <absolute path>] [--state-dir <absolute path>] [--hosts] [--no-hosts]";

// A refusal the operator can act on. The code is a catalogue code; the detail names the file or flag, never a
// file's contents.
export class InitRefusal extends RealmError {
  readonly detail: string;

  constructor(code: ErrorCode, detail: string) {
    super(code);
    this.detail = detail;
  }
}

export interface InitArgs {
  readonly image: string;
  readonly workspace: string | undefined;
  readonly stateDir: string | undefined;
  // Set by --hosts: after a successful init, register Realm with every detected host.
  readonly hosts?: boolean;
}

// Called after a name is linked. Test seam, as the stage hook in src/fs/atomic-write.ts: a test fails a write after
// its name exists. The CLI does not pass it.
type AfterLink = (path: string) => void;

export interface InitDeps {
  readonly env: EnvironmentLike;
  // Working directory that --workspace defaults to (the CLI passes process.cwd()).
  readonly cwd: string;
  readonly afterLink?: AfterLink;
}

export interface InitSummary {
  readonly config: string;
  readonly policy: string;
  readonly stateDir: string;
  readonly mode: "fail-closed";
}

const INIT_FLAGS: Readonly<Record<string, true>> = {
  "--image": true,
  "--workspace": true,
  "--state-dir": true,
};

// Parses `--image <ref>`, `--workspace <path>`, `--state-dir <path>` (each at most once, with a value) and the
// valueless `--hosts` (at most once), in any order. --image is required. A missing value, a flag where a value
// belongs, an unknown flag, or a repeated flag is a usage error (undefined).
const INIT_VALUELESS_FLAGS: Readonly<Record<string, true>> = { "--hosts": true, "--no-hosts": true };

export function parseInitArgs(words: readonly string[]): InitArgs | undefined {
  const values = new Map<string, string>();
  let hosts = false;
  let noHosts = false;
  for (let index = 0; index < words.length; index += 1) {
    const flag = words[index];
    if (flag === undefined) {
      return undefined;
    }
    if (Object.hasOwn(INIT_VALUELESS_FLAGS, flag)) {
      if (flag === "--hosts" ? hosts : noHosts) {
        return undefined;
      }
      if (flag === "--hosts") {
        hosts = true;
      } else {
        noHosts = true;
      }
      continue;
    }
    const value = words[index + 1];
    if (
      value === undefined ||
      value.startsWith("--") ||
      !Object.hasOwn(INIT_FLAGS, flag) ||
      values.has(flag)
    ) {
      return undefined;
    }
    values.set(flag, value);
    index += 1;
  }
  const image = values.get("--image");
  if (image === undefined) {
    return undefined;
  }
  if (hosts && noHosts) {
    return undefined;
  }
  return { image, workspace: values.get("--workspace"), stateDir: values.get("--state-dir"), hosts: hosts && !noHosts };
}

// The state directory when --state-dir is absent: $XDG_STATE_HOME/realm when XDG_STATE_HOME is absolute, else
// $HOME/.local/state/realm. The same absolute-base rule resolveConfigPath applies. Undefined when neither base is.
function defaultStateDir(env: EnvironmentLike): string | undefined {
  const xdg = env["XDG_STATE_HOME"];
  if (xdg !== undefined && isAbsolute(xdg)) {
    return join(xdg, "realm");
  }
  const home = env["HOME"];
  if (home !== undefined && isAbsolute(home)) {
    return join(home, ".local", "state", "realm");
  }
  return undefined;
}

function configPathOf(env: EnvironmentLike): string {
  try {
    return resolveConfigPath(env);
  } catch {
    throw new InitRefusal(
      "SCHEMA_INVALID",
      "config.json has no location: XDG_CONFIG_HOME or HOME must be an absolute path",
    );
  }
}

// Resolves every symlink on the existing part of path. The nearest existing ancestor is resolved with realpath, and
// the missing remainder is appended, so an alias anywhere on the path is followed. A symlink that cannot be resolved
// (dangling or looping) is refused: nothing is known about where it leads.
function resolveThroughAncestors(path: string): string {
  const missing: string[] = [];
  let existing = path;
  while (lstatIfPresent(existing) === undefined && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  try {
    return join(realpathSync(existing), ...missing);
  } catch (error) {
    const link = lstatIfPresent(existing)?.isSymbolicLink() === true;
    const why = link ? "is a symbolic link that cannot be resolved" : `cannot be resolved (${codeOf(error)})`;
    throw new InitRefusal("SCHEMA_INVALID", `${existing} ${why}; refusing to use it`);
  }
}

// Segment comparison, not a string prefix (as core/policy.ts): equality counts as inside. Both arguments come from
// resolveThroughAncestors, so each is absolute and has no symlink on its existing part.
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

// The code a refusal reports for a failed step: the catalogue code of a RealmError, else the errno.
function codeOf(error: unknown): string {
  if (error instanceof RealmError) {
    return error.code;
  }
  return errnoOf(error) ?? "unknown error";
}

// The entry's stats without following a symlink, or undefined when nothing is there. A path whose parent is a file
// is also nothing here; the directory creation that follows refuses it.
function lstatIfPresent(path: string): Stats | undefined {
  try {
    // A trailing separator must not hide a symlink at the final component from lstat.
    return lstatSync(path.replace(/\/+$/, "") || sep);
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

function requireAbsolute(flag: string, value: string): void {
  if (!isAbsolute(value)) {
    throw new InitRefusal("SCHEMA_INVALID", `${flag} must be an absolute path`);
  }
}

// Inspect existing entries without following the leaf. Init never repairs a directory it did not create.
function directoryIfSafe(label: string, path: string, privateMode = true): Stats | undefined {
  const found = lstatIfPresent(path);
  if (found === undefined) {
    return undefined;
  }
  if (found.isSymbolicLink()) {
    throw new InitRefusal("SCHEMA_INVALID", `${label} is a symbolic link at ${path}; refusing to use it`);
  }
  if (!found.isDirectory()) {
    throw new InitRefusal("SCHEMA_INVALID", `${label} path exists and is not a directory (${path})`);
  }
  const uid = process.getuid?.();
  if (uid === undefined || found.uid !== uid) {
    throw new InitRefusal("SCHEMA_INVALID", `${label} is not owned by this account (${path})`);
  }
  const mode = found.mode & 0o7777;
  if (privateMode && mode !== 0o700) {
    throw new InitRefusal(
      "SCHEMA_INVALID",
      `${label} exists with mode ${mode.toString(8)} at ${path}; it must be 0700; refusing to change it`,
    );
  }
  return found;
}

// Ancestors are not private-root repair targets: preserve their modes and owners, but never create through a
// symlink or a file. This also catches an unsafe ancestor when the private leaf has not been created yet.
function preflightAncestors(path: string): void {
  let parent = dirname(path);
  for (;;) {
    const found = lstatIfPresent(parent);
    if (found?.isSymbolicLink() === true) {
      throw new InitRefusal("SCHEMA_INVALID", `${parent} is a symbolic link; refusing to create through it`);
    }
    if (found !== undefined && !found.isDirectory()) {
      throw new InitRefusal("WRITE_NOT_ATOMIC", `${parent} is not a directory (ENOTDIR); refusing to create through it`);
    }
    const next = dirname(parent);
    if (next === parent) {
      return;
    }
    parent = next;
  }
}

// sun_path holds 108 bytes including the terminating NUL, so a unix socket path holds at most 107 bytes. The same limit
// is UNIX_SOCKET_PATH_MAX_BYTES in src/runtime/driver/channel.ts, which does not export it.
const UNIX_SOCKET_PATH_MAX_BYTES = 107;

// Every refusal in this section is raised before the first write, so a refused run leaves nothing behind.
function preflight(
  image: string,
  workspaceRoot: string,
  stateDir: string,
  configPath: string,
  policyPath: string,
): RuntimeRoots {
  // The loader's own check: the config must be valid for the daemon, which also validates the image digest.
  let roots: RuntimeRoots;
  try {
    roots = runtimeRootsOf(loadRuntimeConfig({ image, stateDir, workspaceRoot }));
  } catch {
    throw new InitRefusal(
      "SCHEMA_INVALID",
      "--image must be a digest-pinned reference: <name>@sha256:<64 lowercase hex digits>",
    );
  }
  const workspace = lstatIfPresent(workspaceRoot);
  if (workspace === undefined) {
    throw new InitRefusal("SCHEMA_INVALID", "--workspace does not exist; create it or pass an existing directory");
  }
  if (!workspace.isDirectory()) {
    throw new InitRefusal("SCHEMA_INVALID", "--workspace must be an existing directory, not a symbolic link or file");
  }
  const uid = process.getuid?.();
  if (uid === undefined || workspace.uid !== uid) {
    throw new InitRefusal("SCHEMA_INVALID", `--workspace is not owned by this account (${workspaceRoot})`);
  }
  // Containment is decided on resolved paths, so an alias in any part of a path cannot put it inside the workspace.
  // The policy file must not sit inside a workspace root the agent can write (D-22, the loader's rule). The config
  // file must not either. The workspace must not sit inside the state directory it protects.
  const realWorkspace = resolveThroughAncestors(workspaceRoot);
  const realState = resolveThroughAncestors(stateDir);
  const realConfig = resolveThroughAncestors(configPath);
  const realPolicy = resolveThroughAncestors(policyPath);
  if (isInside(realWorkspace, realPolicy)) {
    throw new InitRefusal(
      "POLICY_DENIED",
      "the state directory must not be inside the workspace root: policy.json would sit where the agent can write",
    );
  }
  if (isInside(realWorkspace, realConfig)) {
    throw new InitRefusal("SCHEMA_INVALID", "config.json must not be inside the workspace root");
  }
  if (isInside(realState, realWorkspace)) {
    throw new InitRefusal("SCHEMA_INVALID", "--workspace must not be inside the state directory");
  }
  for (const [label, path] of [
    ["the state directory", stateDir],
    ["secretRoot", roots.secretRoot],
    ["sandboxStateRoot", roots.sandboxStateRoot],
  ] as const) {
    preflightAncestors(path);
    directoryIfSafe(label, path);
  }
  // The daemon binds its sockets under the sandbox name its session derives from the workspace (controller.ts
  // sandboxName, session/paths.ts sessionIdOfWorkspace). That name is always 19 bytes, so the paths are known now.
  // Arithmetic with the default roots: the channel control socket is <stateDir>/secrets/<name>/channel/control.sock,
  // 49 bytes longer than the state directory; the ssh socket is 41 bytes longer; the daemon control socket
  // <stateDir>/run/control.sock is 17 bytes longer. A state directory over 58 bytes is therefore refused.
  const sandboxName = realmSandboxName(sessionIdOfWorkspace(realWorkspace));
  const channel = channelPathsOf(secretDirOf(roots.secretRoot, sandboxName));
  for (const [label, path] of [
    ["the daemon control socket", controlSocketPath(stateDir)],
    ["the daemon channel control socket", channel.controlSocket],
    ["the daemon ssh socket", channel.sshSocket],
  ] as const) {
    const bytes = Buffer.byteLength(path, "utf8");
    if (bytes > UNIX_SOCKET_PATH_MAX_BYTES) {
      throw new InitRefusal(
        "SCHEMA_INVALID",
        `${label} path is ${String(bytes)} bytes; a unix socket path holds at most ${String(UNIX_SOCKET_PATH_MAX_BYTES)} bytes; pass a shorter --state-dir`,
      );
    }
  }
  preflightAncestors(dirname(configPath));
  directoryIfSafe("the config directory", dirname(configPath), false);
  for (const [label, path] of [
    ["config.json", configPath],
    ["policy.json", policyPath],
  ] as const) {
    const entry = lstatIfPresent(path);
    if (entry === undefined) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      throw new InitRefusal("SCHEMA_INVALID", `${label} is a symbolic link; refusing to write through it`);
    }
    throw new InitRefusal("SCHEMA_INVALID", `${label} already exists at ${path}; refusing to overwrite it`);
  }
  return roots;
}

// Recheck the leaf at use time. Only a newly created directory is chmodded, using a no-follow descriptor rather
// than a path chmod; existing directories (including config/workspace ancestors) retain their modes.
function ensureLeafDirectory(label: string, path: string, created: string[], privateMode = true): void {
  preflightAncestors(path);
  if (directoryIfSafe(label, path, privateMode) !== undefined) {
    return;
  }
  const parent = dirname(path);
  try {
    mkdirSync(parent, { recursive: true });
    mkdirSync(path, { mode: 0o700 });
    created.push(path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      const named = lstatIfPresent(path);
      if (
        !opened.isDirectory() ||
        opened.uid !== process.getuid?.() ||
        named === undefined ||
        named.isSymbolicLink() ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino
      ) {
        throw new InitRefusal("SCHEMA_INVALID", `${label} changed while being created (${path})`);
      }
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
    directoryIfSafe(label, path);
  } catch (error) {
    if (error instanceof InitRefusal) {
      throw error;
    }
    throw new InitRefusal("WRITE_NOT_ATOMIC", `${path} could not be created (${codeOf(error)})`);
  }
}

// Removes a name if it is there; ENOENT counts as removed. False when the removal failed.
function unlinkIfPresent(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return errnoOf(error) === "ENOENT";
  }
}

// Flushes a directory entry. False when the flush failed, so cleanup can name what it could not confirm.
function syncOrFalse(dir: string): boolean {
  try {
    syncDirectory(dir);
    return true;
  } catch {
    return false;
  }
}

// Gives text to path only if nothing is there. The text goes to a private temp file (created wx at 0600, fsynced),
// and linkSync gives it the final name. linkSync fails with EEXIST if a racing writer created the target, so the
// publish never overwrites. The temp name is removed and the directory synced after the link. A failure at any later
// step removes the final name again; the temp name is removed on every path. A name that cannot be removed is named
// in the refusal.
function publishNew(path: string, text: string, afterLink: AfterLink | undefined): void {
  const dir = dirname(path);
  const temp = join(dir, tempFileName(basename(path)));
  let tempCreated = false;
  let linked = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    tempCreated = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (errnoOf(error) === "EEXIST") {
        throw new InitRefusal("SCHEMA_INVALID", `${path} already exists; refusing to overwrite it`);
      }
      throw error;
    }
    linked = true;
    afterLink?.(path);
    unlinkSync(temp);
    syncDirectory(dir);
  } catch (error) {
    const leftovers: string[] = [];
    if (tempCreated && !unlinkIfPresent(temp)) {
      leftovers.push(temp);
    }
    if (linked && !(unlinkIfPresent(path) && syncOrFalse(dir))) {
      leftovers.push(path);
    }
    const cause =
      error instanceof InitRefusal
        ? error
        : new InitRefusal("WRITE_NOT_ATOMIC", `${path} could not be written (${codeOf(error)})`);
    if (leftovers.length === 0) {
      throw cause;
    }
    throw new InitRefusal(
      cause.code,
      `${cause.detail}; ${leftovers.join(" and ")} could not be removed, so remove it before retrying`,
    );
  }
}

// The write phase rolls back published templates on failure. Directories remain for a retry: removing a root
// could remove runtime state another process has begun using. Name newly created private leaves in the failure;
// ancestors are retained too. Existing directories and their contents are never removed or chmodded.
function writeFiles(
  files: { readonly configPath: string; readonly configText: string; readonly policyPath: string; readonly policyText: string },
  stateDir: string,
  roots: RuntimeRoots,
  afterLink: AfterLink | undefined,
): void {
  const created: string[] = [];
  try {
    ensureLeafDirectory("the state directory", stateDir, created);
    ensureLeafDirectory("secretRoot", roots.secretRoot, created);
    ensureLeafDirectory("sandboxStateRoot", roots.sandboxStateRoot, created);
    ensureLeafDirectory("the config directory", dirname(files.configPath), created, false);
    publishNew(files.policyPath, files.policyText, afterLink);
    try {
      publishNew(files.configPath, files.configText, afterLink);
    } catch (error) {
      if (!(unlinkIfPresent(files.policyPath) && syncOrFalse(dirname(files.policyPath)))) {
        throw new InitRefusal(
          "CLEANUP_FAILED",
          `config.json could not be written and policy.json (${files.policyPath}) could not be removed; remove it before retrying`,
        );
      }
      throw error;
    }
  } catch (error) {
    const cause =
      error instanceof InitRefusal
        ? error
        : new InitRefusal("WRITE_NOT_ATOMIC", `initialization failed (${codeOf(error)})`);
    throw new InitRefusal(
      cause.code,
      created.length === 0
        ? cause.detail
        : `${cause.detail}; private directories created by this run remain at ${created.join(", ")}; inspect them before retrying`,
    );
  }
}

// realm init. Preflight refusals write nothing; write failures report cleanup and retained directories.
export function runInit(args: InitArgs, deps: InitDeps): InitSummary {
  const workspaceRoot = args.workspace ?? deps.cwd;
  requireAbsolute("--workspace", workspaceRoot);
  if (workspaceRoot === "/") {
    throw new InitRefusal("SCHEMA_INVALID", "--workspace must not be the filesystem root");
  }
  const stateDir = args.stateDir ?? defaultStateDir(deps.env);
  if (stateDir === undefined) {
    throw new InitRefusal(
      "SCHEMA_INVALID",
      "--state-dir is required: XDG_STATE_HOME or HOME must be an absolute path to derive it",
    );
  }
  requireAbsolute("--state-dir", stateDir);
  const configPath = configPathOf(deps.env);
  const policyPath = defaultPolicyPath(stateDir);
  const roots = preflight(args.image, workspaceRoot, stateDir, configPath, policyPath);

  const configText = `${JSON.stringify({ image: args.image, stateDir, workspaceRoot }, null, 2)}\n`;
  // Phase 99 (HITL 2026-12-14): the template also allows egress to the npm registry and github.com
  // at 443, so in-sandbox pnpm installs and git fetches work out of the box; both rules satisfy
  // validateEgressAllow (exact multi-label hostnames, no wildcard or IPv6 form).
  // Phase 103 (HITL 2026-12-16): the template also enables the shell form of exec. The schema default
  // stays false, and the argv form ["sh", "-c", script] already runs a shell, so the gate is not a boundary.
  const policyText = `${JSON.stringify({ mode: "fail-closed", workspaceRoots: [workspaceRoot], shellEnabled: true, egressAllow: [{ host: "registry.npmjs.org", port: 443 }, { host: "github.com", port: 443 }] }, null, 2)}\n`;
  writeFiles({ configPath, configText, policyPath, policyText }, stateDir, roots, deps.afterLink);
  return { config: configPath, policy: policyPath, stateDir, mode: "fail-closed" };
}
// The CLI hosts realm init wires up with their MCP entry after a successful init, in a fixed order.
const INIT_HOST_IDS = Object.freeze(["muse-code", "claude", "codex", "grok-build", "hermes", "omp"] as readonly HostId[]);

export interface InitHostDeps {
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  // Test seam, no production caller yet: the runtime table (default HOST_RUNTIMES).
  readonly hostRuntimes?: Readonly<Record<HostId, HostRuntimeEntry>>;
  // Test seam, no production caller yet: the shipped adapters/ directory (default: the package's own).
  readonly hostAdaptersDir?: string;
}

// The shipped adapters/ directory: dist/src/cli/init.js lies three levels below the package root.
function defaultAdaptersDir(): string {
  return decodeURIComponent(new URL("../../../adapters", import.meta.url).pathname);
}

// init's host step: detect each CLI host of INIT_HOST_IDS through its adapter and install the Realm MCP entry for
// every detected one. Undetected hosts are skipped silently (no line). One line per event: `installed` when the
// install changed something (a no-op reinstall is silent, so a second install never reinstalls), `failed (<code>)`
// when one host fails. A failure never stops the others and never fails init: the notes are returned for the
// caller to print, one line each, and the caller exits 0 either way. Notes carry an id and a code only, never a
// path or file content. Without a usable HOME no host can be detected: one skip line, still exit 0.
export async function autoInstallHosts(deps: InitHostDeps): Promise<readonly string[]> {
  let env: HostEnv;
  try {
    env = hostEnvFrom(deps.env);
  } catch (error: unknown) {
    return [`realm init host: skipped (${codeOf(error)})`];
  }
  const runtimes = deps.hostRuntimes ?? HOST_RUNTIMES;
  const adapterDeps: HostAdapterDeps = {
    stateDir: deps.stateDir,
    adaptersDir: deps.hostAdaptersDir ?? defaultAdaptersDir(),
    logger: nullLogger,
    now: () => new Date(),
  };
  const notes: string[] = [];
  for (const id of INIT_HOST_IDS) {
    const entry = runtimes[id];
    try {
      const adapter: RecipeHostAdapter = createHostAdapter(entry, defaultManifestFor(id, packageVersion()), adapterDeps);
      const found = await adapter.detect(env);
      if (!found.detected) {
        continue;
      }
      const result = await adapter.install(env, { dryRun: false });
      if (result.changed) {
        notes.push(`realm init host ${id}: installed`);
      }
    } catch (error: unknown) {
      notes.push(`realm init host ${id}: failed (${codeOf(error)})`);
    }
  }
  return notes;
}

export interface InitWithHostsResult {
  readonly summary: InitSummary;
  readonly notes: readonly string[];
}

// Whether a bare `realm`, the command every host entry launches, is an executable file in an absolute PATH directory.
function realmOnPath(env: EnvironmentLike): boolean {
  return (env["PATH"] ?? "").split(":").some((dir) => {
    if (!isAbsolute(dir)) {
      return false;
    }
    try {
      const found = statSync(join(dir, "realm"));
      return found.isFile() && (found.mode & 0o111) !== 0;
    } catch {
      // Absent or unreadable: this directory does not provide the command.
      return false;
    }
  });
}

// realm init, with its host step only under --hosts: then `realm` must resolve before anything is written, runInit runs (a
// refusal or write failure throws before any host is touched), and autoInstallHosts follows. The notes are one line per host
// event for the caller to print; the init summary is the same one runInit returns, regardless of the host notes.
export async function runInitWithHosts(
  args: InitArgs,
  deps: InitDeps & Pick<InitHostDeps, "hostRuntimes" | "hostAdaptersDir">,
): Promise<InitWithHostsResult> {
  if (args.hosts === true && !realmOnPath(deps.env)) {
    throw new InitRefusal(
      "POLICY_DENIED",
      "--hosts needs an executable named realm on PATH, because host entries launch it by that name; nothing was written. Put realm on PATH, or run without --hosts",
    );
  }
  const summary = runInit(args, deps);
  if (args.hosts !== true) {
    return { summary, notes: [] };
  }
  const notes = await autoInstallHosts({
    env: deps.env,
    stateDir: summary.stateDir,
    ...(deps.hostRuntimes === undefined ? {} : { hostRuntimes: deps.hostRuntimes }),
    ...(deps.hostAdaptersDir === undefined ? {} : { hostAdaptersDir: deps.hostAdaptersDir }),
  });
  return { summary, notes };
}
