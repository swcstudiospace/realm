// Shared fixtures of the sandbox health tests (Realm 20 E11, E12): a declared baseline, the observation that matches it, and helpers
// to build reports and policies. Nothing here touches the file system or a clock.

import { validate, type HealthPolicy, type Policy } from "../../src/contract/validate.js";
import { evaluateDrift, type DriftBaseline, type DriftReport } from "../../src/health/drift.js";

type DriftObservation = Parameters<typeof evaluateDrift>[4];

export const SESSION = "pa1b2c3d4e5f6";
export const AT = "2026-12-19T10:00:00.000Z";
export const INTERVAL_MS = 300_000;
export const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;
export const POLICY_DIGEST = "b".repeat(64);

export const TOOLCHAINS: Readonly<Record<string, string>> = { typescript: "5.9.3", python: "3.11.2", rust: "1.98.1" };
// The io.realm.toolchains label of an image that matches TOOLCHAINS, in a different order than the sorted form on purpose.
export const TOOLCHAINS_LABEL = "rust=1.98.1,typescript=5.9.3,python=3.11.2";

export const BASELINE: DriftBaseline = { imageDigest: IMAGE_DIGEST, toolchains: TOOLCHAINS, policyDigest: POLICY_DIGEST };

export const MATCHING: DriftObservation = {
  imageDigest: IMAGE_DIGEST,
  toolchainsLabel: TOOLCHAINS_LABEL,
  policyDigest: POLICY_DIGEST,
  hardeningFailures: [],
};

export function driftReport(observation: Partial<DriftObservation> = {}, sessionId: string = SESSION, at: string = AT): DriftReport {
  return evaluateDrift(sessionId, at, INTERVAL_MS, BASELINE, { ...MATCHING, ...observation });
}

// A validated policy with the named health members (the schema fills the defaults of the rest).
export function policyWithHealth(health: unknown): Policy {
  const result = validate("policy", { health });
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

export function healthPolicy(health: unknown): HealthPolicy {
  const policy = policyWithHealth(health).health;
  if (policy === undefined) {
    throw new Error("the policy carries no health key");
  }
  return policy;
}
