// Host-side artefact export through quarantine (CF-REALM-12). The daemon copies a workspace file into the quarantine
// store, scans that copy, and delivers only those bytes once substrate records the release. A flagged copy waits for an
// operator; a delivery never overwrites a different file.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { openCanonical } from "../fs/canonicalize.js";
import { assertCredentialAccess, relPathOf } from "../fs/credentials.js";
import type { PinnedRoot } from "../fs/root.js";
import { recordOf, type DataplaneClient, type StoredRecord } from "../knowledge/dataplane-client.js";
import type { Logger } from "../observe/logger.js";
import { scanArtefact } from "./artefact-scan.js";

export interface ExportDeps {
  readonly stateDir: string;
  readonly client: DataplaneClient;
  readonly logger: Logger;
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

export function createExports(deps: ExportDeps): Exports {
  const { client, logger } = deps;
  const dir = join(deps.stateDir, "quarantine");
  const blobOf = (digest: string): string => join(dir, `${digest}.blob`);
  const heldOf = (key: string): string => join(dir, `${sha(key)}.json`);

  function held(): Held[] {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names.filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Held);
  }

  // Removes an artefact, and its bytes once no other artefact holds them.
  function discard(item: Held): void {
    rmSync(heldOf(item.key), { force: true });
    if (!held().some((other) => other.digest === item.digest)) {
      rmSync(blobOf(item.digest), { force: true });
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
    const parent = dirname(destination);
    mkdirSync(parent, { recursive: true });
    // A symlink in the way could lead out of the destinations the policy allowed.
    if (realpathSync(parent) !== parent) {
      return false;
    }
    const temp = `${destination}.realm-${item.digest.slice(0, 16)}`;
    rmSync(temp, { force: true });
    writeFileSync(temp, quarantined(item), { flag: "wx", mode: 0o600 });
    try {
      linkSync(temp, destination);
      return true;
    } catch {
      return sha(readFileSync(destination)) === item.digest;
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
      const key = recordOf(
        await client.create(FEATURE, {
          sessionId: request.sessionId,
          path: request.path,
          digest,
          bytes: content.length,
          destination,
          ...(request.retentionSeconds === undefined ? {} : { retentionSeconds: request.retentionSeconds }),
        }),
      ).key;
      const item: Held = { key, sessionId: request.sessionId, digest, destination };
      writeFileSync(heldOf(key), JSON.stringify(item), { mode: 0o600 });
      const { record, findings, delivered } = await advance(item);
      return { artefact: key, digest, state: record.state, findings, delivered };
    },
    async tick() {
      for (const item of held()) {
        try {
          await advance(item);
        } catch {
          logger.warn("dataplane.artefact_tick_failed", { sessionId: item.sessionId });
        }
      }
    },
  };
}
