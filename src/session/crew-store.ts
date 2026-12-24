// The loop-crew record store (Realm 20, E13). Each crew has one record at <stateDir>/crews/<crewId>.crew.json
// (src/core/crew-contract.ts): its members in pipeline order, the member that holds the pipeline, the highest fencing token the
// crew has issued and the history of handoff receipts. The directory is mode 0700, each file mode 0600, and every write is atomic
// (the record store's primitive). A dissolved crew's record is kept, never deleted, so its history and the snapshots it names
// stay citable.
//
// The daemon is the only writer of the state directory and every operation here is synchronous, so one process cannot interleave
// two writes. Fail closed: a record that cannot be read, parsed or verified, a directory that is not a private real directory and
// a write that does not land are typed refusals (SCHEMA_INVALID for a record that is not a record, WRITE_NOT_ATOMIC for a write
// that did not land), never a silent "no crew".

import { closeSync, lstatSync, mkdirSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { isCrewId, isCrewRecord, type CrewRecord } from "../core/crew-contract.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { atomicWriteFile, sha256Hex } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";

const DIRECTORY_MODE = 0o700;
const RECORD_SUFFIX = ".crew.json";
// The most records one listing reads. The key space is the crews ever created, so this bounds a listing, not honest use.
const MAX_LISTED_CREWS = 1024;

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

// The stats of path, or null when it does not exist. Any other failure is a refusal: an unreadable parent is not proof that there
// is no crew.
function statIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return null;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// The crew directory must be a real directory, not a link, at mode 0700.
function assertPrivateDirectory(stats: Stats): void {
  if (stats.isSymbolicLink() || !stats.isDirectory() || (stats.mode & 0o777) !== DIRECTORY_MODE) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// The records of a listing: the readable ones, and the ids whose records could not be read or verified.
export interface CrewRecordListing {
  readonly records: readonly CrewRecord[];
  readonly unreadable: readonly string[];
}

export class CrewStore {
  readonly #dir: string;

  constructor(stateDir: string) {
    this.#dir = join(stateDir, "crews");
  }

  // The stored record of a crew, or null when it was never created. A record that cannot be read or verified throws SCHEMA_INVALID.
  read(crewId: string): CrewRecord | null {
    return this.load(crewId).record;
  }

  // The record with the hash of the bytes it was read from, which a change passes back to write; both null when the crew was
  // never created.
  load(crewId: string): { readonly record: CrewRecord | null; readonly sha256: string | null } {
    if (!isCrewId(crewId)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const text = this.#readText(`${crewId}${RECORD_SUFFIX}`);
    if (text === null) {
      return { record: null, sha256: null };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (!isCrewRecord(parsed) || parsed.crewId !== crewId) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { record: parsed, sha256: sha256Hex(text) };
  }

  // Replaces the record of a crew atomically. The caller has already decided the new record; the write is the commit.
  // expectedPriorSha256 is what load returned (null for a new crew): a record changed since then is not overwritten.
  write(record: CrewRecord, expectedPriorSha256: string | null): string {
    try {
      mkdirSync(this.#dir, { recursive: true, mode: DIRECTORY_MODE });
      const stats = statIfPresent(this.#dir);
      if (stats === null) {
        throw makeRealmError("WRITE_NOT_ATOMIC");
      }
      assertPrivateDirectory(stats);
      const target = join(bindRoot(this.#dir).realPath, `${record.crewId}${RECORD_SUFFIX}`);
      const text = `${JSON.stringify(record, null, 2)}\n`;
      atomicWriteFile(target, text, { expectedPriorSha256 });
      return sha256Hex(text);
    } catch (error: unknown) {
      throw error instanceof RealmError && error.code === "SCHEMA_INVALID" ? error : makeRealmError("WRITE_NOT_ATOMIC", error instanceof RealmError ? error.code : undefined);
    }
  }

  // Every recorded crew. A record that cannot be read is listed by id, never skipped, so a caller that must not miss a member (the
  // membership rule, the lease retention) can refuse on it.
  list(): CrewRecordListing {
    const stats = statIfPresent(this.#dir);
    if (stats === null) {
      return { records: [], unreadable: [] };
    }
    assertPrivateDirectory(stats);
    let names: string[];
    try {
      names = readdirSync(this.#dir).filter((name) => name.endsWith(RECORD_SUFFIX)).sort();
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const records: CrewRecord[] = [];
    const unreadable: string[] = [];
    for (const name of names.slice(0, MAX_LISTED_CREWS)) {
      const crewId = name.slice(0, -RECORD_SUFFIX.length);
      if (!isCrewId(crewId)) {
        unreadable.push(name.slice(0, 64));
        continue;
      }
      try {
        const record = this.read(crewId);
        if (record !== null) {
          records.push(record);
        }
      } catch (error: unknown) {
        if (!(error instanceof RealmError) || error.code !== "SCHEMA_INVALID") {
          throw error;
        }
        unreadable.push(crewId);
      }
    }
    return { records, unreadable };
  }

  // The sessions that are members of an active crew, each with the crew that holds it. An unreadable record or a directory that
  // cannot be listed is a refusal: a member that cannot be seen cannot be proven free.
  activeMembers(): ReadonlyMap<string, string> {
    const { records, unreadable } = this.list();
    if (unreadable.length > 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const members = new Map<string, string>();
    for (const record of records) {
      if (record.status === "active") {
        for (const member of record.members) {
          members.set(member.sessionId, record.crewId);
        }
      }
    }
    return members;
  }

  #readText(fileName: string): string | null {
    const stats = statIfPresent(this.#dir);
    if (stats === null) {
      return null;
    }
    assertPrivateDirectory(stats);
    try {
      const opened = openCanonical(bindRoot(this.#dir), fileName);
      if (opened.status === "absent") {
        return null;
      }
      try {
        return readFileSync(opened.fd, "utf8");
      } finally {
        closeSync(opened.fd);
      }
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
}
