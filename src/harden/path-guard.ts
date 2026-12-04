// Phase 75 path-safety predicates for threat rows R5-1..R5-4 (SPE-41499).
// These mirror, by reference, the semantics already enforced by
// src/validate/machine-input.ts (isCanonicalAbsolute, isCredentialPath) and
// src/fs/credentials.ts (CREDENTIAL_PATTERNS, isCredentialDenied). The mirror
// is deliberate and narrow: this module takes only a type-only import from
// the validator, so it can be used as a hermetic proof predicate without
// loading the validation graph. The evidence rows in threat-rows.ts cite the
// enforcing code; these predicates prove the same shapes on plain strings.

import { isAbsolute, normalize } from "node:path";
import type { MachineInput } from "../validate/machine-input.js";

// The validated machine input these predicates guard: roots must be canonical
// absolute paths and must not be credential-shaped. Referencing the type (not
// the runtime validator) keeps the coupling to documentation by reference.
export type GuardedMachineInput = Pick<MachineInput, "workspace" | "stateDir">;

/** True only when the value is an absolute path already in normal form. */
export function isCanonicalAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && normalize(value) === value;
}

/** True when the value is a traversal or otherwise non-canonical path. */
export function isTraversalDenied(value: unknown): boolean {
  return !isCanonicalAbsolutePath(value);
}

// Credential-denial markers, mirroring CREDENTIAL_PATTERNS in
// src/fs/credentials.ts by segment shape (not by importing the glob table):
// a denied segment anywhere in the path denies the whole path.
const DENIED_SEGMENTS: readonly string[] = Object.freeze([
  ".ssh",
  ".env",
  ".aws",
  ".azure",
  ".gnupg",
  ".docker",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);
const DENIED_SEGMENT_SUFFIXES: readonly string[] = Object.freeze([".pem", ".key"]);

/** True when any path segment is a credential-denied shape. */
export function isCredentialDeniedPath(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return value
    .split("/")
    .some(
      (segment) =>
        DENIED_SEGMENTS.includes(segment) ||
        DENIED_SEGMENT_SUFFIXES.some((suffix) => segment.endsWith(suffix) && segment.length > suffix.length) ||
        segment.startsWith(".env.") ||
        segment.startsWith("id_rsa.") ||
        segment.startsWith("id_ed25519."),
    );
}

/**
 * True when a machine input's roots are both canonical absolute and not
 * credential-shaped. A non-object or missing root fails closed (true = denied).
 */
export function isMachinePathDenied(input: GuardedMachineInput): boolean {
  return (
    isTraversalDenied(input.workspace) ||
    isTraversalDenied(input.stateDir) ||
    isCredentialDeniedPath(input.workspace) ||
    isCredentialDeniedPath(input.stateDir)
  );
}
