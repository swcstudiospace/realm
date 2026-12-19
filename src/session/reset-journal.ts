// The Great-Reset journal (Realm 20, E18): one JSON file per session, <state>/resets/<sessionId>.json, that records which step
// of a reset has completed. Every transition is published whole through the atomic writer (src/fs/atomic-write.ts: temp
// file, fsync, rename, directory sync), and each write names the content it replaces by hash, so a process that finds the
// journal changed under it is refused (WRITE_NOT_ATOMIC) instead of overwriting another run's record. A crash leaves the
// last published journal, which is what makes a reset resumable: a step is recorded `done` only after its effect has
// happened, and every step is idempotent, so a repeat of the step a crash interrupted is safe.
//
// A journal is untrusted input on read: it is parsed and its shape, its inventory (digest recomputed) and its receipt are
// checked, and a journal that fails any check is SCHEMA_INVALID. The file proves what the machinery recorded, not who
// wrote it: whoever can write the state directory can write a journal.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { atomicWriteFile, observeSha256, sha256Hex } from "../fs/atomic-write.js";
import { ERROR_CODES, makeRealmError, type ErrorCode } from "../core/errors.js";
import {
  isPreservationInventory,
  isResetId,
  isResetReceipt,
  RESET_STEPS,
  type PreservationInventory,
  type ResetReceipt,
  type ResetStep,
} from "../core/reset-contract.js";
import { isSessionId, resetJournalPathOf, resetsDirOf } from "./paths.js";

const PRIVATE_DIR_MODE = 0o700;
const JOURNAL_SUFFIX = ".json";
// One journal stays far under this size (an inventory is a few kilobytes); a larger file is refused unread.
const MAX_JOURNAL_BYTES = 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,140}$/;
const CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type ResetState = "running" | "committed" | "rolled-back" | "rollback-failed";
export type StepStatus = "pending" | "done";

// The pre-reset boundary snapshot the reset took (or found, on a resume).
export interface ResetSnapshotRef {
  readonly checkpointId: string;
  readonly nodeId: string;
  readonly contentDigest: string;
}

// Why a reset ended without committing: the step that failed and the catalogue code of its failure.
export interface ResetFailure {
  readonly step: ResetStep;
  readonly code: ErrorCode;
}

export interface ResetJournal {
  readonly schema: 1;
  readonly resetId: string;
  readonly sessionId: string;
  readonly state: ResetState;
  // The inventory the reset was confirmed against, kept whole: a resume checks its confirmation against this digest, never
  // against the live state, which the reset itself has changed.
  readonly inventory: PreservationInventory;
  // Whether the sandbox was running when the reset began: a rollback starts it again only then.
  readonly sandboxWasActive: boolean;
  readonly steps: Readonly<Record<ResetStep, StepStatus>>;
  readonly snapshot?: ResetSnapshotRef;
  // The image digest the recreated sandbox reported.
  readonly imageDigest?: string;
  // The reset.begin and reset.end audit lines: each is written once, and the flag is set after it.
  readonly audit: { readonly begin: boolean; readonly end: boolean };
  // The digest of the binding receipt the verify step issued: provenance for the lineage reset node and the reset receipt.
  readonly bindingReceiptDigest?: string;
  readonly failure?: ResetFailure;
  // The catalogue code an attempt of the rollback itself failed with; kept as history after a later attempt succeeds.
  readonly rollbackError?: ErrorCode;
  readonly receipt?: ResetReceipt;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export const PENDING_STEPS: Readonly<Record<ResetStep, StepStatus>> = Object.freeze({
  stop: "pending",
  snapshot: "pending",
  recreate: "pending",
  restore: "pending",
  verify: "pending",
  commit: "pending",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value));
}

function isStepName(value: unknown): value is ResetStep {
  return typeof value === "string" && (RESET_STEPS as readonly string[]).includes(value);
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

function stepsOf(value: unknown): Readonly<Record<ResetStep, StepStatus>> | undefined {
  if (!isRecord(value) || Object.keys(value).length !== RESET_STEPS.length) {
    return undefined;
  }
  const out: Record<string, StepStatus> = {};
  for (const step of RESET_STEPS) {
    const status = value[step];
    if (status !== "pending" && status !== "done") {
      return undefined;
    }
    out[step] = status;
  }
  return out as Record<ResetStep, StepStatus>;
}

function snapshotOf(value: unknown): ResetSnapshotRef | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 3) {
    return undefined;
  }
  const { checkpointId, nodeId, contentDigest } = value;
  if (
    typeof checkpointId !== "string" ||
    !CHECKPOINT_ID.test(checkpointId) ||
    typeof nodeId !== "string" ||
    !NODE_ID.test(nodeId) ||
    typeof contentDigest !== "string" ||
    !SHA256_HEX.test(contentDigest)
  ) {
    return undefined;
  }
  return { checkpointId, nodeId, contentDigest };
}

function auditOf(value: unknown): { readonly begin: boolean; readonly end: boolean } | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2) {
    return undefined;
  }
  const { begin, end } = value;
  return typeof begin === "boolean" && typeof end === "boolean" ? { begin, end } : undefined;
}

function isResetState(value: unknown): value is ResetState {
  return value === "running" || value === "committed" || value === "rolled-back" || value === "rollback-failed";
}

function failureOf(value: unknown): ResetFailure | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2) {
    return undefined;
  }
  const { step, code } = value;
  if (!isStepName(step) || !isErrorCode(code)) {
    return undefined;
  }
  return { step, code };
}

const JOURNAL_KEYS: readonly string[] = [
  "schema",
  "resetId",
  "sessionId",
  "state",
  "inventory",
  "sandboxWasActive",
  "steps",
  "snapshot",
  "imageDigest",
  "audit",
  "bindingReceiptDigest",
  "failure",
  "rollbackError",
  "receipt",
  "startedAt",
  "updatedAt",
];

// Parses and checks the text of one journal. Any parse failure or shape violation is SCHEMA_INVALID; the journal must name
// the session whose file it was read from.
function parseJournal(text: string, sessionId: string): ResetJournal {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isRecord(raw) || !Object.keys(raw).every((key) => JOURNAL_KEYS.includes(key))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { schema, resetId, state, inventory, sandboxWasActive, startedAt, updatedAt, imageDigest, receipt } = raw;
  const { bindingReceiptDigest, rollbackError } = raw;
  const steps = stepsOf(raw["steps"]);
  const audit = auditOf(raw["audit"]);
  const snapshot = raw["snapshot"] === undefined ? undefined : snapshotOf(raw["snapshot"]);
  const failure = raw["failure"] === undefined ? undefined : failureOf(raw["failure"]);
  if (
    schema !== 1 ||
    !isResetId(resetId) ||
    raw["sessionId"] !== sessionId ||
    !isResetState(state) ||
    !isPreservationInventory(inventory) ||
    inventory.sessionId !== sessionId ||
    typeof sandboxWasActive !== "boolean" ||
    steps === undefined ||
    audit === undefined ||
    (raw["snapshot"] !== undefined && snapshot === undefined) ||
    (imageDigest !== undefined && (typeof imageDigest !== "string" || imageDigest.length > 400)) ||
    (bindingReceiptDigest !== undefined && (typeof bindingReceiptDigest !== "string" || !SHA256_HEX.test(bindingReceiptDigest))) ||
    (raw["failure"] !== undefined && failure === undefined) ||
    (rollbackError !== undefined && !isErrorCode(rollbackError)) ||
    (receipt !== undefined && !isResetReceipt(receipt)) ||
    !isInstant(startedAt) ||
    !isInstant(updatedAt)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    schema: 1,
    resetId,
    sessionId,
    state,
    inventory,
    sandboxWasActive,
    steps,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(typeof imageDigest === "string" ? { imageDigest } : {}),
    audit,
    ...(typeof bindingReceiptDigest === "string" ? { bindingReceiptDigest } : {}),
    ...(failure === undefined ? {} : { failure }),
    ...(isErrorCode(rollbackError) ? { rollbackError } : {}),
    ...(receipt === undefined ? {} : { receipt }),
    startedAt,
    updatedAt,
  };
}

// The journal of one session. It remembers the hash of the content it last read or published, and every write names that
// hash as the content it replaces.
export class ResetJournalStore {
  readonly #path: string;
  readonly #dir: string;
  readonly #sessionId: string;
  #known: string | null | undefined;

  constructor(stateDir: string, sessionId: string) {
    this.#path = resetJournalPathOf(stateDir, sessionId);
    this.#dir = resetsDirOf(stateDir);
    this.#sessionId = sessionId;
  }

  // The published journal, or undefined when the session has none. A symlink or other non-regular file is PATH_ESCAPE, an
  // oversized or malformed file is SCHEMA_INVALID.
  read(): ResetJournal | undefined {
    const observed = observeSha256(this.#path);
    if (observed === null) {
      this.#known = null;
      return undefined;
    }
    const text = readFileSync(this.#path, "utf8");
    if (text.length > MAX_JOURNAL_BYTES || sha256Hex(text) !== observed) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.#known = observed;
    return parseJournal(text, this.#sessionId);
  }

  // Publishes the journal over the content this store last read or wrote. A store that never read the journal expects none
  // (a first write); any other change since is WRITE_NOT_ATOMIC.
  write(journal: ResetJournal): void {
    mkdirSync(this.#dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const text = `${JSON.stringify(journal, null, 2)}\n`;
    atomicWriteFile(this.#path, text, { expectedPriorSha256: this.#known ?? null });
    this.#known = sha256Hex(text);
  }
}

// Every journal under the state directory, in session-id order, for the read-only status listing. An absent directory has
// none; a file whose name is not a session id's, or that is a temp file of the writer, is skipped.
export function listResetJournals(stateDir: string): readonly ResetJournal[] {
  const dir = resetsDirOf(stateDir);
  if (!existsSync(dir)) {
    return [];
  }
  const journals: ResetJournal[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(JOURNAL_SUFFIX) || name.startsWith(".")) {
      continue;
    }
    const sessionId = name.slice(0, -JOURNAL_SUFFIX.length);
    if (!isSessionId(sessionId)) {
      continue;
    }
    const journal = new ResetJournalStore(stateDir, sessionId).read();
    if (journal !== undefined) {
      journals.push(journal);
    }
  }
  return journals;
}
