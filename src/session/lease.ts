// The session lease store (Realm 20, E5, SPE-51389). Each session has one record at <stateDir>/leases/<sessionId>.lease.json
// holding its fencing counter and its lease (src/core/lease-contract.ts), and optionally the receipt of its last wedge
// reap at <sessionId>.reap.json. The directory is mode 0700, each file mode 0600, and every write is atomic (the record
// store's primitive). The lease record carries a seal (FF-L-10, src/session/state-seal.ts): a tag over its canonical content,
// the counter included, made with the daemon's own key, so an edit made without the key (a lowered counter, a changed holder) is a
// LEASE_STORE_FAILED, recovered through the owner's `realm lease recover`. A same-user process that can read the key file can
// reseal a record it edits: the seal is tamper evidence, not a boundary against the daemon's own user. The counter is the highest fencing token ever issued for the session: it only grows, it is written
// in the same atomic write as the lease it numbers, and the record is never deleted, so a token is never issued twice,
// not across releases and not across daemon restarts.
//
// The daemon is the only writer of the state directory (it owns the control socket), and every operation here is
// synchronous, so one process cannot interleave two acquires: the second sees the first's lease. Fail closed: a record
// that cannot be read, parsed or verified, a directory that is not a private real directory, and a write that does not
// land are all LEASE_STORE_FAILED, never a silent "no lease".

import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import {
  decideFence,
  isBootId,
  isFencingToken,
  isLeaseHolder,
  isLeaseLive,
  isReapReceipt,
  leaseMaxLifeMs,
  leaseNowMs,
  type LeaseGrant,
  type LeaseMonotonic,
  type LeaseRecord,
  type LeaseState,
  type MonotonicReading,
  type ReapReceipt,
} from "../core/lease-contract.js";
import type { LeasePolicy } from "../contract/validate.js";
import { atomicWriteFile, observeSha256, sha256Hex, syncDirectory } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "./paths.js";
import { stateSealerOver, type StateSealer } from "./state-seal.js";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const LEASE_SUFFIX = ".lease.json";
const REAP_SUFFIX = ".reap.json";

// The file name of one reap's own receipt: the fenced token orders the reaps, and the receipt digest (which covers reapedAt)
// keeps a retry of the same fence from overwriting the journal an earlier intent line names.
function reapJournalName(receipt: ReapReceipt): string {
  return `${receipt.sessionId}.reap-${String(receipt.fencedToken)}-${receipt.digest}.json`;
}

const STATE_SCHEMA = 1;
const STATE_FIELDS = "counter,lease,schema,sessionId";
const STATE_FIELDS_SEALED = "counter,lease,mac,schema,sessionId";
// The domain of the lease record's seal: the record family, so its tag is never a tag of another record.
const SEAL_DOMAIN = "realm-lease-record";
const MAC_PATTERN = /^[0-9a-f]{128}$/;
const LEASE_FIELDS = "acquiredAt,expiresAt,holder,lastHeartbeatAt,status,token,ttlMs";
const LEASE_FIELDS_MONOTONIC = "acquiredAt,expiresAt,holder,lastHeartbeatAt,monotonic,status,token,ttlMs";
const MONOTONIC_FIELDS = "bootId,heartbeatMs";
// The most records one listing reads. The key space is the sessions ever leased, so this bounds a doctor pass, not honest use.
const MAX_LISTED_LEASES = 4096;
// Written in the lease directory once the records of a store older than the seal have been sealed. It never runs twice.
const SEALED_MARKER = ".sealed";
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function leasesDirOf(stateDir: string): string {
  return join(stateDir, "leases");
}

// What a fence changed: the driver it fenced and the counter after it. previousToken is the token the driver held.
export interface FenceOutcome {
  readonly holder: string;
  readonly previousToken: number;
  readonly fencedToken: number;
  readonly lastHeartbeatAt: string;
}

// What a recovery did: recovered is false when the record was readable (nothing was touched). Otherwise the unreadable record was
// moved aside under quarantinedAs and the session's counter restarted at counterFloor, which is above every token a past record
// could hold.
export interface LeaseRecovery {
  readonly recovered: boolean;
  readonly counterFloor?: number;
  readonly quarantinedAs?: string;
}

// The records of a listing: the readable states, and the session ids whose records could not be read or verified.
export interface LeaseListing {
  readonly states: readonly LeaseState[];
  readonly unreadable: readonly string[];
  readonly truncated: boolean;
}

// Every store failure carries the one catalogue code, with the underlying catalogue code (when it had one) as the cause.
function storeFailure(error: unknown): RealmError {
  if (error instanceof RealmError && error.code === "LEASE_STORE_FAILED") {
    return error;
  }
  return makeRealmError("LEASE_STORE_FAILED", error instanceof RealmError ? error.code : undefined);
}

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

// The stats of path, or null when it does not exist. Any other failure is a store failure: an unreadable parent is not
// proof that there is no lease.
function statIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return null;
    }
    throw storeFailure(error);
  }
}

// The lease directory must be a real directory, not a link, at mode 0700.
function assertPrivateDirectory(stats: Stats): void {
  if (stats.isSymbolicLink() || !stats.isDirectory() || (stats.mode & 0o777) !== DIRECTORY_MODE) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
}

// A lease file must be a regular file at mode 0600, owned by the user that runs the daemon (FF-L-10): a record another user could write
// or that a link replaced is not trusted, and the store fails closed on it.
function assertPrivateFile(stats: Stats): void {
  const owner = process.getuid?.() ?? stats.uid;
  if (!stats.isFile() || (stats.mode & 0o777) !== FILE_MODE || stats.uid !== owner) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

// The monotonic stamp of a lease record: exactly a boot id and a non-negative whole number of milliseconds.
function monotonicFrom(value: unknown): LeaseMonotonic {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  const fields = value as Record<string, unknown>;
  const { bootId, heartbeatMs } = fields;
  if (
    Object.keys(fields).sort().join(",") !== MONOTONIC_FIELDS ||
    !isBootId(bootId) ||
    typeof heartbeatMs !== "number" ||
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < 0
  ) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  return { bootId, heartbeatMs };
}

function leaseFrom(value: unknown, counter: number): LeaseRecord | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields).sort().join(",");
  if (keys !== LEASE_FIELDS && keys !== LEASE_FIELDS_MONOTONIC) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  const { holder, token, status, ttlMs, acquiredAt, lastHeartbeatAt, expiresAt } = fields;
  if (
    !isLeaseHolder(holder) ||
    !isFencingToken(token) ||
    token > counter ||
    (status !== "held" && status !== "fenced") ||
    typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    !isIso(acquiredAt) ||
    !isIso(lastHeartbeatAt) ||
    !isIso(expiresAt)
  ) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  return {
    holder,
    token,
    status,
    ttlMs,
    acquiredAt,
    lastHeartbeatAt,
    expiresAt,
    ...(keys === LEASE_FIELDS_MONOTONIC ? { monotonic: monotonicFrom(fields["monotonic"]) } : {}),
  };
}

// A parsed record, the seal it carries (undefined for a record written before the seal existed) and the hash of the bytes it
// was read from, which the next save expects to replace.
interface ParsedState {
  readonly state: LeaseState;
  readonly mac: string | undefined;
  readonly sha256: string;
}

// What the seal covers: every member of the record except the seal itself.
function sealPayloadOf(state: LeaseState): Readonly<Record<string, unknown>> {
  return { schema: state.schema, sessionId: state.sessionId, counter: state.counter, lease: state.lease };
}

// The exact field set and the field types; anything else is a store failure.
function stateFrom(text: string, sessionId: string): ParsedState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  const fields = parsed as Record<string, unknown>;
  const keys = Object.keys(fields).sort().join(",");
  if (keys !== STATE_FIELDS && keys !== STATE_FIELDS_SEALED) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  const { schema, sessionId: recorded, counter, lease, mac } = fields;
  if (schema !== STATE_SCHEMA || recorded !== sessionId || typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  if (keys === STATE_FIELDS_SEALED && (typeof mac !== "string" || !MAC_PATTERN.test(mac))) {
    throw makeRealmError("LEASE_STORE_FAILED");
  }
  return {
    state: { schema: STATE_SCHEMA, sessionId, counter, lease: leaseFrom(lease, counter) },
    mac: typeof mac === "string" ? mac : undefined,
    sha256: sha256Hex(text),
  };
}

function requireSessionId(sessionId: string): void {
  if (!isSessionId(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// The monotonic time source of the lease store: a clock that never steps (CLOCK_MONOTONIC) and the id of the boot it counts from. Its
// readings are only comparable within one boot, so each lease heartbeat is stamped with both.
export interface MonotonicSource {
  readonly bootId: string;
  readonly nowMs: () => number;
}

export class LeaseStore {
  readonly #dir: string;
  readonly #clock: () => Date;
  readonly #monotonic: MonotonicSource | undefined;
  readonly #sealer: StateSealer;

  // clock is the wall clock (the stamps a status shows). monotonic, when given, is what lease expiry and heartbeat age are measured
  // on (leaseNowMs); absent, they are measured on the wall clock alone. sealer seals and checks the lease record (FF-L-10); absent,
  // it is the state directory's daemon key.
  constructor(stateDir: string, clock: () => Date, monotonic?: MonotonicSource, sealer?: StateSealer) {
    this.#dir = leasesDirOf(stateDir);
    this.#clock = clock;
    this.#monotonic = monotonic;
    this.#sealer = sealer ?? stateSealerOver(stateDir);
  }

  // The instant at which the lease is judged, in the frame of its own wall stamps: monotonic time since its last heartbeat when it
  // carries a stamp of this boot, the wall clock otherwise. Expiry and heartbeat age are measured against this, never against the
  // bare wall clock.
  nowMsFor(lease: LeaseRecord | null): number {
    const reading: MonotonicReading | null =
      this.#monotonic === undefined ? null : { bootId: this.#monotonic.bootId, ms: this.#monotonic.nowMs() };
    return leaseNowMs(lease, this.#clock().getTime(), reading);
  }

  // The monotonic stamp of a heartbeat happening now, or nothing when the store has no source.
  #stamp(): { readonly monotonic?: LeaseMonotonic } {
    if (this.#monotonic === undefined) {
      return {};
    }
    const heartbeatMs = Math.floor(this.#monotonic.nowMs());
    if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 0) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    return { monotonic: { bootId: this.#monotonic.bootId, heartbeatMs } };
  }

  // The stored state for a session, or null when it was never leased. A record that cannot be read, parsed or verified against
  // its seal throws LEASE_STORE_FAILED; so does a record with no seal (sealLegacy seals the records of an older store once, at
  // daemon start, so a record that lost its seal afterwards is refused, not trusted).
  read(sessionId: string): LeaseState | null {
    return this.#load(sessionId)?.state ?? null;
  }

  // The verified record with the hash of its bytes: every change carries that hash to its save, so a record replaced since it
  // was read is never overwritten.
  #load(sessionId: string): ParsedState | null {
    const parsed = this.#readParsed(sessionId);
    if (parsed === null) {
      return null;
    }
    if (parsed.mac === undefined || !this.#sealHolds(parsed.state, parsed.mac)) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    return parsed;
  }

  // Seals every readable record that has no seal yet (written before the seal existed): the one trust-on-first-use step of the
  // upgrade, run by the daemon at start so a lease in force across the upgrade stays readable. It runs once per state directory:
  // a marker records that it has, and a later call seals nothing. A record that cannot be parsed is left alone (the doctor
  // reports it, `realm lease recover` repairs it). Returns how many records it sealed.
  sealLegacy(): number {
    if (this.#readText(SEALED_MARKER) !== null) {
      return 0;
    }
    const stats = statIfPresent(this.#dir);
    if (stats === null) {
      // No directory yet: write no marker. A record an older binary creates later must still be sealable at a later
      // start, not permanently refused because a marker landed before any record existed.
      return 0;
    }
    assertPrivateDirectory(stats);
    let names: string[];
    try {
      names = readdirSync(this.#dir).filter((name) => name.endsWith(LEASE_SUFFIX)).sort();
    } catch (error: unknown) {
      throw storeFailure(error);
    }
    let sealed = 0;
    // A record left unsealed below (unparseable, vanished mid-scan, or beyond the listing bound) keeps the marker
    // unwritten, so a later start retries it instead of refusing it forever.
    let skipped = names.length > MAX_LISTED_LEASES;
    for (const name of names.slice(0, MAX_LISTED_LEASES)) {
      const sessionId = name.slice(0, -LEASE_SUFFIX.length);
      if (!isSessionId(sessionId)) {
        continue;
      }
      let parsed: ParsedState | null;
      try {
        parsed = this.#readParsed(sessionId);
      } catch (error: unknown) {
        if (error instanceof RealmError && error.code === "LEASE_STORE_FAILED") {
          skipped = true;
          continue;
        }
        throw error;
      }
      if (parsed === null) {
        skipped = true;
      } else if (parsed.mac === undefined) {
        this.#save(parsed.state, parsed.sha256);
        sealed += 1;
      }
    }
    if (!skipped) {
      this.#writeText(SEALED_MARKER, "", null);
    }
    return sealed;
  }

  #readParsed(sessionId: string): ParsedState | null {
    requireSessionId(sessionId);
    const text = this.#readText(`${sessionId}${LEASE_SUFFIX}`);
    return text === null ? null : stateFrom(text, sessionId);
  }

  // Whether mac is the daemon's seal of the state. A key that cannot be read is a store failure, never a pass.
  #sealHolds(state: LeaseState, mac: string): boolean {
    try {
      return this.#sealer.holds(SEAL_DOMAIN, sealPayloadOf(state), mac);
    } catch (error: unknown) {
      throw storeFailure(error);
    }
  }

  // The typed recovery of a lease record that cannot be read or verified (FF-L-10): the record is kept aside under a second name
  // (for the operator, never read again) and atomically replaced by a fresh record, so there is no instant without a record. The
  // fresh record has no lease and a counter floor that is the wall clock in
  // milliseconds, which exceeds any counter a record could hold, so no token issued before the damage is issued again. A readable
  // record is left alone (recovered false). A lease directory that is not private is not recoverable here and stays
  // LEASE_STORE_FAILED: the damage is then the directory's, not one record's.
  recover(sessionId: string): LeaseRecovery {
    requireSessionId(sessionId);
    const stats = statIfPresent(this.#dir);
    if (stats === null) {
      return { recovered: false };
    }
    assertPrivateDirectory(stats);
    const fileName = `${sessionId}${LEASE_SUFFIX}`;
    const recordStats = statIfPresent(join(this.#dir, fileName));
    if (recordStats === null) {
      // A crash between setting a non-regular record aside and installing the staged
      // one leaves no record, but the staged record (or only its quarantine) remains.
      // Install/rebuild the counter-floor record instead of reporting no lease.
      const staged = `${sessionId}.lease.recovering`;
      const stagedPresent = statIfPresent(join(this.#dir, staged)) !== null;
      let quarantines: string[] = [];
      try {
        quarantines = readdirSync(this.#dir)
          .filter((name) => name.startsWith(`${sessionId}.lease.quarantine-`))
          .sort();
      } catch (error: unknown) {
        throw storeFailure(error);
      }
      if (!stagedPresent && quarantines.length === 0) {
        return { recovered: false };
      }
      // The floor is the largest numeric quarantine suffix, not the lexicographically last name: with different digit
      // lengths (quarantine-999, quarantine-10000) the lexicographic last need not be the largest, and a smaller floor
      // could reissue a token a past record already issued.
      let quarantinedAs = quarantines.at(-1);
      let namedFloor: number | undefined;
      for (const name of quarantines) {
        const suffix = Number(name.slice(name.lastIndexOf("-") + 1));
        if (Number.isSafeInteger(suffix) && (namedFloor === undefined || suffix > namedFloor)) {
          namedFloor = suffix;
          quarantinedAs = name;
        }
      }
      try {
        const dir = bindRoot(this.#dir).realPath;
        if (stagedPresent) {
          let floor: number | undefined;
          try {
            const parsed = stateFrom(readFileSync(join(dir, staged), "utf8"), sessionId);
            if (parsed.mac !== undefined && this.#sealHolds(parsed.state, parsed.mac) && parsed.state.lease === null) {
              floor = parsed.state.counter;
            }
          } catch {
            floor = undefined;
          }
          if (floor !== undefined) {
            renameSync(join(dir, staged), join(dir, fileName));
            syncDirectory(dir);
            return { recovered: true, counterFloor: floor, ...(quarantinedAs === undefined ? {} : { quarantinedAs }) };
          }
          rmSync(join(dir, staged), { force: true });
        }
        const counterFloor = Math.max(this.#clock().getTime(), namedFloor ?? 0);
        if (!Number.isSafeInteger(counterFloor) || counterFloor < 1) {
          throw makeRealmError("LEASE_STORE_FAILED");
        }
        this.#writeText(staged, this.#sealedText({ schema: STATE_SCHEMA, sessionId, counter: counterFloor, lease: null }), null);
        renameSync(join(dir, staged), join(dir, fileName));
        syncDirectory(dir);
        return { recovered: true, counterFloor, ...(quarantinedAs === undefined ? {} : { quarantinedAs }) };
      } catch (error: unknown) {
        throw storeFailure(error);
      }
    }
    const unreadable = ((): boolean => {
      try {
        this.read(sessionId);
        return false;
      } catch (error: unknown) {
        if (error instanceof RealmError && error.code === "LEASE_STORE_FAILED") {
          return true;
        }
        throw error;
      }
    })();
    if (!unreadable) {
      return { recovered: false };
    }
    const counterFloor = this.#clock().getTime();
    if (!Number.isSafeInteger(counterFloor) || counterFloor < 1) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    const quarantinedAs = `${sessionId}.lease.quarantine-${String(counterFloor)}`;
    // Sealed and written beside the record first: a key or disk failure leaves the damaged record, and its counter, in place.
    const staged = `${sessionId}.lease.recovering`;
    const text = this.#sealedText({ schema: STATE_SCHEMA, sessionId, counter: counterFloor, lease: null });
    let dir: string | undefined;
    try {
      dir = bindRoot(this.#dir).realPath;
      rmSync(join(dir, staged), { force: true });
      this.#writeText(staged, text, null);
      if (recordStats.isFile()) {
        linkSync(join(dir, fileName), join(dir, quarantinedAs));
        renameSync(join(dir, staged), join(dir, fileName));
      } else {
        // A directory (or other non-regular record) cannot be hard-linked: rename it aside, then rename the staged
        // record in, restoring it aside if the second rename fails.
        renameSync(join(dir, fileName), join(dir, quarantinedAs));
        try {
          renameSync(join(dir, staged), join(dir, fileName));
        } catch (error: unknown) {
          renameSync(join(dir, quarantinedAs), join(dir, fileName));
          throw error;
        }
      }
      syncDirectory(dir);
    } catch (error: unknown) {
      if (dir !== undefined) {
        // Keep the staged record when no record is in place (a failed rollback after
        // setting a non-regular record aside): the next recover() installs it.
        let recordPresent = true;
        try {
          recordPresent = statIfPresent(join(dir, fileName)) !== null;
        } catch {
          recordPresent = true;
        }
        if (recordPresent) {
          rmSync(join(dir, staged), { force: true });
        }
      }
      throw storeFailure(error);
    }
    return { recovered: true, counterFloor, quarantinedAs };
  }

  // Takes the lease of a session for a holder. While another holder's lease is live this is LEASE_HELD, so of two concurrent
  // acquires exactly one wins, and so does a second acquire by the same holder label (it renews with its token, never by acquiring). A fenced
  // lease is SESSION_FENCED whoever asks: the fence is the wedge detector's decision, it ends only with the session (the reap, or
  // down), and an acquire that cleared it would un-fence a session whose reap is pending or failed. Any other acquire (no lease,
  // an expired lease) issues the next token of the session and persists it with the
  // lease in one atomic write. above (a loop crew, src/session/crew.ts) raises the floor: the issued token is greater than both
  // the session's counter and above, so a token issued to the next member of a crew exceeds every token the crew has issued. The
  // counter then holds the issued token, so per-session tokens stay strictly increasing.
  acquire(sessionId: string, holder: string, policy: LeasePolicy, above = 0): LeaseGrant {
    requireSessionId(sessionId);
    if (!isLeaseHolder(holder)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const now = this.#clock();
    const nowMs = now.getTime();
    const loaded = this.#load(sessionId);
    const state: LeaseState = loaded?.state ?? { schema: STATE_SCHEMA, sessionId, counter: 0, lease: null };
    const held = state.lease;
    if (held !== null && held.status === "fenced") {
      throw makeRealmError("SESSION_FENCED");
    }
    // A live lease is held whoever asks, the holder's own label included: the label is public (status prints it), so an acquire
    // that handed the live token to a matching label would hand the credential to any caller (FF-L-2). The holder renews with its token.
    if (isLeaseLive(held, this.nowMsFor(held))) {
      throw makeRealmError("LEASE_HELD");
    }
    const token = Math.max(state.counter, above) + 1;
    if (!Number.isSafeInteger(token)) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    const lease: LeaseRecord = {
      holder,
      token,
      status: "held",
      ttlMs: policy.ttlMs,
      acquiredAt: now.toISOString(),
      lastHeartbeatAt: now.toISOString(),
      expiresAt: new Date(nowMs + policy.ttlMs).toISOString(),
      ...this.#stamp(),
    };
    this.#save({ ...state, counter: token, lease }, loaded?.sha256 ?? null);
    return grantOf(sessionId, lease, policy);
  }

  // The holder's heartbeat: extends the lease to now plus its ttl. A different token, an unknown holder, no lease and an
  // expired lease are all LEASE_STALE_TOKEN (an expired lease is acquired again, never revived); a fenced lease is
  // SESSION_FENCED.
  renew(sessionId: string, holder: string, token: number, policy: LeasePolicy): LeaseGrant {
    const { state, lease, sha256 } = this.#heldBy(sessionId, holder, token);
    const now = this.#clock();
    const judgedAt = this.nowMsFor(lease);
    // A lease past its maximum life is not renewed either: it ends at the bound and the next acquire takes the session (FF-L-5).
    if (judgedAt >= Date.parse(lease.expiresAt) || judgedAt >= Date.parse(lease.acquiredAt) + leaseMaxLifeMs(policy)) {
      throw makeRealmError("LEASE_STALE_TOKEN");
    }
    return this.#renewed(state, lease, sha256, now, policy);
  }

  // Frees the lease at the holder's request. The counter is kept, so the released token can never be issued again.
  release(sessionId: string, holder: string, token: number): void {
    const { state, sha256 } = this.#heldBy(sessionId, holder, token);
    this.#save({ ...state, lease: null }, sha256);
  }

  // Fences the held lease of a session: the counter advances and the lease is marked fenced, so every token the driver holds
  // is stale and a tokenless caller is told the session is fenced. Idempotent: fencing a fenced lease reports the same
  // outcome, so a reap that failed after the fence can be retried. Null when the session has no lease to fence.
  fence(sessionId: string): FenceOutcome | null {
    const loaded = this.#load(sessionId);
    const lease = loaded?.state.lease ?? null;
    if (loaded === null || lease === null) {
      return null;
    }
    const { state, sha256 } = loaded;
    if (lease.status === "fenced") {
      return { holder: lease.holder, previousToken: lease.token, fencedToken: state.counter, lastHeartbeatAt: lease.lastHeartbeatAt };
    }
    const fencedToken = state.counter + 1;
    if (!Number.isSafeInteger(fencedToken)) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    this.#save({ ...state, counter: fencedToken, lease: { ...lease, status: "fenced" } }, sha256);
    return { holder: lease.holder, previousToken: lease.token, fencedToken, lastHeartbeatAt: lease.lastHeartbeatAt };
  }

  // Ends the lease of a session whose life ended (down, a wedge reap, a fresh admission): the lease is cleared, and the
  // counter stays. A session that was never leased writes nothing.
  end(sessionId: string): void {
    const loaded = this.#load(sessionId);
    if (loaded !== null && loaded.state.lease !== null) {
      this.#save({ ...loaded.state, lease: null }, loaded.sha256);
    }
  }

  // Applies the fence decision to one call that wants to mutate the session: returns when it may proceed, throws the code
  // the decision names otherwise (LEASE_HELD, LEASE_STALE_TOKEN or SESSION_FENCED), and throws LEASE_STORE_FAILED when the
  // record cannot be read.
  check(sessionId: string, presented: number | undefined): void {
    const state = this.read(sessionId);
    const decision = decideFence(state, this.nowMsFor(state?.lease ?? null), presented);
    if (decision !== "ok") {
      throw makeRealmError(decision);
    }
  }

  // For a caller that acts for the session without being a lease participant (the git credential broker answers the sandbox's
  // own git, whatever driver holds the lease): refuses with SESSION_FENCED while the lease is fenced, and with LEASE_STORE_FAILED
  // when the record cannot be read.
  checkNotFenced(sessionId: string): void {
    if (this.read(sessionId)?.lease?.status === "fenced") {
      throw makeRealmError("SESSION_FENCED");
    }
  }

  // Records the receipt of a wedge reap beside the lease record, so status can return it after the session is gone.
  // Every reap keeps its own file (<sessionId>.reap-<fenced token>-<receipt digest>.json) beside the latest one, so an earlier
  // receipt can still be verified after a later reap, and a retried reap of the same fence never overwrites an earlier journal.
  writeReap(receipt: ReapReceipt): void {
    this.journalReap(receipt);
    this.#writeText(`${receipt.sessionId}${REAP_SUFFIX}`, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  // Writes only the receipt's own file: the journal of a reap that is about to run. The latest-receipt file, which status reads,
  // is written when the reap completes (writeReap).
  journalReap(receipt: ReapReceipt): void {
    requireSessionId(receipt.sessionId);
    this.#writeText(reapJournalName(receipt), `${JSON.stringify(receipt, null, 2)}\n`);
  }

  // The receipt of the last wedge reap of a session, or null. A record that is not a well-formed receipt of this session is
  // LEASE_STORE_FAILED.
  readReap(sessionId: string): ReapReceipt | null {
    requireSessionId(sessionId);
    const text = this.#readText(`${sessionId}${REAP_SUFFIX}`);
    if (text === null) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    if (!isReapReceipt(parsed) || parsed.sessionId !== sessionId) {
      throw makeRealmError("LEASE_STORE_FAILED");
    }
    return parsed;
  }

  // Every recorded lease, for the doctor. A record that cannot be read is listed by id, never skipped.
  list(): LeaseListing {
    const stats = statIfPresent(this.#dir);
    if (stats === null) {
      return { states: [], unreadable: [], truncated: false };
    }
    assertPrivateDirectory(stats);
    let names: string[];
    try {
      names = readdirSync(this.#dir).filter((name) => name.endsWith(LEASE_SUFFIX)).sort();
    } catch (error: unknown) {
      throw storeFailure(error);
    }
    const states: LeaseState[] = [];
    const unreadable: string[] = [];
    for (const name of names.slice(0, MAX_LISTED_LEASES)) {
      const sessionId = name.slice(0, -LEASE_SUFFIX.length);
      if (!isSessionId(sessionId)) {
        unreadable.push(name.slice(0, 64));
        continue;
      }
      try {
        const state = this.read(sessionId);
        if (state !== null) {
          states.push(state);
        }
      } catch (error: unknown) {
        if (!(error instanceof RealmError) || error.code !== "LEASE_STORE_FAILED") {
          throw error;
        }
        unreadable.push(sessionId);
      }
    }
    return { states, unreadable, truncated: names.length > MAX_LISTED_LEASES };
  }

  // The lease a holder presented a token for, or the refusal: no lease or a different holder or token is stale, a fenced
  // lease is fenced.
  #heldBy(sessionId: string, holder: string, token: number): { readonly state: LeaseState; readonly lease: LeaseRecord; readonly sha256: string } {
    requireSessionId(sessionId);
    if (!isLeaseHolder(holder) || !isFencingToken(token)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const loaded = this.#load(sessionId);
    const lease = loaded?.state.lease ?? null;
    if (loaded === null || lease === null) {
      throw makeRealmError("LEASE_STALE_TOKEN");
    }
    if (lease.status === "fenced") {
      throw makeRealmError("SESSION_FENCED");
    }
    if (lease.holder !== holder || lease.token !== token) {
      throw makeRealmError("LEASE_STALE_TOKEN");
    }
    return { state: loaded.state, lease, sha256: loaded.sha256 };
  }

  #renewed(state: LeaseState, lease: LeaseRecord, sha256: string, now: Date, policy: LeasePolicy): LeaseGrant {
    // Rebuilt field by field: the heartbeat's own monotonic stamp replaces the old one, or removes it when the store has no source.
    const renewed: LeaseRecord = {
      holder: lease.holder,
      token: lease.token,
      status: lease.status,
      ttlMs: lease.ttlMs,
      acquiredAt: lease.acquiredAt,
      lastHeartbeatAt: now.toISOString(),
      // The heartbeat extends the lease by one ttl, but never past the lease's maximum life.
      expiresAt: new Date(Math.min(now.getTime() + lease.ttlMs, Date.parse(lease.acquiredAt) + leaseMaxLifeMs(policy))).toISOString(),
      ...this.#stamp(),
    };
    this.#save({ ...state, lease: renewed }, sha256);
    return grantOf(state.sessionId, renewed, policy);
  }

  #save(state: LeaseState, priorSha256: string | null): void {
    this.#writeText(`${state.sessionId}${LEASE_SUFFIX}`, this.#sealedText(state), priorSha256);
  }

  #sealedText(state: LeaseState): string {
    let mac: string;
    try {
      mac = this.#sealer.seal(SEAL_DOMAIN, sealPayloadOf(state));
    } catch (error: unknown) {
      throw storeFailure(error);
    }
    return `${JSON.stringify({ ...state, mac }, null, 2)}\n`;
  }

  // Reads one file of the lease directory, or null when the directory or the file does not exist.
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
        assertPrivateFile(fstatSync(opened.fd));
        return readFileSync(opened.fd, "utf8");
      } finally {
        closeSync(opened.fd);
      }
    } catch (error: unknown) {
      throw storeFailure(error);
    }
  }

  // priorSha256 is the hash of the content the caller loaded (null: it saw no file). Absent, the file is a whole value derived
  // from nothing on disk, such as a receipt, and replaces whatever is there.
  #writeText(fileName: string, text: string, priorSha256?: string | null): void {
    try {
      mkdirSync(this.#dir, { recursive: true, mode: DIRECTORY_MODE });
      const stats = statIfPresent(this.#dir);
      if (stats === null) {
        throw makeRealmError("LEASE_STORE_FAILED");
      }
      assertPrivateDirectory(stats);
      const target = join(bindRoot(this.#dir).realPath, fileName);
      atomicWriteFile(target, text, { expectedPriorSha256: priorSha256 === undefined ? observeSha256(target) : priorSha256 });
    } catch (error: unknown) {
      throw storeFailure(error);
    }
  }
}

function grantOf(sessionId: string, lease: LeaseRecord, policy: LeasePolicy): LeaseGrant {
  return {
    sessionId,
    holder: lease.holder,
    token: lease.token,
    ttlMs: lease.ttlMs,
    heartbeatMs: policy.heartbeatMs,
    acquiredAt: lease.acquiredAt,
    lastHeartbeatAt: lease.lastHeartbeatAt,
    expiresAt: lease.expiresAt,
  };
}
