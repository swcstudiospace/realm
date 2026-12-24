// The issuance register of binding receipts (Realm 20 fix-forward FF-R-11). A receipt's window is stamped with the issuer's wall
// clock, and a wall clock steps: a verifier whose clock was rewound honours a receipt past its ttl, and one whose clock jumped forward
// refuses a fresh one. The register is the issuer's own record of when each receipt was issued, on CLOCK_MONOTONIC (the clock that
// never steps, shared by every process of the boot, src/session/lease-monotonic.ts), so a seam measures a receipt's age against
// what the daemon's host recorded, not against the wall clock alone.
//
// One file per receipt, <stateDir>/receipts/<sessionId>/<receipt digest>.json (directories mode 0700, files 0600, atomic writes),
// so concurrent issuers never rewrite each other's records. Each record is sealed with the daemon key (src/session/state-seal.ts),
// so an edit made without the key (a record moved to another receipt, a rewound monotonic stamp) reads as no record. A record of
// another boot carries no usable monotonic reading, and the receipt's wall window stands alone for it. The register is bounded:
// issuing a receipt drops every record older than its retention (the longest ttl plus the largest leeway) and, per session, the
// oldest records beyond MAX_RECORDS_PER_SESSION. A same-user process that can read the daemon key can write a record it likes: the
// register is a bound against clock steps, not against the daemon's own user.

import { closeSync, fstatSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import {
  BINDING_RECEIPT_MAX_SKEW_SECONDS,
  BINDING_RECEIPT_MAX_TTL_SECONDS,
  type BindingReceipt,
  type IssuanceLookup,
  type IssuanceReading,
} from "../core/binding-receipt.js";
import { isBootId } from "../core/lease-contract.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "./paths.js";
import type { MonotonicSource } from "./lease.js";
import type { StateSealer } from "./state-seal.js";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const RECORD_SUFFIX = ".json";
const SEAL_DOMAIN = "realm-receipt-issuance";
const RECORD_SCHEMA = 1;
const RECORD_FIELDS = "bootId,digest,issuedAt,monotonicMs,schema,seal,sessionId,ttlSeconds";
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SEAL_PATTERN = /^[0-9a-f]{128}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
// The most records the register keeps for one session, and the most session directories one pruning pass visits: the bound of the
// register, not a limit of honest use (a receipt lives at most an hour).
const MAX_RECORDS_PER_SESSION = 64;
const MAX_SESSION_DIRECTORIES = 256;
// How long a record is kept past its ttl: the largest leeway a seam may apply, so a record never leaves before the receipt it
// bounds can still be presented.
const RETENTION_PAD_MS = BINDING_RECEIPT_MAX_SKEW_SECONDS * 1000;

// What the register keeps of one issuance.
interface IssuanceRecord {
  readonly sessionId: string;
  readonly digest: string;
  readonly issuedAt: string;
  readonly ttlSeconds: number;
  readonly bootId: string;
  readonly monotonicMs: number;
}

function sealPayloadOf(record: IssuanceRecord): Readonly<Record<string, unknown>> {
  return {
    schema: RECORD_SCHEMA,
    sessionId: record.sessionId,
    digest: record.digest,
    issuedAt: record.issuedAt,
    ttlSeconds: record.ttlSeconds,
    bootId: record.bootId,
    monotonicMs: record.monotonicMs,
  };
}

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

// The stats of path, or null when it does not exist; any other failure propagates (an unreadable parent is not proof of no record).
function statIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function isPrivateDirectory(stats: Stats): boolean {
  return !stats.isSymbolicLink() && stats.isDirectory() && (stats.mode & 0o777) === DIRECTORY_MODE;
}

function isPrivateFile(stats: Stats): boolean {
  return stats.isFile() && (stats.mode & 0o777) === FILE_MODE && stats.uid === (process.getuid?.() ?? stats.uid);
}

// The record a file holds, shape-checked but not yet sealed-checked; undefined when it is not a well-formed record of this session
// and digest.
function recordFrom(text: string, sessionId: string, digest: string): { readonly record: IssuanceRecord; readonly seal: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const fields = parsed as Record<string, unknown>;
  const { schema, seal, sessionId: recordedSession, digest: recordedDigest, issuedAt, ttlSeconds, bootId, monotonicMs } = fields;
  if (
    Object.keys(fields).sort().join(",") !== RECORD_FIELDS ||
    schema !== RECORD_SCHEMA ||
    typeof seal !== "string" ||
    !SEAL_PATTERN.test(seal) ||
    recordedSession !== sessionId ||
    recordedDigest !== digest ||
    typeof issuedAt !== "string" ||
    !ISO_PATTERN.test(issuedAt) ||
    Number.isNaN(Date.parse(issuedAt)) ||
    typeof ttlSeconds !== "number" ||
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > BINDING_RECEIPT_MAX_TTL_SECONDS ||
    !isBootId(bootId) ||
    typeof monotonicMs !== "number" ||
    !Number.isSafeInteger(monotonicMs) ||
    monotonicMs < 0
  ) {
    return undefined;
  }
  return { record: { sessionId, digest, issuedAt, ttlSeconds, bootId, monotonicMs }, seal };
}

// The register of one state directory. clock is the wall clock (only used to age out a record of another boot); monotonic is the
// time source a record is stamped with and measured on; sealer seals and checks the records.
export class ReceiptRegister {
  readonly #dir: string;
  readonly #clock: () => Date;
  readonly #monotonic: MonotonicSource;
  readonly #sealer: StateSealer;

  constructor(stateDir: string, clock: () => Date, monotonic: MonotonicSource, sealer: StateSealer) {
    this.#dir = join(stateDir, "receipts");
    this.#clock = clock;
    this.#monotonic = monotonic;
    this.#sealer = sealer;
  }

  // Records that the receipt was issued now. Throws when the record cannot be written (the issuer then hands out no receipt: a
  // credential the register does not hold would be refused at every seam that has the register). Also prunes.
  record(receipt: Pick<BindingReceipt, "sessionId" | "digest" | "issuedAt" | "ttlSeconds">): void {
    if (!isSessionId(receipt.sessionId) || !DIGEST_PATTERN.test(receipt.digest)) {
      throw new Error("receipt register: the receipt names an id outside the bounded shape");
    }
    const monotonicMs = Math.floor(this.#monotonic.nowMs());
    if (!Number.isSafeInteger(monotonicMs) || monotonicMs < 0) {
      throw new Error("receipt register: the monotonic clock gave no usable reading");
    }
    const record: IssuanceRecord = {
      sessionId: receipt.sessionId,
      digest: receipt.digest,
      issuedAt: receipt.issuedAt,
      ttlSeconds: receipt.ttlSeconds,
      bootId: this.#monotonic.bootId,
      monotonicMs,
    };
    const seal = this.#sealer.seal(SEAL_DOMAIN, sealPayloadOf(record));
    const sessionDir = join(this.#dir, receipt.sessionId);
    mkdirSync(sessionDir, { recursive: true, mode: DIRECTORY_MODE });
    for (const dir of [this.#dir, sessionDir]) {
      const stats = statIfPresent(dir);
      if (stats === null || !isPrivateDirectory(stats)) {
        throw new Error("receipt register: the register directory is not a private real directory");
      }
    }
    this.#prune(receipt.sessionId);
    const target = join(bindRoot(sessionDir).realPath, `${receipt.digest}${RECORD_SUFFIX}`);
    const text = `${JSON.stringify({ schema: RECORD_SCHEMA, ...record, seal }, null, 2)}\n`;
    atomicWriteFile(target, text, { expectedPriorSha256: observeSha256(target) });
  }

  // The lookup for one session. Any record that is absent, unreadable, not private, not sealed by this daemon's key or of another
  // session is "not registered": the register never reports an issuance it cannot vouch for.
  lookupFor(sessionId: string): IssuanceLookup {
    return (digest) => this.reading(sessionId, digest);
  }

  reading(sessionId: string, digest: string): IssuanceReading {
    const text = this.#readRecordText(sessionId, digest);
    if (text === undefined) {
      return { registered: false };
    }
    const parsed = recordFrom(text, sessionId, digest);
    if (parsed === undefined || !this.#sealHolds(parsed.record, parsed.seal)) {
      return { registered: false };
    }
    const { record } = parsed;
    if (record.bootId !== this.#monotonic.bootId) {
      return { registered: true, elapsedMs: undefined };
    }
    return { registered: true, elapsedMs: Math.max(0, this.#monotonic.nowMs() - record.monotonicMs) };
  }

  // The text of a record file, or undefined when it cannot be had.
  #readRecordText(sessionId: string, digest: string): string | undefined {
    if (!isSessionId(sessionId) || !DIGEST_PATTERN.test(digest)) {
      return undefined;
    }
    try {
      const sessionDir = join(this.#dir, sessionId);
      for (const dir of [this.#dir, sessionDir]) {
        const stats = statIfPresent(dir);
        if (stats === null || !isPrivateDirectory(stats)) {
          return undefined;
        }
      }
      const opened = openCanonical(bindRoot(sessionDir), `${digest}${RECORD_SUFFIX}`);
      if (opened.status === "absent") {
        return undefined;
      }
      try {
        return isPrivateFile(fstatSync(opened.fd)) ? readFileSync(opened.fd, "utf8") : undefined;
      } finally {
        closeSync(opened.fd);
      }
    } catch {
      // A register that cannot be read vouches for nothing: the receipt reads as not registered and is refused.
      return undefined;
    }
  }

  #sealHolds(record: IssuanceRecord, seal: string): boolean {
    try {
      return this.#sealer.holds(SEAL_DOMAIN, sealPayloadOf(record), seal);
    } catch {
      // No readable daemon key: no record can be vouched for.
      return false;
    }
  }

  // Drops the records past their retention in every session directory (up to the bound), and the oldest records of the issuing
  // session beyond the per-session bound. A record that is not a well-formed record of its own file name is dropped too: it
  // cannot bound any receipt.
  #prune(issuingSession: string): void {
    const nowWallMs = this.#clock().getTime();
    const nowMonoMs = this.#monotonic.nowMs();
    const names = readdirSync(this.#dir).filter((name) => isSessionId(name)).sort().slice(0, MAX_SESSION_DIRECTORIES);
    if (!names.includes(issuingSession)) {
      names.push(issuingSession);
    }
    for (const sessionId of names) {
      const sessionDir = join(this.#dir, sessionId);
      const stats = statIfPresent(sessionDir);
      if (stats === null || !isPrivateDirectory(stats)) {
        continue;
      }
      const kept: { readonly file: string; readonly issuedMs: number }[] = [];
      for (const file of readdirSync(sessionDir).filter((name) => name.endsWith(RECORD_SUFFIX)).sort()) {
        const digest = file.slice(0, -RECORD_SUFFIX.length);
        const text = DIGEST_PATTERN.test(digest) ? this.#readRecordText(sessionId, digest) : undefined;
        const parsed = text === undefined ? undefined : recordFrom(text, sessionId, digest);
        const record = parsed?.record;
        const issuedMs = record === undefined ? Number.NaN : Date.parse(record.issuedAt);
        const ageMs =
          record === undefined
            ? Number.NaN
            : record.bootId === this.#monotonic.bootId
              ? nowMonoMs - record.monotonicMs
              : nowWallMs - issuedMs;
        if (record === undefined || ageMs >= record.ttlSeconds * 1000 + RETENTION_PAD_MS) {
          this.#remove(sessionDir, file);
        } else {
          kept.push({ file, issuedMs });
        }
      }
      if (sessionId === issuingSession && kept.length >= MAX_RECORDS_PER_SESSION) {
        // The record about to be written takes the last place.
        kept.sort((first, second) => first.issuedMs - second.issuedMs);
        for (const old of kept.slice(0, kept.length - MAX_RECORDS_PER_SESSION + 1)) {
          this.#remove(sessionDir, old.file);
        }
      }
    }
  }

  #remove(sessionDir: string, file: string): void {
    try {
      unlinkSync(join(sessionDir, file));
    } catch (error: unknown) {
      if (errnoOf(error) !== "ENOENT") {
        throw error;
      }
    }
  }
}
