// The persisted egress phase of one session (Realm 20, E10): <stateDir>/egress-phase/<sessionId>.json, mode 0600 in a 0700
// directory, replaced atomically so a reader never sees half a record. PhaseEgressContracts (egress-contract.ts) is the only
// writer. A daemon restart, an adoption or a down and up that rebuilds the session handle reads the record back, so the
// session does not silently return to the initial (usually the widest) phase.
//
// The record holds two phases: `phase`, the contract in force, and `sandboxPhase`, the phase whose rules the session's sandbox
// network policy was rendered from at its create (null when no sandbox was rendered from these contracts). They differ after
// a switch, because the pinned OpenShell CLI has no verb to change the policy of a running sandbox; the difference is what
// the egress-phase reply reports as unapplied. A file that is unreadable or not a record is SCHEMA_INVALID, never a silent
// fall back to the initial phase. A failed write is AUDIT_WRITE_FAILED, so the caller does not move the phase.

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "../session/paths.js";

const DIRECTORY = "egress-phase";
const DIRECTORY_MODE = 0o700;
const RECORD_VERSION = 1;

// What is persisted for a session.
export interface EgressPhaseRecord {
  readonly phase: string;
  readonly sandboxPhase: string | null;
}

// The read and write seam of one session's record.
export interface EgressPhaseStore {
  // The saved record, or undefined when none was ever written. Throws SCHEMA_INVALID for a file that cannot be trusted.
  read(): EgressPhaseRecord | undefined;
  // Replaces the record atomically. Throws AUDIT_WRITE_FAILED when it cannot be persisted.
  write(record: EgressPhaseRecord): void;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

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
  const phase = parsed["phase"];
  const sandboxPhase = parsed["sandboxPhase"];
  if (
    keys.join(",") !== "phase,sandboxPhase,sessionId,version" ||
    parsed["version"] !== RECORD_VERSION ||
    parsed["sessionId"] !== sessionId ||
    typeof phase !== "string" ||
    (sandboxPhase !== null && typeof sandboxPhase !== "string")
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { phase, sandboxPhase };
}

// The store of one session under the state directory. An id outside the safe set is SCHEMA_INVALID.
export function egressPhaseStore(stateDir: string, sessionId: string): EgressPhaseStore {
  const dir = join(stateDir, DIRECTORY);
  const name = `${sessionId}.json`;
  return {
    read: (): EgressPhaseRecord | undefined => {
      if (!isSessionId(sessionId)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      let text: string;
      try {
        text = readFileSync(join(dir, name), "utf8");
      } catch (error: unknown) {
        if (errnoCode(error) === "ENOENT") {
          return undefined;
        }
        throw makeRealmError("SCHEMA_INVALID");
      }
      return parseRecord(text, sessionId);
    },
    write: (record: EgressPhaseRecord): void => {
      if (!isSessionId(sessionId)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      try {
        mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
        const target = join(bindRoot(dir).realPath, name);
        const body = { version: RECORD_VERSION, sessionId, phase: record.phase, sandboxPhase: record.sandboxPhase };
        atomicWriteFile(target, `${JSON.stringify(body)}\n`, { expectedPriorSha256: observeSha256(target) });
      } catch {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
    },
  };
}
