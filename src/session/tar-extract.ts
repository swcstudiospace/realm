// A bounded, contained extractor for the tar stream `git archive` writes (Realm 20, E14: the clean room built from a git ref).
// The stream is untrusted content, so the extractor creates only what it can prove safe: regular files, directories and
// symbolic links; no hard link, device or other entry; no absolute or `..` path; nothing below a link it created; a file is
// created exclusively and without following a link. It reads ustar headers and the pax extended headers `git archive` uses
// for long paths, and it is bounded in total bytes and in entries. It reads no environment and spawns nothing.

import { constants } from "node:fs";
import { chmod, mkdir, open, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeRealmError } from "../core/errors.js";

const BLOCK = 512;
// The most bytes of file content one archive may extract, and the most entries it may hold.
const TAR_MAX_EXTRACT_BYTES = 512 * 1024 * 1024;
const TAR_MAX_ENTRIES = 200_000;
const DIR_MODE = 0o700;
const MODE_BITS = 0o777;

interface PaxRecords {
  path?: string;
  linkpath?: string;
}

interface TarEntry {
  readonly name: string;
  readonly type: "file" | "directory" | "symlink";
  readonly mode: number;
  readonly size: number;
  readonly linkTarget: string;
  readonly dataOffset: number;
  readonly next: number;
}

function ascii(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function octal(buffer: Buffer, start: number, end: number): number {
  const text = ascii(buffer, start, end).trim();
  if (!/^[0-7]+$/.test(text)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let index = offset; index < offset + BLOCK; index += 1) {
    if (buffer[index] !== 0) {
      return false;
    }
  }
  return true;
}

function checksumMatches(buffer: Buffer, offset: number): boolean {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (buffer[offset + index] ?? 0);
  }
  return sum === octal(buffer, offset + 148, offset + 156);
}

// The records of a pax extended header: "<length> <key>=<value>\n" each, the length counting the whole record.
function parsePax(data: Buffer): PaxRecords {
  const records: PaxRecords = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const length = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const text = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = text.indexOf("=");
    if (equals !== -1) {
      const key = text.slice(0, equals);
      const value = text.slice(equals + 1);
      if (key === "path") {
        records.path = value;
      } else if (key === "linkpath") {
        records.linkpath = value;
      }
    }
    offset += length;
  }
  return records;
}

// A relative path with no empty, "." or ".." segment, no NUL and no leading slash. A trailing slash (a directory) is dropped.
function safeRelativePath(raw: string): string {
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (trimmed === "" || trimmed.startsWith("/") || trimmed.includes("\0")) {
    throw makeRealmError("PATH_ESCAPE");
  }
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw makeRealmError("PATH_ESCAPE");
    }
  }
  return trimmed;
}

// Reads the next entry that creates something, skipping a pax global header and applying a pax extended header to the entry
// that follows it. Returns undefined at the end of the archive.
function nextEntry(buffer: Buffer, start: number): TarEntry | undefined {
  let offset = start;
  let pending: PaxRecords = {};
  while (offset + BLOCK <= buffer.length) {
    if (isZeroBlock(buffer, offset)) {
      return undefined;
    }
    if (!checksumMatches(buffer, offset)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const size = octal(buffer, offset + 124, offset + 136);
    const flag = String.fromCharCode(buffer[offset + 156] ?? 0x30);
    const dataOffset = offset + BLOCK;
    const next = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    if (dataOffset + size > buffer.length) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (flag === "g") {
      offset = next;
      continue;
    }
    if (flag === "x") {
      pending = parsePax(buffer.subarray(dataOffset, dataOffset + size));
      offset = next;
      continue;
    }
    const prefix = ascii(buffer, offset + 345, offset + 500);
    const headerName = ascii(buffer, offset, offset + 100);
    const name = pending.path ?? (prefix === "" ? headerName : `${prefix}/${headerName}`);
    const mode = octal(buffer, offset + 100, offset + 108) & MODE_BITS;
    if (flag === "0" || flag === "\0") {
      return { name: safeRelativePath(name), type: "file", mode, size, linkTarget: "", dataOffset, next };
    }
    if (flag === "5") {
      return { name: safeRelativePath(name), type: "directory", mode, size: 0, linkTarget: "", dataOffset, next };
    }
    if (flag === "2") {
      const target = pending.linkpath ?? ascii(buffer, offset + 157, offset + 257);
      if (target === "" || target.includes("\0")) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return { name: safeRelativePath(name), type: "symlink", mode, size: 0, linkTarget: target, dataOffset, next };
    }
    // A hard link, a device, a FIFO or any other entry is refused, never skipped: the copy must be the whole tree.
    throw makeRealmError("POLICY_DENIED");
  }
  return undefined;
}

// Extracts the archive into the existing, empty destination directory. Nothing is created outside it. Returns the number of
// entries created.
export async function extractTar(archive: Buffer, destination: string): Promise<number> {
  const links = new Set<string>();
  const seen = new Set<string>();
  const directories: Array<{ readonly path: string; readonly mode: number }> = [];
  let total = 0;
  let count = 0;
  let offset = 0;
  for (;;) {
    const entry = nextEntry(archive, offset);
    if (entry === undefined) {
      break;
    }
    offset = entry.next;
    count += 1;
    total += entry.size;
    if (count > TAR_MAX_ENTRIES || total > TAR_MAX_EXTRACT_BYTES) {
      throw makeRealmError("POLICY_DENIED");
    }
    // A path named twice would let a later entry reach through the earlier one (a link, then a directory of that name).
    if (seen.has(entry.name)) {
      throw makeRealmError("PATH_ESCAPE");
    }
    seen.add(entry.name);
    // Nothing is created below a link this extraction made: a path that names one as an ancestor would write through it.
    const segments = entry.name.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      if (links.has(segments.slice(0, depth).join("/"))) {
        throw makeRealmError("PATH_ESCAPE");
      }
    }
    const target = join(destination, entry.name);
    if (entry.type === "directory") {
      await mkdir(target, { recursive: true, mode: DIR_MODE });
      directories.push({ path: target, mode: entry.mode });
    } else if (entry.type === "symlink") {
      await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
      await symlink(entry.linkTarget, target);
      links.add(entry.name);
    } else {
      await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
      const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await handle.writeFile(archive.subarray(entry.dataOffset, entry.dataOffset + entry.size));
        await handle.chmod(entry.mode);
      } finally {
        await handle.close();
      }
    }
  }
  // Directories get their recorded mode last, deepest first, with the owner's rwx kept so the copy can always be removed.
  for (const directory of directories.reverse()) {
    await chmod(directory.path, directory.mode | DIR_MODE);
  }
  return count;
}
