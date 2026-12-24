// The published confinement-proof contract (Realm 20, E16). On demand, Realm collects the facts that say what a session's
// confinement is right now and signs nothing: it issues a self-verifying document with a canonical content digest (the
// binding receipt's style, a recomputable self-consistency check, not an issuance proof). The proof states PASS only when
// every check passes. A fact that cannot be verified (no live session, a policy file that cannot be read, a container that
// cannot be inspected) is reported `unproven`, and a proof with an unproven check is never PASS.
//
// The checks, in order: comparison (the derived-versus-base comparison of the confinement overlay, E4: every grant
// reproduced or tightened, none WIDENED), egress (the rules actually in force, the current phase contract and any live
// break-glass grant, all inside the policy file's own egress grants or an active grant), sandbox (the hardening verifier
// over the live container: rootless, non-privileged, seccomp profile, capability drop), image (digest-pinned and the
// verified container runs it) and break-glass (the live grants, each inside the ceiling, E20).
//
// Pure: it reads no environment, no clock and no filesystem. The daemon (src/daemon/confinement-proof.ts) gathers the
// evidence and calls issueConfinementProof; verifyConfinementProof re-derives the digest and refuses tampering.

import type { EgressRule, Policy } from "../contract/validate.js";
import { ceilingAllows, parseBreakGlassGrant, widenPolicy, type BreakGlassConfig, type BreakGlassRecord } from "./break-glass.js";
import { canonicalDigest } from "./canonical-json.js";
import type { ComparisonReport } from "./confinement-derive.js";
import { egressKey } from "./confinement-graph.js";

// The stable identifier of this contract, cited by proofs and their verdicts.
const CONFINEMENT_PROOF_CONTRACT_ID = "realm-confinement-proof";

// The contract version. A verifier accepts exactly the version it publishes.
const CONFINEMENT_PROOF_VERSION = "1.0";

// The outcome of one check: it holds, it does not, or it could not be verified.
export type ConfinementProofStatus = "pass" | "fail" | "unproven";

// The verdict of the proof: PASS only when every check passes, FAIL when any check fails, else UNPROVEN.
export type ConfinementProofVerdict = "PASS" | "FAIL" | "UNPROVEN";

// The check set of a version 1 proof, in order.
const CONFINEMENT_PROOF_CHECK_IDS = ["comparison", "egress", "sandbox", "image", "break-glass"] as const;

// The id of one check.
export type ConfinementProofCheckId = (typeof CONFINEMENT_PROOF_CHECK_IDS)[number];

// One check: its id, its outcome and a short fixed-vocabulary detail naming why (never a value from the host).
export interface ConfinementProofCheck {
  readonly id: ConfinementProofCheckId;
  readonly status: ConfinementProofStatus;
  readonly detail: string;
}

// The overlay comparison as the proof carries it.
export interface ProofComparison {
  readonly overlay: boolean;
  readonly reproduced: number;
  readonly tightened: number;
  readonly widened: number;
  readonly widenedGrants: readonly string[];
}

// The egress rules in force (sorted host:port) and the part of them a live break-glass grant added.
export interface ProofEgress {
  readonly phase: string | null;
  readonly rules: readonly string[];
  readonly breakGlass: readonly string[];
}

// One live break-glass grant as the proof lists it.
export interface ProofGrant {
  readonly id: string;
  readonly kind: string;
  readonly grant: string;
  readonly approvedBy: number;
  readonly expiresAt: string;
}

// The break-glass state at request time: whether the feature is on and the grants that widen the confinement now.
export interface ProofBreakGlass {
  readonly enabled: boolean;
  readonly active: readonly ProofGrant[];
}

// The proof document. Every member is covered by `digest`, which is the canonical sha256 of the rest.
export interface ConfinementProof {
  readonly contractId: string;
  readonly contractVersion: string;
  readonly issuedAt: string;
  readonly sessionId: string;
  readonly verdict: ConfinementProofVerdict;
  // The canonical digest of the effective policy at request time (the daemon's policy with the live grants added).
  readonly policyDigest: string;
  // The sha256 of the digest-pinned image the session is configured with; null when the reference is not digest-pinned.
  readonly imageDigest: string | null;
  readonly comparison: ProofComparison | null;
  readonly egress: ProofEgress | null;
  readonly breakGlass: ProofBreakGlass | null;
  readonly checks: readonly ConfinementProofCheck[];
  readonly digest: string;
}

// What the overlay comparison found: no overlay is configured, the comparison report, the overlay cannot be read (the
// catalogue code), or the policy file cannot be read now.
export type ComparisonEvidence =
  | { readonly kind: "none" }
  | { readonly kind: "report"; readonly report: ComparisonReport }
  | { readonly kind: "fault"; readonly code: string }
  | { readonly kind: "unavailable" };

// What the hardening verifier found over the live container, or why there was nothing to verify.
export type SandboxEvidence =
  | { readonly kind: "verified" }
  | { readonly kind: "failed"; readonly property: string }
  | { readonly kind: "unproven"; readonly reason: "no-daemon" | "no-session" | "not-active" | "no-container" | "unreadable" };

// The facts a proof is issued from.
export interface ConfinementProofInput {
  readonly now: Date;
  readonly sessionId: string;
  // The daemon's policy, without the break-glass grants (the proof adds the live ones).
  readonly policy: Policy;
  // The policy file's own egress grants; undefined when the file cannot be read now.
  readonly baseEgress: readonly EgressRule[] | undefined;
  readonly comparison: ComparisonEvidence;
  // The rules in force and the phase, from the live session; undefined without one.
  // appliedToSandbox is false when the running sandbox's network policy was rendered from another phase than the one in
  // force (a phase switch does not rewrite a running sandbox), and the egress check is then unproven; absent counts as applied.
  readonly egress:
    | { readonly phase: string | null; readonly rules: readonly EgressRule[]; readonly appliedToSandbox?: boolean }
    | undefined;
  readonly sandbox: SandboxEvidence;
  // The configured image reference; undefined when it is unknown.
  readonly image: string | undefined;
  // The break-glass settings and the live grants; live is undefined when no daemon could be asked.
  readonly breakGlass: { readonly config: BreakGlassConfig; readonly live: readonly BreakGlassRecord[] | undefined };
}

const IMAGE_DIGEST_PATTERN = /@sha256:([0-9a-f]{64})$/;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DETAIL_PATTERN = /^[\x20-\x7E]{1,120}$/;

function check(id: ConfinementProofCheckId, status: ConfinementProofStatus, detail: string): ConfinementProofCheck {
  return { id, status, detail };
}

function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparisonOf(evidence: ComparisonEvidence): { readonly proof: ProofComparison | null; readonly check: ConfinementProofCheck } {
  switch (evidence.kind) {
    case "none":
      return {
        proof: { overlay: false, reproduced: 0, tightened: 0, widened: 0, widenedGrants: [] },
        check: check("comparison", "pass", "no-overlay-the-policy-file-grants-are-the-confinement"),
      };
    case "report": {
      const { report } = evidence;
      const proof: ProofComparison = {
        overlay: true,
        reproduced: report.reproduced,
        tightened: report.tightened,
        widened: report.widened,
        widenedGrants: report.entries.filter((entry) => entry.status === "WIDENED").map((entry) => entry.grant).sort(byCodeUnit),
      };
      return { proof, check: report.ok ? check("comparison", "pass", "overlay-reproduces-or-tightens-every-grant") : check("comparison", "fail", "overlay-widens-a-grant") };
    }
    case "fault":
      return { proof: null, check: check("comparison", "fail", `overlay-unreadable-${evidence.code}`.slice(0, 120)) };
    case "unavailable":
      return { proof: null, check: check("comparison", "unproven", "policy-file-unreadable") };
  }
}

function keysOf(rules: readonly EgressRule[]): readonly string[] {
  return [...new Set(rules.map(egressKey))].sort(byCodeUnit);
}

function egressOf(
  input: ConfinementProofInput,
  grantRules: readonly string[],
): { readonly proof: ProofEgress | null; readonly check: ConfinementProofCheck } {
  if (input.egress === undefined) {
    return { proof: null, check: check("egress", "unproven", "no-live-session") };
  }
  const rules = keysOf(input.egress.rules);
  const proof: ProofEgress = { phase: input.egress.phase, rules, breakGlass: grantRules };
  if (input.baseEgress === undefined) {
    return { proof, check: check("egress", "unproven", "policy-file-unreadable") };
  }
  if (input.egress.appliedToSandbox === false) {
    return { proof, check: check("egress", "unproven", "phase-not-applied-to-sandbox") };
  }
  const allowed = new Set([...input.baseEgress.map(egressKey), ...grantRules]);
  return rules.every((rule) => allowed.has(rule))
    ? { proof, check: check("egress", "pass", "rules-in-force-are-within-the-policy-and-live-grants") }
    : { proof, check: check("egress", "fail", "a-rule-in-force-is-outside-the-policy") };
}

function sandboxOf(evidence: SandboxEvidence): ConfinementProofCheck {
  switch (evidence.kind) {
    case "verified":
      return check("sandbox", "pass", "hardening-verifier-accepts-the-live-container");
    case "failed":
      return check("sandbox", "fail", `hardening-failed-${evidence.property}`.slice(0, 120));
    case "unproven":
      return check("sandbox", "unproven", evidence.reason);
  }
}

function imageOf(image: string | undefined, sandbox: SandboxEvidence): { readonly digest: string | null; readonly check: ConfinementProofCheck } {
  if (image === undefined) {
    return { digest: null, check: check("image", "unproven", "image-unknown") };
  }
  const digest = IMAGE_DIGEST_PATTERN.exec(image)?.[1];
  if (digest === undefined) {
    return { digest: null, check: check("image", "fail", "image-not-digest-pinned") };
  }
  return sandbox.kind === "verified"
    ? { digest, check: check("image", "pass", "digest-pinned-and-the-verified-container-runs-it") }
    : { digest, check: check("image", "unproven", "running-image-unproven") };
}

function breakGlassOf(input: ConfinementProofInput): { readonly proof: ProofBreakGlass | null; readonly check: ConfinementProofCheck } {
  const { config, live } = input.breakGlass;
  if (live === undefined) {
    return { proof: null, check: check("break-glass", "unproven", "no-daemon") };
  }
  const proof: ProofBreakGlass = {
    enabled: config.enabled,
    active: live.map((record) => ({
      id: record.id,
      kind: record.kind,
      grant: record.grant,
      approvedBy: record.approvedBy ?? -1,
      expiresAt: record.expiresAt ?? "",
    })),
  };
  const inside = live.every((record) => config.enabled && ceilingAllows(config, parseBreakGlassGrant(record.grant)));
  return {
    proof,
    check: inside
      ? check("break-glass", "pass", live.length === 0 ? "no-grant-is-live" : "every-live-grant-is-inside-the-ceiling")
      : check("break-glass", "fail", "a-live-grant-is-outside-the-ceiling"),
  };
}

// The verdict of a check set: FAIL when any check fails, else UNPROVEN when any is unproven, else PASS.
function verdictOf(checks: readonly ConfinementProofCheck[]): ConfinementProofVerdict {
  if (checks.some((entry) => entry.status === "fail")) {
    return "FAIL";
  }
  return checks.some((entry) => entry.status === "unproven") ? "UNPROVEN" : "PASS";
}

function bodyOf(proof: ConfinementProof): Record<string, unknown> {
  return {
    contractId: proof.contractId,
    contractVersion: proof.contractVersion,
    issuedAt: proof.issuedAt,
    sessionId: proof.sessionId,
    verdict: proof.verdict,
    policyDigest: proof.policyDigest,
    imageDigest: proof.imageDigest,
    comparison: proof.comparison,
    egress: proof.egress,
    breakGlass: proof.breakGlass,
    checks: proof.checks,
  };
}

// The digest a proof body must carry: the canonical sha256 of every member but the digest itself.
function confinementProofDigest(proof: ConfinementProof): string {
  return canonicalDigest(CONFINEMENT_PROOF_CONTRACT_ID, bodyOf(proof));
}

// Issues the proof of the evidence. The checks are fixed and in order; the verdict follows from them alone, so a proof with
// any unproven check is never PASS.
export function issueConfinementProof(input: ConfinementProofInput): ConfinementProof {
  const live = input.breakGlass.live ?? [];
  const grantRules = keysOf(
    live.flatMap((record) => {
      const grant = parseBreakGlassGrant(record.grant);
      return grant.kind === "egress" ? [grant.rule] : [];
    }),
  );
  const comparison = comparisonOf(input.comparison);
  const egress = egressOf(input, grantRules);
  const image = imageOf(input.image, input.sandbox);
  const breakGlass = breakGlassOf(input);
  const checks = [comparison.check, egress.check, sandboxOf(input.sandbox), image.check, breakGlass.check];
  const unsigned: Omit<ConfinementProof, "digest"> = {
    contractId: CONFINEMENT_PROOF_CONTRACT_ID,
    contractVersion: CONFINEMENT_PROOF_VERSION,
    issuedAt: input.now.toISOString(),
    sessionId: input.sessionId,
    verdict: verdictOf(checks),
    policyDigest: canonicalDigest("realm-confinement-proof-policy", { policy: widenPolicy(input.policy, live) }),
    imageDigest: image.digest,
    comparison: comparison.proof,
    egress: egress.proof,
    breakGlass: breakGlass.proof,
    checks,
  };
  return { ...unsigned, digest: confinementProofDigest({ ...unsigned, digest: "" }) };
}

// Why a presented proof was refused: it is not a version 1 proof document, its digest does not recompute over its own body, or
// its verdict or details disagree with its checks.
export type ConfinementProofRefusal = "malformed" | "digest-mismatch" | "inconsistent";

// The result of verifying a presented proof: accepted with its verdict, or refused with the reason.
export interface ConfinementProofVerification {
  readonly contractId: string;
  readonly contractVersion: string;
  readonly accepted: boolean;
  readonly reason: "accepted" | ConfinementProofRefusal;
  // The verdict the accepted proof carries; null for a refused one.
  readonly verdict: ConfinementProofVerdict | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCheck(value: unknown, id: ConfinementProofCheckId): value is ConfinementProofCheck {
  return (
    isObject(value) &&
    Object.keys(value).length === 3 &&
    value["id"] === id &&
    (value["status"] === "pass" || value["status"] === "fail" || value["status"] === "unproven") &&
    typeof value["detail"] === "string" &&
    DETAIL_PATTERN.test(value["detail"])
  );
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isProofComparison(value: unknown): boolean {
  return (
    value === null ||
    (isObject(value) &&
      typeof value["overlay"] === "boolean" &&
      Number.isInteger(value["reproduced"]) &&
      Number.isInteger(value["tightened"]) &&
      Number.isInteger(value["widened"]) &&
      isStringList(value["widenedGrants"]))
  );
}

function isProofEgress(value: unknown): boolean {
  return (
    value === null ||
    (isObject(value) && (value["phase"] === null || typeof value["phase"] === "string") && isStringList(value["rules"]) && isStringList(value["breakGlass"]))
  );
}

function isProofBreakGlass(value: unknown): boolean {
  return (
    value === null ||
    (isObject(value) &&
      typeof value["enabled"] === "boolean" &&
      Array.isArray(value["active"]) &&
      value["active"].every(
        (grant: unknown) =>
          isObject(grant) &&
          typeof grant["id"] === "string" &&
          typeof grant["kind"] === "string" &&
          typeof grant["grant"] === "string" &&
          Number.isInteger(grant["approvedBy"]) &&
          typeof grant["expiresAt"] === "string",
      ))
  );
}

// True when the value has the shape of a version 1 proof: every member present with its type, the five checks in order.
function isConfinementProof(value: unknown): value is ConfinementProof {
  if (!isObject(value) || Object.keys(value).length !== 12) {
    return false;
  }
  const checks = value["checks"];
  return (
    value["contractId"] === CONFINEMENT_PROOF_CONTRACT_ID &&
    value["contractVersion"] === CONFINEMENT_PROOF_VERSION &&
    typeof value["issuedAt"] === "string" &&
    !Number.isNaN(Date.parse(value["issuedAt"])) &&
    typeof value["sessionId"] === "string" &&
    (value["verdict"] === "PASS" || value["verdict"] === "FAIL" || value["verdict"] === "UNPROVEN") &&
    typeof value["policyDigest"] === "string" &&
    HEX_DIGEST_PATTERN.test(value["policyDigest"]) &&
    (value["imageDigest"] === null || (typeof value["imageDigest"] === "string" && HEX_DIGEST_PATTERN.test(value["imageDigest"]))) &&
    isProofComparison(value["comparison"]) &&
    isProofEgress(value["egress"]) &&
    isProofBreakGlass(value["breakGlass"]) &&
    Array.isArray(checks) &&
    checks.length === CONFINEMENT_PROOF_CHECK_IDS.length &&
    CONFINEMENT_PROOF_CHECK_IDS.every((id, index) => isCheck(checks[index], id)) &&
    typeof value["digest"] === "string" &&
    HEX_DIGEST_PATTERN.test(value["digest"])
  );
}

function verification(reason: "accepted" | ConfinementProofRefusal, verdict: ConfinementProofVerdict | null): ConfinementProofVerification {
  return Object.freeze({
    contractId: CONFINEMENT_PROOF_CONTRACT_ID,
    contractVersion: CONFINEMENT_PROOF_VERSION,
    accepted: reason === "accepted",
    reason,
    verdict,
  });
}

// Verifies one presented proof. It is accepted only when it is a well-formed version 1 proof, its digest recomputes over its own
// body, its verdict is the one its checks give, and its details agree with its checks (a widened grant cannot sit under a passing
// comparison, a break-glass grant cannot sit under a break-glass check that does not name one). The digest proves only
// self-consistency, not issuance.
export function verifyConfinementProof(value: unknown): ConfinementProofVerification {
  if (!isConfinementProof(value)) {
    return verification("malformed", null);
  }
  if (confinementProofDigest(value) !== value.digest) {
    return verification("digest-mismatch", null);
  }
  const statusOf = (id: ConfinementProofCheckId): ConfinementProofStatus | undefined => value.checks.find((entry) => entry.id === id)?.status;
  const widened = value.comparison !== null && value.comparison.widened > 0;
  const live = value.breakGlass !== null && value.breakGlass.active.length > 0;
  if (
    verdictOf(value.checks) !== value.verdict ||
    (widened && statusOf("comparison") === "pass") ||
    (value.breakGlass === null && statusOf("break-glass") !== "unproven") ||
    (live && statusOf("break-glass") === "unproven")
  ) {
    return verification("inconsistent", null);
  }
  return verification("accepted", value.verdict);
}
