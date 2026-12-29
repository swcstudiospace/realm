// Host-side artefact export through quarantine (CF-REALM-12). The daemon copies a workspace file into the quarantine
// store, scans that copy, and delivers only those bytes once substrate records the release. A flagged copy waits for an
// operator; a delivery never overwrites a different file.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { openCanonical } from "../fs/canonicalize.js";
import { assertCredentialAccess, relPathOf } from "../fs/credentials.js";
import type { PinnedRoot } from "../fs/root.js";
import { recordOf, type DataplaneClient, type StoredRecord } from "../knowledge/dataplane-client.js";
import type { Logger } from "../observe/logger.js";
import { scanArtefact } from "./artefact-scan.js";
import { readStateRecords, writeStateRecord } from "./state-records.js";

export interface ExportDeps {
  readonly stateDir: string;
  readonly client: DataplaneClient;
  readonly logger: Logger;
  // When it answers true a tick in progress winds down instead of emitting further writes.
  readonly isStopped?: () => boolean;
}

export interface ExportRequest {
  readonly sessionId: string;
  readonly boundRoot: PinnedRoot;
  readonly credentialAllow: readonly string[];
  readonly path: string;
  readonly destination: string;
  readonly retentionSeconds?: number;
}

export interface ExportResult {
  readonly artefact: string;
  readonly digest: string;
  readonly state: string;
  readonly findings: readonly string[];
  readonly delivered: boolean;
}

export interface Exports {
  export(request: ExportRequest): Promise<ExportResult>;
  tick(): Promise<void>;
}

interface Held {
  readonly key: string;
  readonly sessionId: string;
  readonly digest: string;
  readonly destination: string;
}

const FEATURE = "CF-REALM-12";
const MAX_ARTEFACT_BYTES = 32 * 1024 * 1024;

const sha = (content: Buffer | string): string => createHash("sha256").update(content).digest("hex");

// The bytes of a workspace file, under the same containment and credential checks as a read.
function workspaceBytes(request: ExportRequest): Buffer {
  const opened = openCanonical(request.boundRoot, request.path);
  if (opened.status === "absent") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  try {
    assertCredentialAccess(relPathOf(request.boundRoot, opened), request.credentialAllow);
    const stat = fstatSync(opened.fd);
    if (!stat.isFile() || stat.size > MAX_ARTEFACT_BYTES) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return readFileSync(opened.fd);
  } finally {
    closeSync(opened.fd);
  }
}

// Creates the missing directories of a destination one level at a time, and stops at anything on the way that is not a
// plain directory: a symlink could lead out of the destinations the policy allowed, so nothing is made beyond one.
function makeDirectories(dir: string): boolean {
  // A ".." component is refused outright, never resolved lexically: after a symlink it names a
  // different directory than the lexical parent, so no ancestor check may be trusted for it.
  // Split on either separator, on every platform: a destination spelling its escapes
  // with the other platform's separator must not slip the refusal past dirname recursion.
  if (dir.split(/[\\/]+/).includes("..")) {
    return false;
  }
  const parent = dirname(dir);
  if (parent !== dir && !makeDirectories(parent)) {
    return false;
  }
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    try {
      mkdirSync(dir);
      // Re-verify after creation: a component swapped for a symlink during creation must not be trusted.
      return lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  }
}

// Whether the destination is a regular file holding exactly these bytes. Anything else there is left alone and unread: a
// FIFO would block the daemon, and a link is not the file that was asked for.
function holds(destination: string, digest: string): boolean {
  let fd: number;
  try {
    fd = openSync(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_ARTEFACT_BYTES && sha(readFileSync(fd)) === digest;
  } finally {
    closeSync(fd);
  }
}

export function createExports(deps: ExportDeps): Exports {
  const { client, logger } = deps;
  const dir = join(deps.stateDir, "quarantine");
  const blobOf = (digest: string): string => join(dir, `${digest}.blob`);
  const heldOf = (key: string): string => join(dir, `${sha(key)}.json`);
  // Exports that have written their bytes and not yet recorded who holds them, per digest.
  const writing = new Map<string, number>();

  function held(): { readonly items: readonly Held[]; readonly damaged: boolean } {
    let damaged = false;
    const items = readStateRecords<Held>(
      dir,
      (value) => ["key", "sessionId", "digest", "destination"].every((name) => typeof value[name] === "string"),
      () => {
        damaged = true;
        logger.warn("dataplane.state_record_unreadable");
      },
    );
    return { items, damaged };
  }

  // Removes bytes no artefact holds. An unreadable held file may be the holder, so then they stay.
  function prune(digest: string): void {
    const { items, damaged } = held();
    if (!damaged && !writing.has(digest) && !items.some((item) => item.digest === digest)) {
      rmSync(blobOf(digest), { force: true });
    }
  }

  function discard(item: Held): void {
    rmSync(heldOf(item.key), { force: true });
    prune(item.digest);
  }

  // What a process that died between writing bytes and recording their holder left behind.
  function sweep(items: readonly Held[]): void {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const kept = new Set([...items.map((item) => item.digest), ...writing.keys()].map((digest) => `${digest}.blob`));
    for (const name of names) {
      if (name.endsWith(".tmp") || (name.endsWith(".blob") && !kept.has(name))) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }

  function quarantined(item: Held): Buffer {
    const content = readFileSync(blobOf(item.digest));
    if (sha(content) !== item.digest) {
      throw makeRealmError("WRITE_NOT_ATOMIC");
    }
    return content;
  }

  // Copies the quarantined bytes to the destination. A destination that already holds them is left as it is.
  function deliver(item: Held): boolean {
    const { destination } = item;
    if (!makeDirectories(dirname(destination))) {
      return false;
    }
    const temp = `${destination}.realm-${item.digest.slice(0, 16)}`;
    rmSync(temp, { force: true });
    writeFileSync(temp, quarantined(item), { flag: "wx", mode: 0o600 });
    // Re-resolve every parent component immediately before linking (as the pre-quarantine code did):
    // a directory swapped for a symlink after makeDirectories must not receive the bytes.
    if (!makeDirectories(dirname(destination))) {
      rmSync(temp, { force: true });
      return false;
    }
    try {
      linkSync(temp, destination);
      return true;
    } catch {
      return holds(destination, item.digest);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  // Moves one held artefact as far as it can go without an operator.
  async function advance(item: Held): Promise<{ readonly record: StoredRecord; readonly findings: readonly string[]; readonly delivered: boolean }> {
    let record = await client.get(FEATURE, item.key);
    if (record === undefined) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    if (record.state === "quarantined") {
      record = recordOf(await client.act(FEATURE, item.key, "claim"));
    }
    let findings: readonly string[] = [];
    if (record.state === "scanning") {
      findings = scanArtefact(quarantined(item));
      const reply = await client.act(FEATURE, item.key, findings.length > 0 ? "flag" : "release", { scannedDigest: item.digest, findings });
      // A release the policy refuses keeps the artefact held, to be tried again.
      record = reply.record ?? record;
    }
    let delivered = false;
    if (record.state === "released") {
      delivered = deliver(item);
      if (delivered) {
        await client.emit(item.sessionId, "note", "artefact delivered", { action: "realm.artefact.delivered", artefact: item.key, digest: item.digest });
        discard(item);
      } else {
        logger.warn("dataplane.artefact_destination_taken", { sessionId: item.sessionId });
      }
    } else if (record.state === "destroyed") {
      discard(item);
    }
    return { record, findings, delivered };
  }

  return {
    async export(request) {
      const { destination } = request;
      if (!isAbsolute(destination) || normalize(destination) !== destination || destination.endsWith("/")) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const content = workspaceBytes(request);
      const digest = sha(content);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${blobOf(digest)}.tmp`, content, { mode: 0o600 });
      renameSync(`${blobOf(digest)}.tmp`, blobOf(digest));
      writing.set(digest, (writing.get(digest) ?? 0) + 1);
      let item: Held | undefined;
      let recorded = false;
      let failure: unknown;
      let hasFailure = false;
      try {
        const { key } = recordOf(
          await client.create(FEATURE, {
            sessionId: request.sessionId,
            path: request.path,
            digest,
            bytes: content.length,
            destination,
            ...(request.retentionSeconds === undefined ? {} : { retentionSeconds: request.retentionSeconds }),
          }),
        );
        item = { key, sessionId: request.sessionId, digest, destination };
        writeStateRecord(heldOf(key), item);
        recorded = true;
      } catch (error: unknown) {
        failure = error;
        hasFailure = true;
      }
      const others = (writing.get(digest) ?? 1) - 1;
      if (others === 0) {
        writing.delete(digest);
      } else {
        writing.set(digest, others);
      }
      if (item === undefined) {
        // No substrate record was created: a refused or failed export leaves no bytes.
        prune(digest);
      } else if (!recorded) {
        // Substrate now references this digest: never prune the bytes from under it.
        // Retry once; on success suppress the original failure and proceed to advance().
        // On a second failure do NOT resurrect the writing marker (nothing would ever
        // decrement it, leaking the blob forever): the next sweep reclaims it.
        try {
          writeStateRecord(heldOf(item.key), item);
          recorded = true;
          failure = undefined;
          hasFailure = false;
        } catch {
          // Held record still unwritten; sweep will reclaim the orphaned blob.
        }
      }
      if (hasFailure) {
        throw failure;
      }
      // Reaching here means the try block completed, so item and its held record exist.
      const heldItem = item as Held;
      const { record, findings, delivered } = await advance(heldItem);
      return { artefact: heldItem.key, digest, state: record.state, findings, delivered };
    },
    async tick() {
      const { items, damaged } = held();
      if (!damaged) {
        sweep(items);
      }
      for (const item of items) {
        if (deps.isStopped?.() === true) {
          return;
        }
        try {
          await advance(item);
        } catch {
          logger.warn("dataplane.artefact_tick_failed", { sessionId: item.sessionId });
        }
      }
    },
  };
}
