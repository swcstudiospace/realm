// The phase retirement receipt (Realm 20, E4, FF-C-5). When the daemon leaves a confinement phase it issues this receipt: a record
// that the phase is retired, which dimensions its scope limited (egress always; paths, tools and brokers when the phase scoped
// them), a digest of each retired scope, and the audit anchor of the switch. The anchor is the digest of the new link of the
// persisted phase chain (src/runtime/egress-phase-store.ts), which the egress.phase.end result line of the same switch carries as
// its sha256, so a verifier that finds that line in a session's verified audit chain knows the switch happened and the receipt
// names it.
//
// The receipt is self-verifying: `digest` is the canonical, domain-separated digest of every other member, so a changed member is
// refused as digest-mismatch. The digest proves the body is unchanged since it was built; that the switch happened is proved by the
// anchor lookup the CLI makes (`realm confinement verify`), and that the anchor is the link of the named phase by recomputing the
// link digest there. Pure: no clock, environment or I/O.

import type { ConfinementPhaseContract } from "../contract/validate.js";
import { canonicalDigest } from "./canonical-json.js";
import { egressKey } from "./confinement-graph.js";
import { makeRealmError } from "./errors.js";

// The `contractId` every phase retirement receipt carries.
const PHASE_RETIREMENT_CONTRACT_ID = "realm-phase-retirement";
// The version of the phase retirement receipt contract.
const PHASE_RETIREMENT_CONTRACT_VERSION = 1;

const DIGEST_DOMAIN = "realm.phase.retirement.v1";
const SCOPE_DOMAIN = "realm.phase.scope.v1";
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PHASE_ID = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DIMENSIONS = ["brokers", "egress", "paths", "tools"] as const;

// A confinement dimension a phase can scope.
export type ScopedDimension = (typeof DIMENSIONS)[number];

// One dimension the retired phase scoped: how many entries it admitted and the digest of the sorted entries.
export interface RetiredDimension {
  readonly dimension: ScopedDimension;
  readonly count: number;
  readonly digest: string;
}

// The self-verifying record of one retired phase.
export interface PhaseRetirementReceipt {
  readonly contractId: typeof PHASE_RETIREMENT_CONTRACT_ID;
  readonly contractVersion: typeof PHASE_RETIREMENT_CONTRACT_VERSION;
  readonly sessionId: string;
  // The phase that was left, and the phase entered.
  readonly phase: string;
  readonly next: string;
  // The number of switches that led to `next`, and the link digests of the phase chain before and after this switch.
  readonly seq: number;
  readonly prevLink: string;
  // The audit anchor: the digest of the new link, carried by the egress.phase.end result line of the switch.
  readonly anchor: string;
  // The dimensions the retired phase scoped, sorted by name. Egress is always present (an empty contract is deny-all).
  readonly dimensions: readonly RetiredDimension[];
  readonly digest: string;
}

function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function entriesOf(phase: ConfinementPhaseContract, dimension: ScopedDimension): readonly string[] | undefined {
  switch (dimension) {
    case "egress":
      return phase.egress.map(egressKey);
    case "paths":
      return phase.paths;
    case "tools":
      return phase.tools;
    case "brokers":
      return phase.brokers;
  }
}

// The dimensions a phase scopes, each with its entry count and the digest of its sorted entries.
function retiredDimensionsOf(phase: ConfinementPhaseContract): readonly RetiredDimension[] {
  const retired: RetiredDimension[] = [];
  for (const dimension of DIMENSIONS) {
    const entries = entriesOf(phase, dimension);
    if (entries !== undefined) {
      const sorted = [...entries].sort(byCodeUnit);
      retired.push({ dimension, count: sorted.length, digest: canonicalDigest(SCOPE_DOMAIN, { dimension, entries: sorted }) });
    }
  }
  return retired;
}

// What a retirement is issued from: the retired phase's contract and the facts of the switch that left it.
export interface PhaseRetirementInput {
  readonly sessionId: string;
  readonly phase: ConfinementPhaseContract;
  readonly next: string;
  readonly seq: number;
  readonly prevLink: string;
  readonly anchor: string;
}

function bodyOf(receipt: Omit<PhaseRetirementReceipt, "digest">): Readonly<Record<string, unknown>> {
  return { ...receipt };
}

// Issues the receipt of a retired phase. The result is checked by the shape guard a verifier uses, so a receipt that could not
// verify is never issued (SCHEMA_INVALID).
export function issuePhaseRetirement(input: PhaseRetirementInput): PhaseRetirementReceipt {
  const partial: Omit<PhaseRetirementReceipt, "digest"> = {
    contractId: PHASE_RETIREMENT_CONTRACT_ID,
    contractVersion: PHASE_RETIREMENT_CONTRACT_VERSION,
    sessionId: input.sessionId,
    phase: input.phase.id,
    next: input.next,
    seq: input.seq,
    prevLink: input.prevLink,
    anchor: input.anchor,
    dimensions: retiredDimensionsOf(input.phase),
  };
  const receipt: PhaseRetirementReceipt = { ...partial, digest: canonicalDigest(DIGEST_DOMAIN, bodyOf(partial)) };
  if (!isPhaseRetirementReceipt(receipt)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return Object.freeze(receipt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => key === own[index]);
}

function isRetiredDimension(value: unknown): value is RetiredDimension {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["count", "digest", "dimension"]) &&
    typeof value["dimension"] === "string" &&
    (DIMENSIONS as readonly string[]).includes(value["dimension"]) &&
    typeof value["count"] === "number" &&
    Number.isSafeInteger(value["count"]) &&
    value["count"] >= 0 &&
    typeof value["digest"] === "string" &&
    DIGEST.test(value["digest"])
  );
}

// Whether a parsed value is exactly one version 1 retirement receipt: the exact key set, the published literals, well-formed ids and
// digests, and dimensions that are sorted, unique and include egress. The digest VALUE is compared by verifyPhaseRetirement.
export function isPhaseRetirementReceipt(value: unknown): value is PhaseRetirementReceipt {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["contractId", "contractVersion", "sessionId", "phase", "next", "seq", "prevLink", "anchor", "dimensions", "digest"])
  ) {
    return false;
  }
  const { dimensions } = value;
  if (!Array.isArray(dimensions) || !dimensions.every(isRetiredDimension)) {
    return false;
  }
  const names = dimensions.map((entry) => entry.dimension);
  return (
    value["contractId"] === PHASE_RETIREMENT_CONTRACT_ID &&
    value["contractVersion"] === PHASE_RETIREMENT_CONTRACT_VERSION &&
    typeof value["sessionId"] === "string" &&
    SESSION_ID.test(value["sessionId"]) &&
    typeof value["phase"] === "string" &&
    PHASE_ID.test(value["phase"]) &&
    typeof value["next"] === "string" &&
    PHASE_ID.test(value["next"]) &&
    typeof value["seq"] === "number" &&
    Number.isSafeInteger(value["seq"]) &&
    value["seq"] > 0 &&
    typeof value["prevLink"] === "string" &&
    DIGEST.test(value["prevLink"]) &&
    typeof value["anchor"] === "string" &&
    DIGEST.test(value["anchor"]) &&
    names.includes("egress") &&
    new Set(names).size === names.length &&
    names.every((name, index) => index === 0 || byCodeUnit(names[index - 1] ?? "", name) < 0) &&
    typeof value["digest"] === "string" &&
    DIGEST.test(value["digest"])
  );
}

// The verdict of one presented receipt.
export interface PhaseRetirementVerdict {
  readonly accepted: boolean;
  // `accepted`, `malformed` (not a version 1 receipt) or `digest-mismatch` (a member changed since the receipt was built).
  readonly reason: "accepted" | "malformed" | "digest-mismatch";
}

// Verifies a presented receipt offline: the shape first, then the self-verifying digest. It does not prove the switch happened;
// the audit-chain anchor does (`realm confinement verify`).
export function verifyPhaseRetirement(value: unknown): PhaseRetirementVerdict {
  if (!isPhaseRetirementReceipt(value)) {
    return { accepted: false, reason: "malformed" };
  }
  const { digest, ...rest } = value;
  return digest === canonicalDigest(DIGEST_DOMAIN, bodyOf(rest))
    ? { accepted: true, reason: "accepted" }
    : { accepted: false, reason: "digest-mismatch" };
}
