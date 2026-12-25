// The manifest of a checkpoint (checkpoint.ts): its entry types, the strict parser of a manifest read from disk, and the
// durable write of a new one. A manifest is the content identity of a checkpoint and the last thing a snapshot writes, so
// the file is published whole: the text goes to a temporary file in the checkpoint directory, is synced, then renamed to
// `manifest.json`, and the directory and its parent are synced. A crash therefore leaves no manifest or a complete one, never
// a torn one, and a lineage node (lineage.ts) written after this returns never describes a manifest that is not on disk.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeRealmError } from "../core/errors.js";

export const MODE_BITS = 0o7777;
export const MANIFEST_SCHEMA = 1;
export const MANIFEST_FILE = "manifest.json";
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PRIVATE_FILE_MODE = 0o600;


export interface ManifestEntry {
  readonly path: string;
  readonly type: "file" | "directory" | "symlink";
  readonly mode: number;
  // Byte length for a file or a link (the target's length); zero for a directory.
  readonly size: number;
  readonly linkTarget?: string;
  readonly sha256?: string;
}

export interface CheckpointManifest {
  readonly schema: 1;
  readonly entries: readonly ManifestEntry[];
}

// Untrusted JSON read from disk. Each field is checked with typeof before it is used.
interface RawManifest {
  readonly schema?: unknown;
  readonly entries?: unknown;
}

interface RawEntry {
  readonly path?: unknown;
  readonly type?: unknown;
  readonly mode?: unknown;
  readonly size?: unknown;
  readonly linkTarget?: unknown;
  readonly sha256?: unknown;
}

// A manifest read from disk is untrusted. Every path must stay inside the tree, so a restore cannot write outside it.
export function parseManifest(text: string): CheckpointManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof value !== "object" || value === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { schema, entries } = value as RawManifest;
  if (schema !== MANIFEST_SCHEMA || !Array.isArray(entries)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { schema: MANIFEST_SCHEMA, entries: entries.map(parseEntry) };
}

function parseEntry(value: unknown): ManifestEntry {
  if (typeof value !== "object" || value === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { path, type, mode, size, linkTarget, sha256 } = value as RawEntry;
  if (typeof path !== "string" || !isSafeRelativePath(path)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > MODE_BITS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (type === "file") {
    if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256) || linkTarget !== undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { path, type, mode, size, sha256 };
  }
  if (type === "symlink") {
    if (typeof linkTarget !== "string" || sha256 !== undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { path, type, mode, size, linkTarget };
  }
  if (type === "directory" && size === 0 && linkTarget === undefined && sha256 === undefined) {
    return { path, type, mode, size };
  }
  throw makeRealmError("SCHEMA_INVALID");
}

function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/")) {
    return false;
  }
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== ".." && !segment.includes("\0"));
}

// Flushes a directory's entries to disk, so a file created, renamed or removed in it survives a crash.
export async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Publishes the manifest of a snapshot whose tree is already durable: temporary file, sync, rename, then the checkpoint
// directory and its parent are synced. The caller bounds the call.
export function writeManifestDurably(checkpointDir: string, manifest: CheckpointManifest): Promise<void> {
  return writeManifestBytesDurably(checkpointDir, `${JSON.stringify(manifest, null, 2)}\n`);
}

// writeManifestDurably for a manifest copied byte for byte from another checkpoint, so its content digest is unchanged.
export async function writeManifestBytesDurably(checkpointDir: string, bytes: string | Uint8Array): Promise<void> {
  const temp = join(checkpointDir, `${MANIFEST_FILE}.tmp-${randomBytes(8).toString("hex")}`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, join(checkpointDir, MANIFEST_FILE));
  await syncDirectory(checkpointDir);
  await syncDirectory(dirname(checkpointDir));
}
