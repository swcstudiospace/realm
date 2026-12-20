// realm confinement verify <receipt file> [--offline] (Realm 20, E4, FF-C-5): the verifier of a phase retirement receipt.
//
// When the daemon switches a session out of a confinement phase it issues a receipt (src/core/phase-retirement.ts, returned as the
// `retirement` member of the `realm confinement phase --to` reply). Its canonical digest proves only that the body is unchanged
// since it was built. This verifier accepts a receipt only when
//   1. its shape and digest hold (`malformed`, `digest-mismatch`),
//   2. its `anchor` is the link digest of the phase chain for the entered phase, the sequence number and the previous link it names
//      (`link-mismatch`; src/runtime/egress-phase-store.ts), and
//   3. the session's hash-chained audit log holds the egress.phase.end result line carrying that anchor
//      (src/audit/receipt-anchor.ts, the lookup `realm reset verify` and `realm lease verify` use): `unanchored:<verdict>` otherwise.
// `--offline` skips step 3 and says so (`anchor: "skipped"`). The file may hold the bare receipt or the whole reply of the phase
// switch. Exit 0 only when accepted; 1 when refused; 2 for a usage error or an unreadable file.

import { readFileSync } from "node:fs";
import { auditAnchorOf, type AnchorVerdict } from "../audit/receipt-anchor.js";
import { isPhaseRetirementReceipt, verifyPhaseRetirement } from "../core/phase-retirement.js";
import { EGRESS_PHASE_END_TOOL, linkDigest } from "../runtime/egress-phase-store.js";
import type { CliResult } from "./main.js";

// What the verifier reads. The state directory is needed unless the check is offline.
export interface PhaseVerifyDeps {
  // The state directory whose audit chain holds the anchor line. Undefined only for an offline check.
  readonly stateDir: string | undefined;
  // Reads a receipt file. Production reads the file; a test passes a fake.
  readonly readReceiptFile?: (path: string) => string;
}

// The words after `verify`, or undefined for a usage error (no file, a second file, an unknown flag, a repeated --offline).
export function parsePhaseVerifyArgs(words: readonly string[]): { readonly file: string; readonly offline: boolean } | undefined {
  let file: string | undefined;
  let offline = false;
  for (const word of words) {
    if (word === "--offline" && !offline) {
      offline = true;
    } else if (!word.startsWith("--") && file === undefined) {
      file = word;
    } else {
      return undefined;
    }
  }
  return file === undefined ? undefined : { file, offline };
}

// The receipt in a parsed file: the document itself, or the `retirement` member of a phase switch reply.
function receiptOf(parsed: unknown): unknown {
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "retirement" in parsed ? parsed.retirement : parsed;
}

// Verifies one receipt file: shape and digest, the link, then the audit-chain anchor unless offline.
export function runPhaseVerify(args: { readonly file: string; readonly offline: boolean }, deps: PhaseVerifyDeps): CliResult {
  let raw: string;
  try {
    raw = (deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(args.file);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm confinement: the receipt file could not be read: ${args.file}\n` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = undefined;
  }
  const receipt = receiptOf(parsed);
  const verdict = verifyPhaseRetirement(receipt);
  let reason: string = verdict.reason;
  let anchor: AnchorVerdict | "skipped" = "skipped";
  if (verdict.accepted && isPhaseRetirementReceipt(receipt)) {
    if (linkDigest(receipt.sessionId, receipt.next, receipt.seq, receipt.prevLink) !== receipt.anchor) {
      reason = "link-mismatch";
    } else if (!args.offline) {
      anchor =
        deps.stateDir === undefined
          ? "no-chain"
          : auditAnchorOf(deps.stateDir, receipt.sessionId, { tool: EGRESS_PHASE_END_TOOL, digest: receipt.anchor });
      if (anchor !== "anchored") {
        reason = `unanchored:${anchor}`;
      }
    }
  }
  const accepted = reason === "accepted";
  return {
    exitCode: accepted ? 0 : 1,
    stdout: `${JSON.stringify({ accepted, reason, anchor })}\n`,
    stderr: accepted ? "" : `realm confinement: the receipt is ${reason}\n`,
  };
}
