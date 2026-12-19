// The environment-parity inventory (Realm 20, E4, FF-C-5): the document that declares which authorities an environment is
// allowed to hold at all, independently of the policy file and of the confinement graph. The confinement overlay is derived from
// the base policy, so comparing it with that same policy can never show a grant that the policy and the overlay both over-grant;
// comparing the grants that stay in force with this inventory can (src/core/confinement-derive.ts, compare). The policy key
// confinement.parityPath names the file; it is read at load, outside the workspace roots, like the overlay.
//
// The document is closed and fails closed: any deviation is SCHEMA_INVALID, and its digest must recompute, so a truncated or edited
// inventory is refused instead of narrowing or widening the comparison. A grant is named by the id the confinement inventory uses
// (egress:<host>:<port>, workspace-root:<absolute path>, capability:<host or *>:<capability>, shell:enabled, credential:<pattern>).
// Pure: no file system, environment, clock or I/O.

import { Buffer } from "node:buffer";
import { CONFINEMENT_MAX_BYTES, confinementDigest } from "./confinement-graph.js";
import { makeRealmError } from "./errors.js";

// The `kind` field every environment-parity inventory carries (a document of another kind is refused).
const PARITY_INVENTORY_KIND = "realm-env-parity-inventory";
// The version of the environment-parity inventory document format.
const PARITY_INVENTORY_VERSION = 1;

const MAX_GRANTS = 4096;
const MAX_GRANT_CHARS = 1024;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

// A parsed environment-parity inventory: the grant ids it admits, sorted and unique.
export interface ParityInventory {
  readonly grants: readonly string[];
  // The digest the document carries, which the parser has checked against the grants.
  readonly digest: string;
}

function fail(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

// The digest an inventory of these grants carries: over the sorted, de-duplicated ids.
function parityDigestOf(grants: readonly string[]): string {
  return confinementDigest([...new Set(grants)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
}

// Parses an environment-parity inventory document. Throws SCHEMA_INVALID for anything malformed, for a repeated grant and for a
// digest that does not recompute.
export function parseParityInventory(text: string): ParityInventory {
  if (Buffer.byteLength(text, "utf8") > CONFINEMENT_MAX_BYTES) {
    return fail();
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    // The parser message can quote document content, so it is discarded.
    return fail();
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    return fail();
  }
  const record = root as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "kind" && key !== "version" && key !== "grants" && key !== "digest") ||
    record["kind"] !== PARITY_INVENTORY_KIND ||
    record["version"] !== PARITY_INVENTORY_VERSION
  ) {
    return fail();
  }
  const listed = record["grants"];
  const digest = record["digest"];
  if (!Array.isArray(listed) || listed.length > MAX_GRANTS || typeof digest !== "string" || !DIGEST_PATTERN.test(digest)) {
    return fail();
  }
  const grants = (listed as readonly unknown[]).map((entry): string => {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_GRANT_CHARS) {
      return fail();
    }
    return entry;
  });
  if (new Set(grants).size !== grants.length || digest !== parityDigestOf(grants)) {
    return fail();
  }
  return { grants: [...grants].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)), digest };
}
