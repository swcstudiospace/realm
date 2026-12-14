// Host-local knowledge reader (Phase 96, V15-KNOW): the library behind the read-only
// skills_list, skills_read, lessons_search, lessons_read and kb_search tools. It serves
// host paths from the daemon side only; nothing here runs inside the sandbox, and this
// module reads no process environment: the skill directories arrive as an argument,
// resolved once by an entry edge (resolveSkillDirs takes the environment as a value).
//
// Every file read is pinned: an O_NOFOLLOW|O_NONBLOCK open plus a regular-file check on
// the descriptor, the pattern of src/audit/chain.ts openRegularFile. A named read whose
// target is a symlink or a non-regular file therefore refuses with PATH_ESCAPE, as
// src/fs/read.ts refuses a non-regular workspace file; an absent target is a result with
// status "absent", as a workspace read reports absence. Scans (list, search) skip entries
// they cannot pin, and an absent scan directory is an empty result, never an error.
//
// Bounds are constants, not policy keys: a list returns at most 50 entries, a read at
// most 64 KiB, a search at most 20 hits with a 200-character excerpt each. A name is one
// basename-safe component; anything with a separator or an escape is SCHEMA_INVALID
// before any path is built (the frozen tool schema enforces the same shape).

import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, type Dirent } from "node:fs";
import { isAbsolute, join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import type { EnvironmentLike } from "../session/paths.js";

const LIST_MAX = 50;
const READ_MAX_BYTES = 64 * 1024;
const SEARCH_MAX_HITS = 20;
const EXCERPT_CHARS = 200;
// A skill description comes from the frontmatter at the head of SKILL.md; only that head
// is read for a listing, and the description itself is capped so one entry stays small.
const SKILL_HEAD_BYTES = 4 * 1024;
const DESCRIPTION_MAX_CHARS = 500;
// The bound on workspace files one kb_search scan may open, so a scan of a large tree
// stays bounded even when nothing matches.
const KB_SCAN_MAX_FILES = 2_000;
// Directories a kb_search walk never descends: VCS internals and installed dependencies
// are not workspace knowledge.
const KB_SKIP_DIRS: Readonly<Record<string, true>> = { ".git": true, node_modules: true };

// One basename-safe component: no separator, no leading dot, no escape. The frozen tool
// schema carries the same pattern for the name parameters.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// One skill a list reports: its directory (or file) name and, when its SKILL.md
// frontmatter carries one, its description.
export interface SkillListItem {
  readonly name: string;
  readonly description?: string;
}

export interface SkillsListValue {
  readonly skills: readonly SkillListItem[];
}

// One named read: the found content capped at the read bound (bytes is the byte length
// of the returned content, truncated says the file held more), or absent.
export type KnowledgeReadValue =
  | {
      readonly status: "found";
      readonly name: string;
      readonly content: string;
      readonly bytes: number;
      readonly truncated: boolean;
    }
  | { readonly status: "absent"; readonly name: string };

// One search hit: for lessons the lesson name lessons_read takes, for kb_search the
// workspace-relative markdown path; the excerpt is at most 200 characters around the
// first match, whitespace-collapsed.
export interface KnowledgeSearchHit {
  readonly name: string;
  readonly excerpt: string;
}

export interface KnowledgeSearchValue {
  readonly hits: readonly KnowledgeSearchHit[];
}

// The skill directories of one host, resolved from the environment an entry edge read.
// REALM_SKILL_DIRS is a colon-separated list; relative or empty entries are ignored.
// Unset (or holding no absolute entry), the defaults are the Omp and agents skill roots
// under an absolute HOME; with no absolute HOME there are no skill directories.
export function resolveSkillDirs(env: EnvironmentLike): readonly string[] {
  const configured = env["REALM_SKILL_DIRS"];
  if (configured !== undefined) {
    const dirs = configured.split(":").filter((entry) => isAbsolute(entry));
    if (dirs.length > 0) {
      return dirs;
    }
  }
  const home = env["HOME"];
  if (home === undefined || !isAbsolute(home)) {
    return [];
  }
  return [
    join(home, ".omp", "agent", "skills"),
    join(home, ".omp", "agent", "managed-skills"),
    join(home, ".agents", "skills"),
  ];
}

// Lists the skills of the given directories: a subdirectory holding SKILL.md, or a flat
// <name>.md file. The first directory that carries a name wins. A query keeps the
// entries whose name or description contains it, case-insensitively. At most 50 entries,
// sorted by name. An absent directory contributes nothing.
export function listSkills(skillDirs: readonly string[], query?: string): SkillsListValue {
  const found = new Map<string, SkillListItem>();
  for (const dir of skillDirs) {
    for (const entry of sortedEntries(dir)) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        const file = join(dir, entry.name, "SKILL.md");
        if (!found.has(entry.name)) {
          const item = skillItemOf(entry.name, file);
          if (item !== undefined) {
            found.set(entry.name, item);
          }
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const name = entry.name.slice(0, -".md".length);
        if (name !== "" && !found.has(name)) {
          const item = skillItemOf(name, join(dir, entry.name));
          if (item !== undefined) {
            found.set(name, item);
          }
        }
      }
    }
  }
  const needle = query?.toLowerCase();
  const items = [...found.values()]
    .filter(
      (item) =>
        needle === undefined ||
        item.name.toLowerCase().includes(needle) ||
        (item.description?.toLowerCase().includes(needle) ?? false),
    )
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return { skills: items.slice(0, LIST_MAX) };
}

// Reads one skill by name: <dir>/<name>/SKILL.md, else the flat <dir>/<name>.md, over
// the directories in order. Absent in every directory is status "absent".
export function readSkill(skillDirs: readonly string[], rawName: string): KnowledgeReadValue {
  const name = safeName(rawName);
  for (const dir of skillDirs) {
    for (const candidate of [join(dir, name, "SKILL.md"), join(dir, `${name}.md`)]) {
      const read = readPinnedStrict(candidate, READ_MAX_BYTES);
      if (read !== undefined) {
        return { status: "found", name, ...read };
      }
    }
  }
  return { status: "absent", name };
}

// Searches the flat markdown lessons of one directory. A hit's name is the file name
// without its .md suffix, the name readLesson takes. At most 20 hits in file order. An
// absent directory is an empty result.
export function searchLessons(lessonsDir: string, query: string): KnowledgeSearchValue {
  const needle = safeQuery(query);
  const hits: KnowledgeSearchHit[] = [];
  for (const entry of sortedEntries(lessonsDir)) {
    if (hits.length >= SEARCH_MAX_HITS) {
      break;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const hit = searchFile(join(lessonsDir, entry.name), entry.name.slice(0, -".md".length), needle);
    if (hit !== undefined) {
      hits.push(hit);
    }
  }
  return { hits };
}

// Reads one lesson by name, with or without its .md suffix.
export function readLesson(lessonsDir: string, rawName: string): KnowledgeReadValue {
  const name = safeName(rawName);
  const file = name.endsWith(".md") ? name : `${name}.md`;
  const read = readPinnedStrict(join(lessonsDir, file), READ_MAX_BYTES);
  return read === undefined ? { status: "absent", name } : { status: "found", name, ...read };
}

// Searches the markdown files under the bound workspace root. The walk never follows a
// symlink (a symlinked entry is skipped, and every read is pinned), never descends a
// dot directory, .git or node_modules, and opens at most KB_SCAN_MAX_FILES files. A
// hit's name is the workspace-relative path. At most 20 hits.
export function searchKb(workspaceRoot: string, query: string): KnowledgeSearchValue {
  const needle = safeQuery(query);
  const hits: KnowledgeSearchHit[] = [];
  const budget = { files: 0 };
  walkKb(workspaceRoot, "", needle, hits, budget);
  return { hits };
}

function walkKb(
  dir: string,
  relDir: string,
  needle: string,
  hits: KnowledgeSearchHit[],
  budget: { files: number },
): void {
  for (const entry of sortedEntries(dir)) {
    if (hits.length >= SEARCH_MAX_HITS || budget.files >= KB_SCAN_MAX_FILES) {
      return;
    }
    const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".") && KB_SKIP_DIRS[entry.name] !== true) {
        walkKb(join(dir, entry.name), rel, needle, hits, budget);
      }
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      budget.files += 1;
      const hit = searchFile(join(dir, entry.name), rel, needle);
      if (hit !== undefined) {
        hits.push(hit);
      }
    }
  }
}

// A name must be one basename-safe component. A separator, a leading dot or any other
// escape shape is SCHEMA_INVALID before a path is built from it.
function safeName(name: string): string {
  if (!SAFE_NAME.test(name) || name === "." || name === "..") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return name;
}

// A search query is a non-empty literal substring (never a pattern), matched
// case-insensitively. The schema bounds its length; an empty one is SCHEMA_INVALID.
function safeQuery(query: string): string {
  if (query === "") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return query.toLowerCase();
}

interface PinnedContent {
  readonly content: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

// The strict pinned read of a named target: absent (ENOENT, ENOTDIR) is undefined; a
// symlink (ELOOP under O_NOFOLLOW), a non-regular file, or any other open failure
// refuses with PATH_ESCAPE, failing closed like lstatIfPresent.
function readPinnedStrict(file: string, maxBytes: number): PinnedContent | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: unknown) {
    const code = errnoOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw makeRealmError("PATH_ESCAPE");
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw makeRealmError("PATH_ESCAPE");
    }
    return captureCapped(fd, maxBytes);
  } finally {
    closeSync(fd);
  }
}

// The scan form of the pinned read: any entry that cannot be pinned (a symlink, a race
// with a writer, an unreadable file) is skipped, never a refusal of the whole scan.
function readPinnedLenient(file: string, maxBytes: number): PinnedContent | undefined {
  try {
    return readPinnedStrict(file, maxBytes);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

// Reads at most maxBytes from the descriptor, plus one further byte to learn whether
// the file held more. The content is decoded as UTF-8; a split multi-byte character at
// the cap decodes as a replacement character, as a capped workspace read returns bytes.
function captureCapped(fd: number, maxBytes: number): PinnedContent {
  const kept: Buffer[] = [];
  let keptBytes = 0;
  let truncated = false;
  const chunk = Buffer.alloc(Math.min(maxBytes + 1, SKILL_HEAD_BYTES));
  for (;;) {
    const want = Math.min(chunk.length, maxBytes + 1 - keptBytes);
    if (want <= 0) {
      truncated = true;
      break;
    }
    const count = readSync(fd, chunk, 0, want, null);
    if (count === 0) {
      break;
    }
    keptBytes += count;
    if (keptBytes > maxBytes) {
      kept.push(Buffer.from(chunk.subarray(0, count - (keptBytes - maxBytes))));
      truncated = true;
      break;
    }
    kept.push(Buffer.from(chunk.subarray(0, count)));
  }
  const bytes = Buffer.concat(kept);
  return { content: bytes.toString("utf8"), bytes: bytes.length, truncated };
}

// The entries of one directory in name order. An absent or unreadable directory (a file
// in its place included) yields no entries: absence is an empty result, never an error.
function sortedEntries(dir: string): Dirent[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error: unknown) {
    const code = errnoOf(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") {
      return [];
    }
    throw error;
  }
  return entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

// One list item from a skill file's head, or undefined when the file cannot be pinned
// (an absent SKILL.md makes its directory no skill at all).
function skillItemOf(name: string, file: string): SkillListItem | undefined {
  const read = readPinnedLenient(file, SKILL_HEAD_BYTES);
  if (read === undefined) {
    return undefined;
  }
  const description = frontmatterDescription(read.content);
  return description === undefined ? { name } : { name, description };
}

// The description of a leading YAML frontmatter block: a plain value, or the indented
// continuation lines of a folded (>) or literal (|) block, joined with spaces. Anything
// else yields no description; this reads one key, it is not a YAML parser.
function frontmatterDescription(content: string): string | undefined {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return undefined;
  }
  const lines = content.split("\n").slice(1);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "---" || line.trim() === "...") {
      return undefined;
    }
    const match = /^description:[ \t]*(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const value = (match[1] ?? "").trim();
    if (value !== ">" && value !== ">-" && value !== "|" && value !== "|-" && value !== "") {
      return capDescription(value);
    }
    const parts: string[] = [];
    for (const continuation of lines.slice(index + 1)) {
      if (!/^[ \t]/.test(continuation)) {
        break;
      }
      parts.push(continuation.trim());
    }
    const joined = parts.join(" ").trim();
    return joined === "" ? undefined : capDescription(joined);
  }
  return undefined;
}

function capDescription(description: string): string {
  return description.length <= DESCRIPTION_MAX_CHARS
    ? description
    : description.slice(0, DESCRIPTION_MAX_CHARS);
}

// One file's hit for a lowercased literal needle, or undefined. The scan reads the read
// cap of the file, so a match past 64 KiB is not reported.
function searchFile(file: string, name: string, needleLower: string): KnowledgeSearchHit | undefined {
  const read = readPinnedLenient(file, READ_MAX_BYTES);
  if (read === undefined) {
    return undefined;
  }
  const at = read.content.toLowerCase().indexOf(needleLower);
  if (at < 0) {
    return undefined;
  }
  return { name, excerpt: excerptAround(read.content, at) };
}

// At most 200 characters around a match offset, whitespace runs collapsed to one space.
function excerptAround(content: string, at: number): string {
  const start = Math.max(0, at - 80);
  return content.slice(start, start + EXCERPT_CHARS).replace(/\s+/g, " ").trim().slice(0, EXCERPT_CHARS);
}
