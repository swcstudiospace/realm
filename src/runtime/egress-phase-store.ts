// The persisted egress phase of one session (Realm 20, E10): <stateDir>/egress-phase/<sessionId>.json, mode 0600 in a 0700
// directory, replaced atomically so a reader never sees half a record. PhaseEgressContracts (egress-contract.ts) is the only
// writer. A daemon restart, an adoption or a down and up that rebuilds the session handle reads the record back, so the
// session does not silently return to the initial (usually the widest) phase.
//
// The record holds two phases: `phase`, the contract in force, and `sandboxPhase`, the phase whose rules the session's sandbox
// network policy was rendered from at its create (null when no sandbox was rendered from these contracts). They differ after
// a switch, because the pinned OpenShell CLI has no verb to change the policy of a running sandbox; the difference is what
// the egress-phase reply reports as unapplied.
//
// The phase is hash-chained with the switch audit (FF-C-2). Each change of `phase` makes a new link: `seq` counts the switches,
// `prev` is the digest of the link before it (the genesis digest of the initial phase for the first) and `digest` is the
// canonical digest over the session, phase, seq and prev. The egress.phase.end result line of the switch carries that digest as
// its sha256, so a record with seq above zero is read back only when the session's audit chain verifies and holds that line
// (src/audit/receipt-anchor.ts): a hand-edited file naming another phase, an older link put back or a record for a switch the
// audit never saw is refused, not trusted. The record at seq zero is the initial phase and needs no line. A change of
// `sandboxPhase` alone is not a switch and keeps the link. A file that is unreadable, not a record, or fails these checks is
// SCHEMA_INVALID, never a silent fall back to the initial phase. A failed write is AUDIT_WRITE_FAILED, so the caller does not
// move the phase.

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUDIT_GENESIS_PREV } from "../audit/chain.js";
import { auditAnchorOf } from "../audit/receipt-anchor.js";
import { canonicalDigest } from "../core/canonical-json.js";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "../session/paths.js";

const DIRECTORY = "egress-phase";
const DIRECTORY_MODE = 0o700;
const RECORD_VERSION = 2;
const DIGEST_DOMAIN = "realm.egress.phase.v2";

// The tool of the audit result line a switch writes; its sha256 is the new link's digest.
export const EGRESS_PHASE_END_TOOL = "egress.phase.end";

// What is persisted for a session.
export interface EgressPhaseRecord {
  readonly phase: string;
  readonly sandboxPhase: string | null;
  // The number of switches that led to `phase` (zero: the initial phase).
  readonly seq: number;
  // The digest of the link before this one (the genesis digest for seq zero).
  readonly prev: string;
  // The canonical digest of this link: the session, the phase, seq and prev. The switch's audit result line carries it.
  readonly digest: string;
}

// The read and write seam of one session's record.
export interface EgressPhaseStore {
  // The saved record, or undefined when none was ever written. Throws SCHEMA_INVALID for a file that cannot be trusted, which
  // includes a link above seq zero that the session's audit chain does not anchor.
  read(): EgressPhaseRecord | undefined;
  // Persists the phase in force and the phase the sandbox was rendered from, atomically, and returns the record. A `phase` that
  // differs from the record's starts a new link (the caller writes the switch's end line carrying the returned digest); the same
  // phase keeps the link. Throws AUDIT_WRITE_FAILED when it cannot be persisted.
  write(change: { readonly phase: string; readonly sandboxPhase: string | null }): EgressPhaseRecord;
  // Puts back a record `write` or `read` returned (the undo of a switch whose end line could not be written), or removes the
  // file when there was none. Throws AUDIT_WRITE_FAILED when it cannot be done.
  restore(record: EgressPhaseRecord | undefined): void;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

// The canonical digest of one link of the phase chain. The phase retirement receipt names the new link, and its verifier
// (`realm confinement verify`) recomputes it here to bind the entered phase to the anchor.
export function linkDigest(sessionId: string, phase: string, seq: number, prev: string): string {
  return canonicalDigest(DIGEST_DOMAIN, { sessionId, phase, seq, prev });
}

// The record's own consistency: key set, version, session, link digest. The anchor and the phase's place in the graph are judged by the caller.
function parseRecord(text: string, sessionId: string): EgressPhaseRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isRecordObject(parsed)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const keys = Object.keys(parsed).sort();
  const { phase, sandboxPhase, seq, prev, digest } = parsed;
  if (
    keys.join(",") !== "digest,phase,prev,sandboxPhase,seq,sessionId,version" ||
    parsed["version"] !== RECORD_VERSION ||
    parsed["sessionId"] !== sessionId ||
    typeof phase !== "string" ||
    (sandboxPhase !== null && typeof sandboxPhase !== "string") ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof prev !== "string" ||
    typeof digest !== "string" ||
    (seq === 0 && prev !== AUDIT_GENESIS_PREV) ||
    digest !== linkDigest(sessionId, phase, seq, prev)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { phase, sandboxPhase, seq, prev, digest };
}

function recordPath(stateDir: string, sessionId: string): string {
  return join(stateDir, DIRECTORY, `${sessionId}.json`);
}

// The record file as it is, judged for consistency only (not its anchor).
function readFileRecord(stateDir: string, sessionId: string): EgressPhaseRecord | undefined {
  if (!isSessionId(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  let text: string;
  try {
    text = readFileSync(recordPath(stateDir, sessionId), "utf8");
  } catch (error: unknown) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  return parseRecord(text, sessionId);
}

// Whether the session's audit chain verifies and holds the switch line that carries the record's digest.
function isAnchored(stateDir: string, sessionId: string, record: EgressPhaseRecord): boolean {
  return auditAnchorOf(stateDir, sessionId, { tool: EGRESS_PHASE_END_TOOL, digest: record.digest }) === "anchored";
}

// What a reader without the policy (the status and drift views) knows of the persisted phase.
export type PersistedEgressPhase =
  | { readonly status: "absent" }
  // A file is there and cannot be trusted: not a record, or a switch the audit chain does not anchor. No phase is shown.
  | { readonly status: "unreadable" }
  | { readonly status: "present"; readonly phase: string; readonly sandboxPhase: string | null; readonly seq: number };

// The phase recorded for a session, for display: the record is checked for consistency and, above seq zero, anchored in the audit
// chain. It cannot check that a seq-zero record names the graph's initial phase (that needs the policy; the store does).
export function readPersistedEgressPhase(stateDir: string, sessionId: string): PersistedEgressPhase {
  let record: EgressPhaseRecord | undefined;
  try {
    record = readFileRecord(stateDir, sessionId);
  } catch {
    return { status: "unreadable" };
  }
  if (record === undefined) {
    return { status: "absent" };
  }
  if (record.seq > 0 && !isAnchored(stateDir, sessionId, record)) {
    return { status: "unreadable" };
  }
  return { status: "present", phase: record.phase, sandboxPhase: record.sandboxPhase, seq: record.seq };
}

// The store of one session under the state directory, for a graph whose first phase is `initial` (the phase of the link at seq
// zero). An id outside the safe set is SCHEMA_INVALID.
export function egressPhaseStore(stateDir: string, sessionId: string, initial: string): EgressPhaseStore {
  const dir = join(stateDir, DIRECTORY);
  const name = `${sessionId}.json`;
  const persist = (record: EgressPhaseRecord): void => {
    try {
      mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
      const target = join(bindRoot(dir).realPath, name);
      const body = { version: RECORD_VERSION, sessionId, ...record };
      atomicWriteFile(target, `${JSON.stringify(body)}\n`, { expectedPriorSha256: observeSha256(target) });
    } catch {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    }
  };
  return {
    read: (): EgressPhaseRecord | undefined => {
      const record = readFileRecord(stateDir, sessionId);
      if (record === undefined) {
        return undefined;
      }
      if (record.seq === 0 ? record.phase !== initial : !isAnchored(stateDir, sessionId, record)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return record;
    },
    write: (change): EgressPhaseRecord => {
      // The link in force: the file's (its anchor was checked when the contracts were built), else the implicit initial link.
      let current: EgressPhaseRecord;
      try {
        current = readFileRecord(stateDir, sessionId) ?? {
          phase: initial,
          sandboxPhase: null,
          seq: 0,
          prev: AUDIT_GENESIS_PREV,
          digest: linkDigest(sessionId, initial, 0, AUDIT_GENESIS_PREV),
        };
      } catch {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      const record: EgressPhaseRecord =
        change.phase === current.phase
          ? { ...current, sandboxPhase: change.sandboxPhase }
          : {
              phase: change.phase,
              sandboxPhase: change.sandboxPhase,
              seq: current.seq + 1,
              prev: current.digest,
              digest: linkDigest(sessionId, change.phase, current.seq + 1, current.digest),
            };
      persist(record);
      return record;
    },
    restore: (record): void => {
      if (record !== undefined) {
        persist(record);
        return;
      }
      try {
        rmSync(join(dir, name), { force: true });
      } catch {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
    },
  };
}
