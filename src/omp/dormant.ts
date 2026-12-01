export type { DormantLoadProof } from "./dormant-types.js";

// The Omp dormant-load proof (dual-host Step 4, n2 Unit U3, SPE-42342):
// proves, from an import closure alone, that the Omp load path is
// machine-free by construction. Pure and synchronous: no I/O, no
// environment access, no adapter invocation, and nothing here can start a
// machine — the only actuation this module has is refusing.
//
// Fail-closed with POLICY_DENIED (src/core/errors.ts), the code whose
// catalogue entry already carries retryable false and no cause code:
//   - any entry matching /src\/(machine|autonogrammer)\//i is a machine
//     edge; the refusal names the offending import(s) and the closure is
//     never silently extended to accommodate them;
//   - a closure with no daemon attach edge (src/host/attach — the import
//     src/omp/extension.ts actually carries, as ../host/attach.js) is not
//     dormant load at all, so the missing attach edge refuses too.
// The catalogue reason itself is left untouched (only src/core/errors.ts
// defines reasons); following the SchemaInvalidError precedent
// (src/contract/validate.ts), the naming rides on the refusal's message
// and detail, never on the catalogue reason. A closure that cannot even
// be read as a string list refuses the same way, not with a raw error.

import { posix } from "node:path";
import { RealmError } from "../core/errors.js";
import type { DormantLoadProof } from "./dormant-types.js";

// The daemon attach module the extension entry imports (createDaemonAttach
// from ../host/attach.js in src/omp/extension.ts, i.e. src/host/attach).
const ATTACH_MODULE = "src/host/attach";

// The machine-edge test, exactly as frozen: any src/machine/ or
// src/autonogrammer/ edge, case-insensitive.
const MACHINE_EDGE = /src\/(machine|autonogrammer)\//i;

const MODULE_EXTENSION = /\.(?:js|mjs|cjs|ts|mts|cts)$/i;

// A POLICY_DENIED refusal that names what it refused. The code, retryable
// and causeCode come unchanged from the catalogue entry; only the message
// carries the naming, so the catalogue reason stays the single source of
// the reason text.
class DormantRefusal extends RealmError {
  // What the refusal names (the offending import, or the missing edge).
  // Never a value beyond the import string the caller supplied.
  readonly detail: string;

  constructor(detail: string) {
    super("POLICY_DENIED");
    this.detail = detail;
    this.message = `${this.reason} ${detail}`;
  }
}

// The entry written as a src/-rooted path, so the frozen machine-edge
// pattern and the attach-module comparison read the same form whether the
// closure lists canonical src/ paths, the extension entry's own relative
// specifiers (resolved against src/omp, where extension.ts lives), or
// absolute paths through src/. Bare specifiers (node:, package names) are
// left as-is and match neither pattern.
function canonicalPath(entry: string): string {
  const raw = entry.trim().replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
    const srcIndex = raw.indexOf("/src/");
    if (srcIndex >= 0) {
      return posix.normalize(raw.slice(srcIndex + 1));
    }
    return raw;
  }
  if (raw.startsWith("src/")) {
    return posix.normalize(raw);
  }
  if (raw.startsWith("./") || raw.startsWith("../") || raw === "." || raw === "..") {
    return posix.normalize(posix.join("src/omp", raw));
  }
  return raw;
}

function isMachineEdge(entry: string): boolean {
  return MACHINE_EDGE.test(entry) || MACHINE_EDGE.test(canonicalPath(entry));
}

function isAttachEdge(entry: string): boolean {
  return canonicalPath(entry).replace(MODULE_EXTENSION, "") === ATTACH_MODULE;
}

// The closure as a plain list, or a refusal when it cannot be read as
// one: a provider function that throws, a non-list, or a non-string entry
// all fail closed rather than surfacing a raw error.
function closureEntries(
  importClosure: readonly string[] | (() => readonly string[]),
): readonly string[] {
  let entries: readonly string[];
  try {
    entries = typeof importClosure === "function" ? importClosure() : importClosure;
  } catch {
    throw new DormantRefusal("The import closure could not be read.");
  }
  const unknownEntries: readonly unknown[] = entries;
  if (!Array.isArray(unknownEntries) || unknownEntries.some((entry) => typeof entry !== "string")) {
    throw new DormantRefusal("The import closure is not a list of import strings.");
  }
  return unknownEntries as readonly string[];
}

// Proves the dormant load path from an import closure (a list, or a
// provider returning one). Returns the proof only when the closure holds
// the real daemon attach edge and zero machine edges; every other outcome
// is POLICY_DENIED. `machineLatencyMs` is the literal 0 by construction:
// with no machine edge in the closure there is no import and no adapter
// invocation whose latency could be measured, so the value is asserted,
// never timed.
export function proveDormantLoad(
  importClosure: readonly string[] | (() => readonly string[]),
): DormantLoadProof {
  const entries = closureEntries(importClosure);
  const machineImports = entries.filter(isMachineEdge);
  if (machineImports.length > 0) {
    throw new DormantRefusal(`Offending machine import: ${machineImports.join(", ")}.`);
  }
  if (!entries.some(isAttachEdge)) {
    throw new DormantRefusal(`Missing daemon attach import: ${ATTACH_MODULE}.`);
  }
  return { machineImports: [], machineLatencyMs: 0, attachServed: true };
}
