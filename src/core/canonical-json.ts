// Canonical JSON and the domain-separated digest over it, for the Realm 20 documents whose digest any consumer must be
// able to recompute from the document alone (the confinement proof, the break-glass decision records). The rule is the
// one the binding receipt and the anchor digests use: object keys sorted at every depth, no whitespace, undefined read
// as null. Pure: no clock, environment or I/O.

import { createHash } from "node:crypto";

// The canonical form of one value: object keys sorted at every depth, no whitespace, undefined read as null.
export function canonicalJson(value: unknown): string {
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

// The sha256 hex of the canonical form of the payload under a domain name, so a digest of one family can never be
// confused with a digest of another family over the same members.
export function canonicalDigest(domain: string, payload: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(canonicalJson({ kind: domain, ...payload }), "utf8").digest("hex");
}
