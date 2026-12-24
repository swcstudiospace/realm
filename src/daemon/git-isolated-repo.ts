// The repository view host git runs on. A workspace's .git is writable from the sandbox, so its configuration is data to
// filter, never configuration to obey. Each call gets a daemon-owned common directory holding a generated config with only
// the data keys below, and links to the workspace's objects and refs: GIT_DIR stays the workspace's gitdir (HEAD, index),
// GIT_COMMON_DIR is the generated directory. Attribute files still apply, but can only select drivers the host defines.
//
// Refused (POLICY_DENIED): a repository outside the bound root other than a linked worktree whose main repository records
// this root, object alternates, and symlinks among the workspace-held repository files git reads or writes.

import type { Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import { hasControlCharacter } from "../tools/git-remote.js";

const POINTER_MAX_BYTES = 8192;
const CONFIG_MAX_BYTES = 1024 * 1024;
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
  dispose(): Promise<void>;
}

// Lists one config file without following includes, in `git config --list -z` form.
export type ConfigLister = (configPath: string, cwd: string) => Promise<string>;

// F-7: filesystem failures in this layer surface as typed POLICY_DENIED
// refusals, never raw ErrnoExceptions leaking past the git runners.
function policyDenied(error: unknown): RealmError {
  return error instanceof RealmError ? error : makeRealmError("POLICY_DENIED");
}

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

// The single path a gitdir, commondir or .git pointer file holds, resolved against base.
async function pointerTarget(file: string, prefix: string, base: string): Promise<string> {
  const info = await entryOf(file);
  if (info === undefined || !info.isFile() || info.size > POINTER_MAX_BYTES) {
    throw makeRealmError("POLICY_DENIED");
  }
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error: unknown) {
    throw policyDenied(error);
  }
  const text = raw.replace(/\r?\n$/, "");
  const target = text.slice(prefix.length).trim();
  if (!text.startsWith(prefix) || target === "" || hasControlCharacter(target)) {
    throw makeRealmError("POLICY_DENIED");
  }
  try {
    return await realpath(resolve(base, target));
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
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch (error: unknown) {
      throw policyDenied(error);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw makeRealmError("POLICY_DENIED");
      }
      if (entry.isDirectory()) {
        await assertNoSymlinks(join(path, entry.name), depth - 1);
      }
    }
  }
}

// The gitdir and common directory of the bound root, or undefined when it has no .git entry.
async function locate(root: string): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  const dotGit = join(root, ".git");
  if ((await entryOf(dotGit)) === undefined) {
    return undefined;
  }
  let gitDir: string;
  try {
    gitDir = (await stat(dotGit)).isDirectory() ? await realpath(dotGit) : await pointerTarget(dotGit, "gitdir:", root);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
  const commonPointer = join(gitDir, "commondir");
  const commonDir = (await entryOf(commonPointer)) === undefined ? gitDir : await pointerTarget(commonPointer, "", gitDir);
  const inside = (path: string): boolean => path === root || path.startsWith(`${root}${sep}`);
  const inRoot = inside(gitDir) && inside(commonDir);
  if (!inRoot) {
    // Outside the root only git's own linked-worktree registration is admitted: <common>/worktrees/<name> whose
    // gitdir file names this root's .git. The sandbox cannot write either side of it.
    if (dirname(gitDir) !== join(commonDir, "worktrees") || (await pointerTarget(join(gitDir, "gitdir"), "", gitDir)) !== (await realpath(dotGit))) {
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
    // refs and logs are walked whole; objects, info and reftable one level
    // in, so a symlinked child (e.g. info/attributes, F-17) is refused too.
    await assertNoSymlinks(join(commonDir, name), name === "refs" || name === "logs" ? 32 : name === "objects" || name === "info" || name === "reftable" ? 1 : 0);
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

// The generated config for a `--list -z` listing: each admitted entry under its own section header, then core.bare off.
function generatedConfig(listing: string): string {
  let out = "";
  for (const entry of listing.split("\0")) {
    if (entry === "") {
      continue;
    }
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? "true" : entry.slice(newline + 1);
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    const section = key.slice(0, first);
    const subsection = first === last ? undefined : key.slice(first + 1, last);
    const name = key.slice(last + 1);
    if (!/^[a-z][a-z0-9-]*$/i.test(section) || !/^[a-z][a-z0-9-]*$/i.test(name) || !isDataKey(section, subsection, name) || /[\n\r"]/.test(section) || /[\n\r]/.test(subsection ?? "") || value.includes("\r")) {
      continue;
    }
    const header = subsection === undefined ? section : `${section} "${quoted(subsection)}"`;
    out += `[${header}]\n\t${name} = "${quoted(value)}"\n`;
  }
  return `${out}[core]\n\tbare = false\n`;
}

export async function isolateRepository(workspaceDir: string, listConfig: ConfigLister): Promise<IsolatedRepository | undefined> {
  let found: Awaited<ReturnType<typeof locate>>;
  try {
    found = await locate(await realpath(workspaceDir));
  } catch (error: unknown) {
    throw policyDenied(error);
  }
  if (found === undefined) {
    return undefined;
  }
  const { gitDir, commonDir } = found;
  let view: string;
  try {
    view = await mkdtemp(join(tmpdir(), "realm-git-"));
  } catch (error: unknown) {
    throw policyDenied(error);
  }
  const dispose = (): Promise<void> => rm(view, { recursive: true, force: true });
  try {
    const configPath = join(commonDir, "config");
    const info = await entryOf(configPath);
    if (info !== undefined && (!info.isFile() || info.size > CONFIG_MAX_BYTES)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const listing = info === undefined ? "" : await listConfig(configPath, view);
    await writeFile(join(view, "config"), generatedConfig(listing), { mode: 0o600 });
    // git cannot create a directory through a dangling link, and reflogs must land in the repository.
    await mkdir(join(commonDir, "logs"), { recursive: true });
    // A linked worktree also needs the main worktree's HEAD, so git still knows which branch is checked out there.
    for (const name of gitDir === commonDir ? SHARED_ENTRIES : [...SHARED_ENTRIES, "HEAD"]) {
      await symlink(join(commonDir, name), join(view, name));
    }
  } catch (error: unknown) {
    await dispose();
    throw policyDenied(error);
  }
  return { gitDir, commonDir: view, dispose };
}
