// The repository view host git runs on. A workspace's .git is writable from the sandbox, so its configuration is data to
// filter, never configuration to obey. Each call gets a daemon-owned common directory holding a generated config with only
// the data keys below, and links to the workspace's objects and refs: GIT_DIR stays the workspace's gitdir (HEAD, index),
// GIT_COMMON_DIR is the generated directory. Attribute files still apply, but can only run drivers the host
// defines: a filter the workspace configured is marked required, so without a host driver git fails instead of storing
// unfiltered content. Only fetch and push may execute a program at all (git-confinement.ts).
//
// The view lives under <stateDir>/git-views, which only the daemon's user may enter and no confined agent is granted:
// a confined host agent can write the system temporary directory.
//
// Refused (POLICY_DENIED): a repository outside the bound root other than a linked worktree whose main repository records
// this root (and which neither lies inside the root nor contains it), a state directory overlapping the root or that
// repository, a symlinked .git, object alternates, symlinks among the workspace-held repository files git reads or writes,
// and workspace configuration whose effect would be silently lost (include.path, includeIf, worktree config, commit signing).
// These checks are early refusals. What holds at the time git uses a path is its Landlock confinement (git-confinement.ts).

import { constants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import { hasControlCharacter } from "../tools/git-remote.js";

const POINTER_MAX_BYTES = 8192;
const CONFIG_MAX_BYTES = 1024 * 1024;
const VIEWS_DIRECTORY = "git-views";
// The entries of the workspace's common directory git reaches through the generated one. config, hooks and the legacy
// remotes/ and branches/ definitions are deliberately absent.
const SHARED_ENTRIES: readonly string[] = ["objects", "refs", "packed-refs", "logs", "info", "shallow", "worktrees", "reftable"];

// The data keys carried over, by section. None of them names a program or another file.
const CORE_KEYS: ReadonlySet<string> = new Set(["repositoryformatversion", "sparsecheckout", "sparsecheckoutcone", "filemode", "ignorecase", "precomposeunicode", "symlinks", "autocrlf", "eol", "safecrlf", "logallrefupdates", "quotepath"]);
const PLAIN_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  core: CORE_KEYS,
  extensions: new Set(["objectformat", "refstorage"]),
  user: new Set(["name", "email"]),
};
const ORIGIN_KEYS: ReadonlySet<string> = new Set(["url", "pushurl", "fetch"]);
const BRANCH_KEYS: ReadonlySet<string> = new Set(["remote", "merge"]);

export interface IsolatedRepository {
  readonly gitDir: string;
  readonly commonDir: string;
  // The directories git may write: the root, the view and, for a linked worktree, the repository outside the root.
  readonly writable: readonly string[];
  dispose(): Promise<void>;
}

// Lists one config file without following includes, in `git config --list -z` form, confined to the writable directories.
export type ConfigLister = (configPath: string, view: string, writable: readonly string[]) => Promise<string>;

async function entryOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return undefined;
    }
    throw makeRealmError("POLICY_DENIED");
  }
}

// The single path a gitdir, commondir or .git pointer file holds, resolved against base. The file is read through one
// descriptor that follows no symlink.
async function pointerValue(file: string, prefix: string, base: string): Promise<string> {
  let text: string;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > POINTER_MAX_BYTES) {
        throw makeRealmError("POLICY_DENIED");
      }
      text = (await handle.readFile("utf8")).replace(/\r?\n$/, "");
    } finally {
      await handle.close();
    }
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  const target = text.slice(prefix.length).trim();
  if (!text.startsWith(prefix) || target === "" || hasControlCharacter(target)) {
    throw makeRealmError("POLICY_DENIED");
  }
  return resolve(base, target);
}

async function resolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}

async function assertNoSymlinks(path: string, depth: number): Promise<void> {
  const info = await entryOf(path);
  if (info === undefined) {
    return;
  }
  if (info.isSymbolicLink()) {
    throw makeRealmError("POLICY_DENIED");
  }
  if (depth > 0 && info.isDirectory()) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw makeRealmError("POLICY_DENIED");
      }
      if (entry.isDirectory()) {
        await assertNoSymlinks(join(path, entry.name), depth - 1);
      }
    }
  }
}

const inside = (root: string, path: string): boolean => path === root || path.startsWith(`${root}${sep}`);

// The gitdir and common directory of the bound root, or undefined when it has no .git entry.
async function locate(root: string): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  const dotGit = join(root, ".git");
  const entry = await entryOf(dotGit);
  if (entry === undefined) {
    return undefined;
  }
  if (entry.isSymbolicLink()) {
    throw makeRealmError("POLICY_DENIED");
  }
  const gitDir = await resolved(entry.isDirectory() ? dotGit : await pointerValue(dotGit, "gitdir:", root));
  const commonPointer = join(gitDir, "commondir");
  const commonDir = (await entryOf(commonPointer)) === undefined ? gitDir : await resolved(await pointerValue(commonPointer, "", gitDir));
  if (!(inside(root, gitDir) && inside(root, commonDir))) {
    // Outside the root only git's own linked-worktree registration is admitted: <common>/worktrees/<name> whose
    // gitdir file names this root's .git, compared by file identity without following it, since git may have recorded
    // another path to the same directory (a bind mount). The sandbox cannot write either side.
    // A root below a directory named "worktrees" can point .git and commondir at itself and its grandparent, so the
    // gitdir must not be the sandbox's, nor the common directory an ancestor of the root.
    if (inside(root, gitDir) || inside(commonDir, root) || dirname(gitDir) !== join(commonDir, "worktrees")) {
      throw makeRealmError("POLICY_DENIED");
    }
    const registered = await pointerValue(join(gitDir, "gitdir"), "", gitDir);
    const named = await entryOf(registered);
    if (named === undefined || named.dev !== entry.dev || named.ino !== entry.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
  }
  if ((await entryOf(join(commonDir, "objects", "info", "alternates"))) !== undefined || (await entryOf(join(commonDir, "objects", "info", "http-alternates"))) !== undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  // Always walked, in-root or linked worktree alike (F-8/F-13): a symlinked
  // HEAD/index/logs in an outside worktree gitdir, or a symlinked entry in
  // an outside common dir, would let git write outside the claimed boundary.
  for (const name of ["HEAD", "index", "logs/HEAD"]) {
    await assertNoSymlinks(join(gitDir, name), 0);
  }
  for (const name of SHARED_ENTRIES) {
    // Walked whole (objects/info, objects/pack and info/attributes, F-17, included): git can echo a line of whatever
    // such a link names. worktrees holds other worktrees' gitdirs, which this call does not use.
    await assertNoSymlinks(join(commonDir, name), name === "worktrees" ? 0 : 32);
  }
  return { gitDir, commonDir };
}

function quoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

function isDataKey(section: string, subsection: string | undefined, name: string): boolean {
  if (subsection === undefined) {
    return PLAIN_KEYS[section]?.has(name) === true;
  }
  if (section === "remote") {
    return subsection === "origin" && ORIGIN_KEYS.has(name);
  }
  return section === "branch" && BRANCH_KEYS.has(name);
}

// One key of a `--list -z` entry, split into its section, subsection and name.
function keyOf(entry: string): { readonly section: string; readonly subsection: string | undefined; readonly name: string; readonly value: string } | undefined {
  const newline = entry.indexOf("\n");
  const key = newline === -1 ? entry : entry.slice(0, newline);
  const value = newline === -1 ? "true" : entry.slice(newline + 1);
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  const section = key.slice(0, first);
  const subsection = first === last ? undefined : key.slice(first + 1, last);
  const name = key.slice(last + 1);
  if (!/^[a-z][a-z0-9-]*$/i.test(section) || !/^[a-z][a-z0-9-]*$/i.test(name) || /[\n\r]/.test(subsection ?? "") || value.includes("\r")) {
    return undefined;
  }
  return { section, subsection, name, value };
}

function rendered(section: string, subsection: string | undefined, name: string, value: string): string {
  const header = subsection === undefined ? section : `${section} "${quoted(subsection)}"`;
  return `[${header}]\n\t${name} = "${quoted(value)}"\n`;
}

// Git reads any value but these (a key without one is listed as "true") as boolean true or an error.
const FALSE_VALUES: ReadonlySet<string> = new Set(["false", "no", "off", "0", ""]);

// Workspace keys that change what git does in ways the generated config cannot keep: further config files (which may
// define filters) and commit signing.
function isRefusedKey(section: string, subsection: string | undefined, name: string, value: string): boolean {
  if (section === "includeif") {
    return true;
  }
  if (subsection !== undefined) {
    return false;
  }
  if (section === "include") {
    return name === "path";
  }
  return ((section === "extensions" && name === "worktreeconfig") || (section === "commit" && name === "gpgsign")) && !FALSE_VALUES.has(value.toLowerCase());
}

// The generated config for a `--list -z` listing: each admitted entry under its own section header, then a `required`
// mark for every filter the workspace configures (none of its programs are carried) and core.bare off.
function generatedConfig(listing: string): string {
  let out = "";
  const filters = new Set<string>();
  for (const entry of listing.split("\0")) {
    const key = keyOf(entry);
    if (key === undefined) {
      continue;
    }
    if (isRefusedKey(key.section, key.subsection, key.name, key.value)) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (key.section === "filter" && key.subsection !== undefined) {
      filters.add(key.subsection);
    } else if (isDataKey(key.section, key.subsection, key.name)) {
      out += rendered(key.section, key.subsection, key.name, key.value);
    }
  }
  for (const name of filters) {
    out += rendered("filter", name, "required", "true");
  }
  return `${out}[core]\n\tbare = false\n`;
}

// The host's own system and global configuration, flattened from a `--list --show-scope --includes -z` listing into one
// file, so confined git needs no access to the files it came from. Also returns the files it names that git reads.
export function hostConfig(listing: string, home: string | undefined): { readonly text: string; readonly files: readonly string[] } {
  const fields = listing.split("\0");
  let text = "";
  const files: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const scope = fields[index];
    const key = scope === "system" || scope === "global" ? keyOf(fields[index + 1] ?? "") : undefined;
    if (key === undefined || key.section === "include" || key.section === "includeif") {
      continue;
    }
    text += rendered(key.section, key.subsection, key.name, key.value);
    if (key.section === "core" && key.subsection === undefined && (key.name === "excludesfile" || key.name === "attributesfile")) {
      const file = key.value.startsWith("~/") && home !== undefined ? join(home, key.value.slice(2)) : key.value;
      if (isAbsolute(file)) {
        files.push(file);
      }
    }
  }
  return { text, files };
}

// git cannot create a directory through a dangling link, and reflogs must land in the repository. The directory is made
// relative to a descriptor verified to be the judged common directory, so a path swapped since cannot move the write.
async function ensureLogs(commonDir: string): Promise<void> {
  const handle = await open(commonDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => {
    throw makeRealmError("POLICY_DENIED");
  });
  try {
    const pinned = `/proc/self/fd/${String(handle.fd)}`;
    if ((await readlink(pinned)) !== commonDir) {
      throw makeRealmError("POLICY_DENIED");
    }
    await mkdir(`${pinned}/logs`).catch((error: unknown) => {
      if (errnoOf(error) !== "EEXIST") {
        throw makeRealmError("POLICY_DENIED");
      }
    });
  } finally {
    await handle.close();
  }
}

// The daemon-private directory the views are made in. The state directory must be apart from every repository
// directory git is granted, or the sandbox could rewrite a view.
async function viewsDirectory(stateDir: string, repositoryDirs: readonly string[]): Promise<string> {
  const state = await resolved(stateDir);
  if (repositoryDirs.some((directory) => inside(directory, state) || inside(state, directory))) {
    throw makeRealmError("POLICY_DENIED");
  }
  const views = join(state, VIEWS_DIRECTORY);
  await mkdir(views, { mode: 0o700 }).catch((error: unknown) => {
    if (errnoOf(error) !== "EEXIST") {
      throw makeRealmError("POLICY_DENIED");
    }
  });
  if ((await entryOf(views))?.isDirectory() !== true) {
    throw makeRealmError("POLICY_DENIED");
  }
  await chmod(views, 0o700);
  return views;
}

export async function isolateRepository(workspaceDir: string, stateDir: string, listConfig: ConfigLister): Promise<IsolatedRepository | undefined> {
  const root = await realpath(workspaceDir);
  const found = await locate(root);
  if (found === undefined) {
    return undefined;
  }
  const { gitDir, commonDir } = found;
  const view = await mkdtemp(join(await viewsDirectory(stateDir, [root, commonDir]), "realm-git-"));
  const dispose = (): Promise<void> => rm(view, { recursive: true, force: true });
  try {
    const writable = [root, view, ...(inside(root, commonDir) ? [] : [commonDir])];
    const configPath = join(commonDir, "config");
    const info = await entryOf(configPath);
    if (info !== undefined && (!info.isFile() || info.size > CONFIG_MAX_BYTES)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const listing = info === undefined ? "" : await listConfig(configPath, view, writable);
    await writeFile(join(view, "config"), generatedConfig(listing), { mode: 0o600 });
    await ensureLogs(commonDir);
    // A linked worktree also needs the main worktree's HEAD, so git still knows which branch is checked out there.
    for (const name of gitDir === commonDir ? SHARED_ENTRIES : [...SHARED_ENTRIES, "HEAD"]) {
      await symlink(join(commonDir, name), join(view, name));
    }
    return { gitDir, commonDir: view, writable, dispose };
  } catch (error: unknown) {
    await dispose();
    throw error;
  }
}
