// The audit-chain anchor of a self-verifying receipt (Realm 20, FF-R-5). A receipt of the lease, clean-room or reset families
// carries a canonical digest over its own body: anyone can write a body and recompute the digest, so the digest proves
// self-consistency, not that the event happened. The daemon, though, wrote a result line naming the receipt's digest into the
// session's hash-chained audit log when it issued the receipt, and only the daemon's own issuance writes such a line. A verifier
// that finds the line in a chain that verifies has an anchor: the receipt is the one the daemon issued, not a forgery.
//
// This module reads the chain; it never writes. The answer is one of four, and only "anchored" accepts:
//   anchored       the chain of the session verifies and holds a result line of the expected tool, outcome "ok", with this digest.
//   not-anchored   the chain verifies and holds no such line (a forged or an unfinished receipt).
//   chain-invalid  the chain does not verify (a broken hash link, a torn or unreadable file): nothing in it is trusted.
//   no-chain       the session has no audit file at this state directory, or the id is not a session id (no file is opened).
// The residual limit (a same-user process that can append to the chain with the daemon's own writer, or rewrite it whole) is the
// audit chain's own, and is covered by its anchors and pins, not by this check.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isSessionId } from "../session/paths.js";
import { checkAuditFile } from "./chain.js";

// What a receipt's anchor line must look like.
export interface AnchorExpectation {
  // The `tool` of the result line the daemon wrote when it issued the receipt (for example `session.reap` or `verify.clean`).
  readonly tool: string;
  // The receipt's canonical digest, which the line carries as its `sha256`.
  readonly digest: string;
}

// The verdict of one anchor lookup.
export type AnchorVerdict = "anchored" | "not-anchored" | "chain-invalid" | "no-chain";

// A line of the chain as an object, or undefined when it is not one. The chain check has already passed when this runs, so a
// physical line that is not a JSON object is a line that cannot be an anchor: it is skipped, never trusted.
function lineObject(text: string): Record<string, unknown> | undefined {
  if (text.length === 0) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// Looks for the anchor line of a receipt in the audit chain of a session under a state directory. The session id comes from the
// receipt, and an audit file name is built from it, so an id that is not a session id is refused here before any path is built.
export function auditAnchorOf(stateDir: string, sessionId: string, expected: AnchorExpectation): AnchorVerdict {
  if (!isSessionId(sessionId)) {
    return "no-chain";
  }
  const file = join(stateDir, "audit", `${sessionId}.jsonl`);
  if (!existsSync(file)) {
    return "no-chain";
  }
  if (!checkAuditFile(file).ok) {
    return "chain-invalid";
  }
  for (const text of readFileSync(file, "utf8").split("\n")) {
    const line = lineObject(text);
    if (
      line !== undefined &&
      line["tool"] === expected.tool &&
      line["phase"] === "result" &&
      line["outcome"] === "ok" &&
      line["sha256"] === expected.digest
    ) {
      return "anchored";
    }
  }
  return "not-anchored";
}
