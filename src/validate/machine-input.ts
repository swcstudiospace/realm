// Machine input validation (U5, SPE-42344; dual-host plan Step 2). The frozen leaf
// every later dual-host unit consumes: one entry, one refusal code, no partial
// write. This module is pure and synchronous: no I/O, no environment access, no
// async boundary, so there is no timeout to set and no failure to report beyond
// SCHEMA_INVALID. The refusal names no field value, so no secret reaches a log.
//
// Deliberately no named-schema validation (src/contract/validate.ts): that
// wrapper only compiles the frozen schemas under src/contract/*.schema.json,
// and adding a machine-input schema file is outside this unit's owned files.
// The closed key set below mirrors loadRuntimeConfig's ACCEPTED_KEYS pattern in
// src/runtime/config.ts instead.

import { isAbsolute, normalize } from "node:path";
import { isCredentialDenied } from "../fs/credentials.js";

/**
 * The validated machine input: a digest-pinned runtime image, the two absolute
 * canonical roots, and positive-integer CPU/memory sizing.
 */
export interface MachineInput {
  /** Digest-pinned runtime image (name@sha256:digest). Desktop variants are refused. */
  readonly image: string;
  /** Absolute, canonical, traversal-free workspace root; credential paths are denied. */
  readonly workspace: string;
  /** Absolute, canonical, traversal-free state directory; credential paths are denied. */
  readonly stateDir: string;
  /** Positive integer CPU allocation. */
  readonly cpu: number;
  /** Positive integer memory allocation. */
  readonly mem: number;
}

// Digest pinning is defined by form, not by one constant: src/runtime/config.ts
// supplies no default image (Phase 3) and requires IMAGE_PATTERN above at load.
// The runtime image is therefore exactly "matches this pattern" — any tag-only
// or otherwise unpinned reference is SCHEMA_INVALID — plus the dual-host rule
// that no desktop variant is ever admitted.
const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;

const ACCEPTED_KEYS: Readonly<Record<string, true>> = {
  image: true,
  workspace: true,
  stateDir: true,
  cpu: true,
  mem: true,
};

function invalid(): { ok: false; code: "SCHEMA_INVALID" } {
  return { ok: false, code: "SCHEMA_INVALID" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Lexical canonicalization only (no filesystem access): the value must already
// be in normal form. normalize() collapses "..", "." and duplicate separators,
// so equality with the input rejects any unresolved traversal such as
// /srv/../etc, while a plain absolute path passes unchanged.
function isCanonicalAbsolute(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && normalize(value) === value;
}

// The src/fs credential-path denial (CREDENTIAL_PATTERNS, via isCredentialDenied)
// matched against the canonical absolute path without its leading separator, so
// a workspace or state directory at or under .ssh, .env, *.pem and the other
// denied shapes is SCHEMA_INVALID. Fail-closed: the whole path is matched.
function isCredentialPath(value: string): boolean {
  return isCredentialDenied(value.slice(1));
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * Validates an untrusted machine input. Returns the typed value on success, or
 * a single SCHEMA_INVALID failure on any violation; never throws and never
 * writes anything, so a refusal leaves no partial state.
 *
 * @param bounds - Optional configured CPU/memory ceilings supplied by the
 *  caller. TODO gate OPEN-3 (machine-session CPU/mem sizing): src/runtime/config.ts
 *  carries no machine-size bounds, so without them only positive-integer-ness
 *  is enforced and the configured bound stays open until the OPEN-3 pick lands.
 */
export function validateMachineInput(
  input: unknown,
  bounds?: { readonly maxCpu?: number; readonly maxMem?: number },
): { ok: true; value: MachineInput } | { ok: false; code: "SCHEMA_INVALID" } {
  if (!isPlainObject(input)) {
    return invalid();
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(ACCEPTED_KEYS, key)) {
      return invalid();
    }
  }
  const image = input["image"];
  const workspace = input["workspace"];
  const stateDir = input["stateDir"];
  const cpu = input["cpu"];
  const mem = input["mem"];
  if (typeof image !== "string" || !IMAGE_PATTERN.test(image) || image.toLowerCase().includes("desktop")) {
    return invalid();
  }
  if (!isCanonicalAbsolute(workspace) || isCredentialPath(workspace)) {
    return invalid();
  }
  if (!isCanonicalAbsolute(stateDir) || isCredentialPath(stateDir)) {
    return invalid();
  }
  if (!isPositiveInteger(cpu) || !isPositiveInteger(mem)) {
    return invalid();
  }
  if ((bounds?.maxCpu !== undefined && cpu > bounds.maxCpu) || (bounds?.maxMem !== undefined && mem > bounds.maxMem)) {
    return invalid();
  }
  return {
    ok: true,
    value: Object.freeze({ image, workspace, stateDir, cpu, mem }),
  };
}
