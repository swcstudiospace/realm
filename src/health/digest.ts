// The canonical digest the sandbox health modules share (Realm 20 E11, E12): a sorted-key, whitespace-free JSON form and a
// domain-separated sha256 over it. The serialisation is part of the contract, because a digest recorded at one time is compared with a
// digest computed at another: two values with the same members always give the same digest, whatever the key order. An undefined
// member reads as null, as in the binding receipt (src/core/binding-receipt.ts), whose copy of this rule is private there.

import { createHash } from "node:crypto";
import type { Policy } from "../contract/validate.js";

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

// A sha256 hex digest over the canonical form of a payload, separated by a domain so a digest of one kind never equals a digest of another.
export function domainDigest(domain: string, payload: unknown): string {
  return createHash("sha256").update(canonicalJson({ domain, payload }), "utf8").digest("hex");
}

const POLICY_DOMAIN = "realm.policy.v1";

// The digest of an effective policy: the validated policy value with its defaults filled in, so a policy file that names a default
// and one that leaves it out give the same digest. It is the hash the drift sentinel records at session create and compares later.
export function policyDigest(policy: Policy): string {
  return domainDigest(POLICY_DOMAIN, policy);
}
