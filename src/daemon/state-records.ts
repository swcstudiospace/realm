// The daemon's data plane state files: one JSON record per file, replaced atomically. A file that cannot be read as a
// whole record is reported and skipped, so one damaged file does not stop the work on the others.

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../knowledge/dataplane-client.js";

export function writeStateRecord(file: string, value: object): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function readStateRecords<T>(dir: string, complete: (value: Record<string, unknown>) => boolean, unreadable: () => void): T[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error: unknown) {
    // ENOENT (before the first record is ever written) is empty, not damaged.
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    // A directory that cannot be listed may hold records: damaged, not empty.
    unreadable();
    return [];
  }
  const records: T[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isRecord(value) && complete(value)) {
        records.push(value as T);
        continue;
      }
    } catch {
      // Reported below, like a record with members missing.
    }
    unreadable();
  }
  return records;
}
