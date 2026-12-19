// The published loop-crew contract (Realm 20, E13, SPE-52108). A crew is an ordered set of members, each member bound to its OWN
// sandbox (session), that pass work along a pipeline by handoff. The work moves as a checkpoint: the holder's workspace is
// snapshotted at a phase boundary (src/session/checkpoint-lineage.ts), the snapshot is copied into the next member's workspace,
// and the next member takes a lease whose fencing token is greater than every token the crew has issued
// (src/core/lease-contract.ts), while the previous holder is fenced. Nothing is ever mounted twice: no two members share a host
// path, and a handoff copies and never links.
//
// This module is the versioned, citable form of that contract: the crew record, the pure membership rules (the holder label of a
// member, the shared-path test, the next member of the pipeline), the handoff receipt with its canonical content digest (a
// recomputable self-consistency check, not an issuance proof, in the idiom of src/core/binding-receipt.ts and
// src/core/lease-contract.ts) and the strict parser of a persisted record. It is pure: it reads no environment, no clock and no
// filesystem. The store that persists records is src/session/crew-store.ts; the service that applies them is src/session/crew.ts.

import { createHash } from "node:crypto";
import type { CrewsPolicy, Policy } from "../contract/validate.js";
import { isFencingToken } from "./lease-contract.js";

// The stable identifier of this contract, cited by handoff receipts and crew records.
const CREW_CONTRACT_ID = "realm-loop-crew";

// The contract version. Bump only with a change to the record shapes, the membership rules or the receipt digest body below; a
// verifier accepts exactly the version it publishes.
export const CREW_CONTRACT_VERSION = "1.0";

// The policy applied when a policy carries no crews member: crews are off. maxMembers is the schema default.
const DEFAULT_CREWS_POLICY: CrewsPolicy = Object.freeze({ enabled: false, maxMembers: 3 });

// The crews policy of a loaded policy, or the default (off).
export function crewsPolicyOf(policy: Policy): CrewsPolicy {
  return policy.crews ?? DEFAULT_CREWS_POLICY;
}

// The fewest members a crew can have: a pipeline of one has nobody to hand off to.
export const MIN_CREW_MEMBERS = 2;
// The most handoffs one crew's history keeps. A crew that reaches it is dissolved and created again, so a record never grows
// without bound.
export const MAX_CREW_HANDOFFS = 1000;

const CREW_ID_PATTERN = /^crew-[0-9a-f]{12}$/;
const HANDOFF_ID_PATTERN = /^hnd-[0-9a-f]{12}$/;
const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

// True for a crew id: `crew-` and twelve lowercase hex digits.
export function isCrewId(value: unknown): value is string {
  return typeof value === "string" && CREW_ID_PATTERN.test(value);
}

// True for a handoff id: `hnd-` and twelve lowercase hex digits.
export function isHandoffId(value: unknown): value is string {
  return typeof value === "string" && HANDOFF_ID_PATTERN.test(value);
}

// A role names a member's place in the pipeline. It is a bounded label, never a credential.
export function isCrewRole(value: unknown): value is string {
  return typeof value === "string" && ROLE_PATTERN.test(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

// The lease holder label of a member (src/core/lease-contract.ts isLeaseHolder): one label per member of one crew, so a lease
// held under it is recognisably the crew's. It is a label, not a credential: the fencing token is what authorises.
export function crewHolderLabel(crewId: string, role: string): string {
  return `crew:${crewId}:${role}`;
}

// The prefix every holder label of one crew carries, used to tell the crew's leases from a driver's own.
export function crewHolderPrefix(crewId: string): string {
  return `crew:${crewId}:`;
}

// True when two canonical absolute host paths name the same directory or one lies inside the other. Two members whose workspaces
// share a path would share files, so the crew layer refuses them (the v1 no-shared-mounts limit). Both arguments are canonical
// (symlinks resolved, no trailing separator), as a session's pinned root is.
export function sharesHostPath(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// Whether a crew still passes work (active) or has been ended and only keeps its record (dissolved).
export type CrewStatus = "active" | "dissolved";

// One member: its place in the pipeline, its role, the session derived from its workspace and that workspace's canonical root.
export interface CrewMember {
  readonly order: number;
  readonly role: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

// One handoff, as the receipt records it. fromToken is the token the previous holder presented; toToken is the token issued to
// the next member and is greater than every token the crew had issued. snapshot* name the boundary snapshot of the previous
// holder's workspace, as the lineage graph recorded it.
export interface HandoffReceipt {
  readonly contractId: typeof CREW_CONTRACT_ID;
  readonly contractVersion: typeof CREW_CONTRACT_VERSION;
  readonly crewId: string;
  readonly handoffId: string;
  readonly fromSessionId: string;
  readonly fromRole: string;
  readonly toSessionId: string;
  readonly toRole: string;
  readonly snapshotCheckpointId: string;
  readonly snapshotNodeId: string;
  readonly snapshotDigest: string;
  readonly fromToken: number;
  readonly toToken: number;
  readonly issuedAt: string;
  readonly digest: string;
}

// The persisted crew. holder is the order of the member that holds the pipeline; fence is the highest fencing token the crew has
// issued, so the next one is always greater. handoffs is the history, oldest first.
export interface CrewRecord {
  readonly schema: 1;
  readonly contractId: typeof CREW_CONTRACT_ID;
  readonly contractVersion: typeof CREW_CONTRACT_VERSION;
  readonly crewId: string;
  readonly status: CrewStatus;
  readonly createdAt: string;
  readonly dissolvedAt?: string;
  readonly members: readonly CrewMember[];
  readonly holder: number;
  readonly fence: number;
  readonly handoffs: readonly HandoffReceipt[];
}

// What a crew is created from: the members in pipeline order, the token the first member's lease was issued, and the time.
export interface CrewRecordInput {
  readonly crewId: string;
  readonly createdAt: string;
  readonly members: readonly CrewMember[];
  readonly firstToken: number;
}

// The record of a new crew: active, the first member holding the pipeline, the fence at the first member's token, no history.
export function newCrewRecord(input: CrewRecordInput): CrewRecord {
  return {
    schema: 1,
    contractId: CREW_CONTRACT_ID,
    contractVersion: CREW_CONTRACT_VERSION,
    crewId: input.crewId,
    status: "active",
    createdAt: input.createdAt,
    members: input.members,
    holder: 0,
    fence: input.firstToken,
    handoffs: [],
  };
}

// The record after one handoff: the next member holds the pipeline, the fence is the receipt's to-token and the receipt joins the
// history.
export function recordHandoff(record: CrewRecord, receipt: HandoffReceipt): CrewRecord {
  return { ...record, holder: record.holder + 1, fence: receipt.toToken, handoffs: [...record.handoffs, receipt] };
}

// The record of a dissolved crew: the history and the members are kept, nothing can be handed off any more.
export function dissolvedRecord(record: CrewRecord, dissolvedAt: string): CrewRecord {
  return { ...record, status: "dissolved", dissolvedAt };
}

// The member that holds the pipeline.
export function holderOf(record: CrewRecord): CrewMember {
  const member = record.members[record.holder];
  if (member === undefined) {
    throw new Error("crew record holder is out of range");
  }
  return member;
}

// The member the holder hands off to, or undefined when the holder is the last member of the pipeline.
export function nextMemberOf(record: CrewRecord): CrewMember | undefined {
  return record.members[record.holder + 1];
}

// ---- The handoff receipt ----------------------------------------------------

// Canonical JSON: object keys sorted at every depth, no whitespace, undefined read as null. The digest of a receipt must be
// reproducible by any consumer from the receipt alone, so the serialisation is part of the contract. A local copy, as in
// src/core/lease-contract.ts: the rule is never shared, so no consumer can drift another's.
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

// The digest a receipt body must carry: a domain-separated sha256 over the canonical form of every field except the digest, so
// a handoff digest can never be confused with a digest of another family over the same bytes. It proves only that the body is
// unchanged since it was issued.
export function handoffReceiptDigest(receipt: HandoffReceipt): string {
  const body = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== "digest"));
  return createHash("sha256")
    .update(canonicalJson({ kind: "realm-crew-handoff-receipt", ...body }), "utf8")
    .digest("hex");
}

// Everything a handoff supplies; the contract id, version and digest are fixed here.
export type HandoffReceiptInput = Omit<HandoffReceipt, "contractId" | "contractVersion" | "digest">;

// Issues the receipt of one handoff. A malformed input is a programming error (the service built it from a validated record), so
// it throws a plain Error rather than a catalogue code.
export function issueHandoffReceipt(input: HandoffReceiptInput): HandoffReceipt {
  const unsigned: Omit<HandoffReceipt, "digest"> = {
    contractId: CREW_CONTRACT_ID,
    contractVersion: CREW_CONTRACT_VERSION,
    crewId: input.crewId,
    handoffId: input.handoffId,
    fromSessionId: input.fromSessionId,
    fromRole: input.fromRole,
    toSessionId: input.toSessionId,
    toRole: input.toRole,
    snapshotCheckpointId: input.snapshotCheckpointId,
    snapshotNodeId: input.snapshotNodeId,
    snapshotDigest: input.snapshotDigest,
    fromToken: input.fromToken,
    toToken: input.toToken,
    issuedAt: input.issuedAt,
  };
  const issued: HandoffReceipt = { ...unsigned, digest: handoffReceiptDigest({ ...unsigned, digest: "" }) };
  if (!isHandoffReceipt(issued)) {
    throw new Error("handoff receipt input is malformed");
  }
  return issued;
}

const RECEIPT_KEYS = [
  "contractId",
  "contractVersion",
  "crewId",
  "digest",
  "fromRole",
  "fromSessionId",
  "fromToken",
  "handoffId",
  "issuedAt",
  "snapshotCheckpointId",
  "snapshotDigest",
  "snapshotNodeId",
  "toRole",
  "toSessionId",
  "toToken",
].join(",");

function isRecordOf(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The strict shape guard: exactly the receipt's key set, every field of its type and pattern, the version this contract
// publishes, and a to-token greater than the from-token. A receipt of another version, an extra key or a missing key is malformed.
export function isHandoffReceipt(value: unknown): value is HandoffReceipt {
  if (!isRecordOf(value) || Object.keys(value).sort().join(",") !== RECEIPT_KEYS) {
    return false;
  }
  const { fromToken, toToken } = value;
  return (
    value["contractId"] === CREW_CONTRACT_ID &&
    value["contractVersion"] === CREW_CONTRACT_VERSION &&
    isCrewId(value["crewId"]) &&
    isHandoffId(value["handoffId"]) &&
    typeof value["fromSessionId"] === "string" &&
    SESSION_ID_PATTERN.test(value["fromSessionId"]) &&
    isCrewRole(value["fromRole"]) &&
    typeof value["toSessionId"] === "string" &&
    SESSION_ID_PATTERN.test(value["toSessionId"]) &&
    value["toSessionId"] !== value["fromSessionId"] &&
    isCrewRole(value["toRole"]) &&
    typeof value["snapshotCheckpointId"] === "string" &&
    SESSION_ID_PATTERN.test(value["snapshotCheckpointId"]) &&
    typeof value["snapshotNodeId"] === "string" &&
    LABEL_PATTERN.test(value["snapshotNodeId"]) &&
    typeof value["snapshotDigest"] === "string" &&
    DIGEST_PATTERN.test(value["snapshotDigest"]) &&
    isFencingToken(fromToken) &&
    isFencingToken(toToken) &&
    toToken > fromToken &&
    isIso(value["issuedAt"]) &&
    typeof value["digest"] === "string" &&
    DIGEST_PATTERN.test(value["digest"])
  );
}

// Why a presented receipt was refused, or accepted.
export type HandoffRefusal = "malformed" | "digest-mismatch" | "crew-mismatch" | "handoff-mismatch";

// The verdict a presented receipt earns: accepted, or the one reason it was refused.
export interface HandoffVerdict {
  readonly accepted: boolean;
  readonly contractId: typeof CREW_CONTRACT_ID;
  readonly contractVersion: typeof CREW_CONTRACT_VERSION;
  readonly reason: "accepted" | HandoffRefusal;
}

// What a verifier knows beyond the receipt: the crew and handoff it expects.
export interface HandoffExpectation {
  readonly crewId?: string;
  readonly handoffId?: string;
}

function verdictOf(reason: "accepted" | HandoffRefusal): HandoffVerdict {
  return Object.freeze({ accepted: reason === "accepted", contractId: CREW_CONTRACT_ID, contractVersion: CREW_CONTRACT_VERSION, reason });
}

// Verifies one presented receipt: it is well formed, its digest recomputes over its own body, and it names the expected crew and
// handoff. A tampered body fails the digest.
export function verifyHandoffReceipt(receipt: unknown, expected: HandoffExpectation = {}): HandoffVerdict {
  if (!isHandoffReceipt(receipt)) {
    return verdictOf("malformed");
  }
  if (handoffReceiptDigest(receipt) !== receipt.digest) {
    return verdictOf("digest-mismatch");
  }
  if (expected.crewId !== undefined && receipt.crewId !== expected.crewId) {
    return verdictOf("crew-mismatch");
  }
  if (expected.handoffId !== undefined && receipt.handoffId !== expected.handoffId) {
    return verdictOf("handoff-mismatch");
  }
  return verdictOf("accepted");
}

// ---- The persisted record ---------------------------------------------------

const RECORD_KEYS = "contractId,contractVersion,createdAt,crewId,fence,handoffs,holder,members,schema,status";
const MEMBER_KEYS = "order,role,sessionId,workspaceRoot";

function isMember(value: unknown, order: number): value is CrewMember {
  return (
    isRecordOf(value) &&
    Object.keys(value).sort().join(",") === MEMBER_KEYS &&
    value["order"] === order &&
    isCrewRole(value["role"]) &&
    typeof value["sessionId"] === "string" &&
    SESSION_ID_PATTERN.test(value["sessionId"]) &&
    typeof value["workspaceRoot"] === "string" &&
    value["workspaceRoot"].startsWith("/") &&
    value["workspaceRoot"].length > 1
  );
}

// The strict shape guard of a persisted crew record: the exact key set (dissolvedAt only when dissolved), every member in order
// with a distinct role and session and no two sharing a host path, a holder inside the member list, a fence at least every token
// in the history, and a history of well-formed receipts of this crew whose digests recompute. A record that fails any of these is
// not a record: the store refuses it, never repairs it.
export function isCrewRecord(value: unknown): value is CrewRecord {
  if (!isRecordOf(value)) {
    return false;
  }
  const dissolved = value["status"] === "dissolved";
  const expectedKeys = dissolved ? `${RECORD_KEYS},dissolvedAt` : RECORD_KEYS;
  if (Object.keys(value).sort().join(",") !== expectedKeys.split(",").sort().join(",")) {
    return false;
  }
  const { members, handoffs, holder, fence } = value;
  if (
    value["schema"] !== 1 ||
    value["contractId"] !== CREW_CONTRACT_ID ||
    value["contractVersion"] !== CREW_CONTRACT_VERSION ||
    !isCrewId(value["crewId"]) ||
    (value["status"] !== "active" && !dissolved) ||
    !isIso(value["createdAt"]) ||
    (dissolved && !isIso(value["dissolvedAt"])) ||
    !Array.isArray(members) ||
    members.length < MIN_CREW_MEMBERS ||
    typeof holder !== "number" ||
    !Number.isSafeInteger(holder) ||
    holder < 0 ||
    holder >= members.length ||
    typeof fence !== "number" ||
    !Number.isSafeInteger(fence) ||
    fence < 0 ||
    !Array.isArray(handoffs) ||
    handoffs.length > MAX_CREW_HANDOFFS
  ) {
    return false;
  }
  if (!members.every((member: unknown, order: number) => isMember(member, order))) {
    return false;
  }
  const seen = members as readonly CrewMember[];
  for (const [index, member] of seen.entries()) {
    for (const other of seen.slice(index + 1)) {
      if (member.role === other.role || member.sessionId === other.sessionId || sharesHostPath(member.workspaceRoot, other.workspaceRoot)) {
        return false;
      }
    }
  }
  return handoffs.every(
    (receipt: unknown) =>
      isHandoffReceipt(receipt) &&
      receipt.crewId === value["crewId"] &&
      handoffReceiptDigest(receipt) === receipt.digest &&
      receipt.toToken <= fence,
  );
}
