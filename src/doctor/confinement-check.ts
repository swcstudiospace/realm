// The confinement doctor item (Realm 20, E4), placed before host-plugins in the report. It evaluates the confinement
// overlay named by the policy key confinement.overlayPath against the policy file's own grants, exactly as the policy
// loader does at start (src/core/policy.ts), and says why a load would fail. It carries catalogue codes, counts and
// grant kinds only: a detail never names a host, a path or any other value read from the policy or the overlay.
//
//   no policy file, or no overlay configured   pass: nothing is narrowed, egress, roots and capabilities are the policy's
//   overlay unreadable or malformed            fail: the policy load refuses (POLICY_DENIED or SCHEMA_INVALID)
//   overlay widens a grant (WIDENED)           fail: the policy load refuses (POLICY_DENIED)
//   capability tokens off with an overlay      fail: the overlay's capability ceiling is enforced only by the token gate,
//                                              so the policy load refuses (POLICY_DENIED) rather than report it tightened
//   overlay derived against another base       warn: it still narrows, but the policy changed since it was derived
//   overlay narrows the base                   pass, with the reproduced and tightened counts
//
// A policy file that cannot be loaded at all warns that the item was not evaluated; the policy-file item already fails
// that fault. Every report states that the external environment-parity baseline has not been consumed. Read-only and
// manual-only: heal never edits the policy or the overlay, so the fix names the command that regenerates the overlay.

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { capabilityPolicyOf } from "../capability/admit.js";
import { compare, inventoryDigest, inventoryOf, type GrantInventory } from "../core/confinement-derive.js";
import { parseConfinementOverlay, type ConfinementOverlay } from "../core/confinement-graph.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { loadBasePolicyFile, loadPolicyFile } from "../core/policy.js";
import type { CheckResult } from "./checks.js";

const ID = "confinement" as const;
const BASELINE_NOTE = "the external environment-parity baseline has not been consumed (inventory source in-repo-derived)";
const REDERIVE_FIX =
  "regenerate the overlay with realm confinement derive --graph <graph file> --json (its overlay member is the overlay file), fix any refused or WIDENED grant in the graph, then realm down and realm up; heal never edits the policy or the overlay";

// What the probe reports: no overlay is configured (or there is no policy file), the overlay is configured but cannot
// be read or parsed (the catalogue code), or the overlay as parsed beside the grant inventory of the policy file's own
// policy. A policy file that cannot be loaded is a throw, not a reading.
type ConfinementReading =
  | { readonly kind: "none" }
  | { readonly kind: "fault"; readonly code: string }
  | { readonly kind: "tokens-off" }
  | { readonly kind: "overlay"; readonly overlay: ConfinementOverlay; readonly inventory: GrantInventory };

export type ConfinementProbe = () => ConfinementReading;

interface ConfinementCheckOptions {
  readonly policyPath?: string;
  readonly probe?: ConfinementProbe;
}

// Reads the overlay the way the loader does: an absolute path, the overlay parsed, and (when it does not widen the
// policy, which the check reports grant by grant) the whole load run once more so a refusal the comparison cannot see,
// an overlay inside a workspace root, is reported as the refusal it is.
function defaultReading(policyPath: string | undefined): ConfinementReading {
  if (policyPath === undefined) {
    return { kind: "none" };
  }
  const base = loadBasePolicyFile(policyPath);
  const overlayPath = base.confinement?.overlayPath;
  if (overlayPath === undefined) {
    return { kind: "none" };
  }
  if (capabilityPolicyOf(base).mode !== "enforce") {
    return { kind: "tokens-off" };
  }
  try {
    if (!isAbsolute(overlayPath)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const overlay = parseConfinementOverlay(readFileSync(overlayPath, "utf8"));
    const inventory = inventoryOf(base);
    if (compare(overlay, inventory).ok) {
      loadPolicyFile(policyPath);
    }
    return { kind: "overlay", overlay, inventory };
  } catch (error: unknown) {
    return { kind: "fault", code: error instanceof RealmError ? error.code : "POLICY_DENIED" };
  }
}

export function confinementCheck(options: ConfinementCheckOptions): CheckResult {
  const probe = options.probe ?? ((): ConfinementReading => defaultReading(options.policyPath));
  let reading: ConfinementReading;
  try {
    reading = probe();
  } catch {
    return {
      id: ID,
      status: "warn",
      detail:
        "the confinement overlay was not evaluated: the policy file cannot be loaded on this run (the policy-file item names the fault)",
      fix: "Correct the policy file as the policy-file item directs, then rerun doctor.",
    };
  }
  if (reading.kind === "fault") {
    return {
      id: ID,
      status: "fail",
      detail: `the confinement overlay cannot be read or is malformed (${reading.code}), so the policy load refuses and the daemon does not start; ${BASELINE_NOTE}`,
      fix: REDERIVE_FIX,
    };
  }
  if (reading.kind === "tokens-off") {
    return {
      id: ID,
      status: "fail",
      detail: `a confinement overlay is configured while capabilityTokens.mode is not enforce: the overlay's capability ceiling is applied only by the capability gate, which does not exist then, so the policy load refuses with POLICY_DENIED and the daemon does not start; ${BASELINE_NOTE}`,
      fix: "Set capabilityTokens.mode to enforce (or remove it, enforce is the default) in the policy file, or remove confinement.overlayPath, then realm down and realm up; heal never edits the policy or the overlay.",
    };
  }
  if (reading.kind === "none") {
    return {
      id: ID,
      status: "pass",
      detail: `no confinement overlay is configured, so egress, workspace roots and capabilities are the policy file's own; ${BASELINE_NOTE}`,
      fix: null,
    };
  }
  const report = compare(reading.overlay, reading.inventory);
  if (!report.ok) {
    const kinds = [...new Set(report.entries.filter((entry) => entry.status === "WIDENED").map((entry) => entry.kind))].join(", ");
    return {
      id: ID,
      status: "fail",
      detail: `the confinement overlay widens ${String(report.widened)} grant(s) of the policy (${kinds}), so the policy load refuses with POLICY_DENIED; ${BASELINE_NOTE}`,
      fix: REDERIVE_FIX,
    };
  }
  const counts = `${String(report.reproduced)} grant(s) reproduced, ${String(report.tightened)} tightened, none widened; ${String(reading.overlay.phases.length)} phase(s), starting in the initial phase`;
  if (reading.overlay.inventoryDigest !== inventoryDigest(reading.inventory)) {
    return {
      id: ID,
      status: "warn",
      detail: `the confinement overlay was derived against a different policy than the one on disk, though it still only narrows it (${counts}); ${BASELINE_NOTE}`,
      fix: REDERIVE_FIX,
    };
  }
  return {
    id: ID,
    status: "pass",
    detail: `the confinement overlay narrows the policy: ${counts}; ${BASELINE_NOTE}`,
    fix: null,
  };
}
