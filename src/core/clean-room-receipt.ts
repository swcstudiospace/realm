// The published clean-room verification receipt contract (Realm 20, E14, SPE-51412). A clean room is a one-shot, ephemeral
// sandbox built from a checkpoint or a git ref of the bound workspace, with egress denied, no git credentials and no host
// secrets, in which one verification command runs. The receipt is the evidence of that run: which source the room was built
// from (a git ref is pinned to the commit it resolved to), which isolation the room was opened under (derived from the policy
// the room was actually built with, never a constant), whether the call was a ref-only gate, how the command ended, how it
// compares with the result a builder claimed for the same command, a digest of its bounded output, how long it took, and that the
// room was torn down. It is self-verifying in the style of src/core/binding-receipt.ts: a canonical content digest anyone can
// recompute. The digest proves the body is unchanged since issuance, not that the run happened: a forged body with a
// recomputed digest still verifies, so the receipt is evidence for the loop that asked for it, not a credential.
// This module is pure: it reads no environment, no clock and no filesystem. The service that issues it is
// src/session/clean-room.ts.

import { createHash } from "node:crypto";
import { makeRealmError } from "./errors.js";

const CLEAN_ROOM_RECEIPT_CONTRACT_ID = "realm-clean-room-receipt";
// Bump only with a change to the receipt shape, the digest body or the refusal vocabulary below; a verifier accepts exactly
// the version it publishes, so a receipt of another version is malformed here.
const CLEAN_ROOM_RECEIPT_VERSION = "1.1";

// The isolation every clean room runs under. Fixed literals: a receipt that names any other value is malformed, and the
// service refuses to open a room whose applied policy does not derive exactly this (deriveCleanRoomIsolation).
export interface CleanRoomIsolation {
  readonly egress: "denied";
  readonly gitCredentials: "off";
  readonly hostSecrets: "none";
}

// The fixed isolation facts every clean room runs under: egress denied, no git credentials, no host secrets, read-only source.
export const CLEAN_ROOM_ISOLATION: CleanRoomIsolation = Object.freeze({
  egress: "denied",
  gitCredentials: "off",
  hostSecrets: "none",
});

// The facts of the policy and handle a room was actually built with: what the sandbox is rendered from, not what was asked.
export interface AppliedRoomFacts {
  // The egress rules of the room policy, and whether a per-phase egress contract was built for the room (it would replace them).
  readonly egressRuleCount: number;
  readonly phaseEgressContract: boolean;
  readonly gitCredentialsEnabled: boolean;
  // Whether the room's handle brokers any capability (a declared broker or the git broker).
  readonly brokersLive: boolean;
  readonly credentialAllowCount: number;
}

// The isolation the applied facts prove, or undefined when any of them is not isolated: the caller fails closed on undefined
// and never issues a receipt that names an isolation the room did not have.
export function deriveCleanRoomIsolation(applied: AppliedRoomFacts): CleanRoomIsolation | undefined {
  const egressDenied = applied.egressRuleCount === 0 && !applied.phaseEgressContract;
  const noSecrets = !applied.brokersLive && applied.credentialAllowCount === 0;
  return egressDenied && !applied.gitCredentialsEnabled && noSecrets ? CLEAN_ROOM_ISOLATION : undefined;
}

// What the room was built from. A checkpoint is named by its id and the digest of its manifest; a git ref by the ref text,
// the commit it resolved to (the archive is of that commit, so the ref moving later does not change the evidence) and the
// digest of the archive it produced. The workspace itself is never a source: the room holds a copy.
export type CleanRoomSourceEvidence =
  | { readonly kind: "checkpoint"; readonly id: string; readonly digest: string }
  | { readonly kind: "ref"; readonly ref: string; readonly commit: string; readonly digest: string };

// What a builder claims its own run of the command produced: the exit code and, optionally, the digest of its bounded output
// (the `outputDigest` of an earlier receipt).
export interface CleanRoomBuilderClaim {
  readonly exitCode: number;
  readonly outputDigest?: string;
}

// The comparison of the clean room's result with the builder's claim. A builder that passes where the clean room fails (a
// needed file left untracked, an ignored file the command reads) is a mismatch.
export interface CleanRoomComparison {
  readonly builderExitCode: number;
  readonly builderOutputDigest: string | null;
  readonly exitCodeMatches: boolean;
  // null when the builder named no output digest.
  readonly outputDigestMatches: boolean | null;
  readonly matches: boolean;
}

// How the command ended: it exited with a code, or it ran past its bound and the room was torn down under it.
export type CleanRoomOutcome = "exited" | "timeout";

// The clean-room verification receipt: the command's outcome, bounded output digest and the isolation facts, self-verified by its digest.
export interface CleanRoomReceipt {
  readonly contractId: typeof CLEAN_ROOM_RECEIPT_CONTRACT_ID;
  readonly contractVersion: typeof CLEAN_ROOM_RECEIPT_VERSION;
  // The bound workspace's session id the room was requested for, and the room's own one-shot id.
  readonly workspaceSessionId: string;
  readonly roomId: string;
  readonly source: CleanRoomSourceEvidence;
  readonly isolation: CleanRoomIsolation;
  // True when the call was a ref-only gate: a checkpoint (which carries untracked and ignored builder state) was refused as a
  // source, so the room held only what the named commit tracks.
  readonly gate: boolean;
  // The comparison with the builder's claim, or null when the call named none.
  readonly comparison: CleanRoomComparison | null;
  // The command is named by a digest and an argument count, never by its text: an argv can carry a secret.
  readonly commandDigest: string;
  readonly commandArgs: number;
  readonly outcome: CleanRoomOutcome;
  // The exit code of a command that exited, null for a timeout.
  readonly exitCode: number | null;
  // A digest over the bounded stdout and stderr, their byte count and whether the runner cut them. The output itself is
  // not part of the receipt.
  readonly outputDigest: string;
  readonly outputBytes: number;
  readonly outputTruncated: boolean;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  // True on every issued receipt: a receipt is withheld when the room's teardown could not be proven.
  readonly tornDown: true;
  readonly digest: string;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
// A git object id: sha1 (40) or sha256 (64) hexadecimal.
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
// The same ref shape src/session/clean-room.ts accepts: no leading dash, no range, no path, bounded.
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,199}$/;

// Canonical JSON: object keys sorted at every depth, no whitespace, undefined read as null (the rule of
// src/core/binding-receipt.ts, whose copy is private there).
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  if (value === undefined) {
    return "null";
  }
  return JSON.stringify(value);
}

// A domain-separated sha256 over the canonical form: the kind names the digest family.
function digestOf(domain: string, payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(canonicalJson({ kind: domain, ...payload }), "utf8")
    .digest("hex");
}

// The digest of the command a room ran: the argv, not its text, is what the receipt cites.
function cleanRoomCommandDigest(argv: readonly string[]): string {
  return digestOf("realm-clean-room-command", { argv });
}

// The digest of a command's bounded output: both streams, so a receipt cannot cite stdout and hide stderr.
function cleanRoomOutputDigest(stdout: string, stderr: string): string {
  return digestOf("realm-clean-room-output", { stdout, stderr });
}

function receiptBody(receipt: CleanRoomReceipt): Record<string, unknown> {
  return {
    contractId: receipt.contractId,
    contractVersion: receipt.contractVersion,
    workspaceSessionId: receipt.workspaceSessionId,
    roomId: receipt.roomId,
    source: receipt.source,
    isolation: receipt.isolation,
    gate: receipt.gate,
    comparison: receipt.comparison,
    commandDigest: receipt.commandDigest,
    commandArgs: receipt.commandArgs,
    outcome: receipt.outcome,
    exitCode: receipt.exitCode,
    outputDigest: receipt.outputDigest,
    outputBytes: receipt.outputBytes,
    outputTruncated: receipt.outputTruncated,
    durationMs: receipt.durationMs,
    startedAt: receipt.startedAt,
    finishedAt: receipt.finishedAt,
    tornDown: receipt.tornDown,
  };
}

// The digest a receipt body must carry. Exported so a consumer verifies a presented receipt by the rule the issuer used.
function cleanRoomReceiptDigest(receipt: CleanRoomReceipt): string {
  return digestOf("realm-clean-room-receipt", receiptBody(receipt));
}

interface CleanRoomReceiptFacts {
  readonly workspaceSessionId: string;
  readonly roomId: string;
  readonly source: CleanRoomSourceEvidence;
  // The isolation the room was opened under, as derived from its applied policy (deriveCleanRoomIsolation).
  readonly isolation: CleanRoomIsolation;
  readonly gate?: boolean;
  readonly builder?: CleanRoomBuilderClaim;
  readonly argv: readonly string[];
  readonly outcome: CleanRoomOutcome;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly durationMs: number;
  readonly startedAt: Date;
  readonly finishedAt: Date;
}

function compareToBuilder(claim: CleanRoomBuilderClaim, outcome: CleanRoomOutcome, exitCode: number | null, outputDigest: string): CleanRoomComparison {
  const exitCodeMatches = outcome === "exited" && exitCode === claim.exitCode;
  const outputDigestMatches = claim.outputDigest === undefined ? null : claim.outputDigest === outputDigest;
  return {
    builderExitCode: claim.exitCode,
    builderOutputDigest: claim.outputDigest ?? null,
    exitCodeMatches,
    outputDigestMatches,
    matches: exitCodeMatches && outputDigestMatches !== false,
  };
}

// Issues the receipt of one finished, torn-down clean room and freezes it. The shape guard is the verifier's, so an
// inconsistent set of facts (an exit code on a timeout, a negative duration) is refused here as it would be there.
export function issueCleanRoomReceipt(facts: CleanRoomReceiptFacts): CleanRoomReceipt {
  const unsigned: CleanRoomReceipt = {
    contractId: CLEAN_ROOM_RECEIPT_CONTRACT_ID,
    contractVersion: CLEAN_ROOM_RECEIPT_VERSION,
    workspaceSessionId: facts.workspaceSessionId,
    roomId: facts.roomId,
    source: facts.source,
    isolation: facts.isolation,
    gate: facts.gate === true,
    comparison: facts.builder === undefined ? null : compareToBuilder(facts.builder, facts.outcome, facts.exitCode, cleanRoomOutputDigest(facts.stdout, facts.stderr)),
    commandDigest: cleanRoomCommandDigest(facts.argv),
    commandArgs: facts.argv.length,
    outcome: facts.outcome,
    exitCode: facts.exitCode,
    outputDigest: cleanRoomOutputDigest(facts.stdout, facts.stderr),
    outputBytes: Buffer.byteLength(facts.stdout, "utf8") + Buffer.byteLength(facts.stderr, "utf8"),
    outputTruncated: facts.outputTruncated,
    durationMs: facts.durationMs,
    startedAt: facts.startedAt.toISOString(),
    finishedAt: facts.finishedAt.toISOString(),
    tornDown: true,
    digest: "",
  };
  const receipt: CleanRoomReceipt = { ...unsigned, digest: cleanRoomReceiptDigest(unsigned) };
  if (!isCleanRoomReceiptShape(receipt)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return Object.freeze(receipt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(record).sort();
  const wanted = [...keys].sort();
  return present.length === wanted.length && present.every((key, index) => key === wanted[index]);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSource(value: unknown): value is CleanRoomSourceEvidence {
  if (!isRecord(value)) {
    return false;
  }
  if (hasExactKeys(value, ["kind", "id", "digest"])) {
    return value["kind"] === "checkpoint" && typeof value["id"] === "string" && ID_PATTERN.test(value["id"]) && typeof value["digest"] === "string" && DIGEST_PATTERN.test(value["digest"]);
  }
  if (hasExactKeys(value, ["kind", "ref", "commit", "digest"])) {
    return (
      value["kind"] === "ref" &&
      typeof value["commit"] === "string" &&
      COMMIT_PATTERN.test(value["commit"]) &&
      typeof value["ref"] === "string" &&
      REF_PATTERN.test(value["ref"]) &&
      !value["ref"].includes("..") &&
      typeof value["digest"] === "string" &&
      DIGEST_PATTERN.test(value["digest"])
    );
  }
  return false;
}

function isComparison(value: unknown): value is CleanRoomComparison | null {
  if (value === null) {
    return true;
  }
  if (!isRecord(value) || !hasExactKeys(value, ["builderExitCode", "builderOutputDigest", "exitCodeMatches", "outputDigestMatches", "matches"])) {
    return false;
  }
  const claimed = value["builderOutputDigest"];
  const digestMatches = value["outputDigestMatches"];
  const digestOk = claimed === null ? digestMatches === null : typeof claimed === "string" && DIGEST_PATTERN.test(claimed) && typeof digestMatches === "boolean";
  return (
    typeof value["builderExitCode"] === "number" &&
    Number.isSafeInteger(value["builderExitCode"]) &&
    digestOk &&
    typeof value["exitCodeMatches"] === "boolean" &&
    value["matches"] === (value["exitCodeMatches"] === true && digestMatches !== false)
  );
}

function isIsolation(value: unknown): value is CleanRoomIsolation {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["egress", "gitCredentials", "hostSecrets"]) &&
    value["egress"] === CLEAN_ROOM_ISOLATION.egress &&
    value["gitCredentials"] === CLEAN_ROOM_ISOLATION.gitCredentials &&
    value["hostSecrets"] === CLEAN_ROOM_ISOLATION.hostSecrets
  );
}

// True when the value has the exact shape and the internal consistency of a version 1 receipt. The digest is checked
// separately (verifyCleanRoomReceipt), so a shape-valid body with a wrong digest is still shaped.
function isCleanRoomReceiptShape(value: unknown): value is CleanRoomReceipt {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "contractId", "contractVersion", "workspaceSessionId", "roomId", "source", "isolation", "gate", "comparison", "commandDigest", "commandArgs",
      "outcome", "exitCode", "outputDigest", "outputBytes", "outputTruncated", "durationMs", "startedAt", "finishedAt", "tornDown", "digest",
    ])
  ) {
    return false;
  }
  const exitCode = value["exitCode"];
  const outcome = value["outcome"];
  const startedAt = value["startedAt"];
  const finishedAt = value["finishedAt"];
  return (
    value["contractId"] === CLEAN_ROOM_RECEIPT_CONTRACT_ID &&
    value["contractVersion"] === CLEAN_ROOM_RECEIPT_VERSION &&
    typeof value["workspaceSessionId"] === "string" &&
    ID_PATTERN.test(value["workspaceSessionId"]) &&
    typeof value["roomId"] === "string" &&
    ID_PATTERN.test(value["roomId"]) &&
    isSource(value["source"]) &&
    isIsolation(value["isolation"]) &&
    typeof value["gate"] === "boolean" &&
    isComparison(value["comparison"]) &&
    typeof value["commandDigest"] === "string" &&
    DIGEST_PATTERN.test(value["commandDigest"]) &&
    isCount(value["commandArgs"]) &&
    value["commandArgs"] >= 1 &&
    (outcome === "exited" ? typeof exitCode === "number" && Number.isSafeInteger(exitCode) : outcome === "timeout" && exitCode === null) &&
    typeof value["outputDigest"] === "string" &&
    DIGEST_PATTERN.test(value["outputDigest"]) &&
    isCount(value["outputBytes"]) &&
    typeof value["outputTruncated"] === "boolean" &&
    isCount(value["durationMs"]) &&
    isIso(startedAt) &&
    isIso(finishedAt) &&
    Date.parse(finishedAt) >= Date.parse(startedAt) &&
    value["tornDown"] === true &&
    typeof value["digest"] === "string" &&
    DIGEST_PATTERN.test(value["digest"])
  );
}

// Why a clean-room receipt was refused: its shape is wrong, or its digest does not match its content.
export type CleanRoomReceiptRefusal = "malformed" | "digest-mismatch";

// The verdict of verifying a clean-room receipt: accepted, or refused with the named reason.
export interface CleanRoomReceiptVerdict {
  readonly valid: boolean;
  readonly contractId: typeof CLEAN_ROOM_RECEIPT_CONTRACT_ID;
  readonly contractVersion: typeof CLEAN_ROOM_RECEIPT_VERSION;
  readonly reason: "valid" | CleanRoomReceiptRefusal;
}

function verdict(reason: "valid" | CleanRoomReceiptRefusal): CleanRoomReceiptVerdict {
  return Object.freeze({
    valid: reason === "valid",
    contractId: CLEAN_ROOM_RECEIPT_CONTRACT_ID,
    contractVersion: CLEAN_ROOM_RECEIPT_VERSION,
    reason,
  });
}

// Verifies one presented receipt: a well-formed version 1 receipt whose digest recomputes over its own body. The digest
// proves self-consistency, not that the run happened (see the module comment).
export function verifyCleanRoomReceipt(receipt: unknown): CleanRoomReceiptVerdict {
  if (!isCleanRoomReceiptShape(receipt)) {
    return verdict("malformed");
  }
  return cleanRoomReceiptDigest(receipt) === receipt.digest ? verdict("valid") : verdict("digest-mismatch");
}
