// realm reset verify <receipt file> [--offline] (Realm 20, E18, FF-R-5): the verifier of a reset receipt.
//
// A reset receipt carries a canonical digest over its own body, and any body can be re-digested, so the digest proves the body is
// unchanged since it was written, not that a reset happened. The daemon-side machinery (src/session/reset.ts) writes a `reset.end`
// result line naming the receipt's digest into the session's hash-chained audit log when a reset commits. This verifier accepts a
// receipt only when its shape and digest hold and that line is in a chain that verifies (src/audit/receipt-anchor.ts, the same
// lookup `realm lease verify` and `realm verify-clean --verify` use). `--offline` skips the chain and says so in the verdict.
// Exit 0 only when accepted; 1 when refused; 2 for a usage error or an unreadable file.

import { readFileSync } from "node:fs";
import { auditAnchorOf, type AnchorVerdict } from "../audit/receipt-anchor.js";
import { isResetReceipt, verifyResetReceipt } from "../core/reset-contract.js";
import type { CliResult } from "./main.js";

// The words after `verify`: one receipt file and optionally --offline.
export interface ResetVerifyArgs {
  readonly file: string;
  readonly offline: boolean;
}

// What the verifier reads. The state directory is needed unless the check is offline.
export interface ResetVerifyDeps {
  // The state directory whose audit chain holds the anchor line. Undefined only for an offline check.
  readonly stateDir: string | undefined;
  // Reads a receipt file. Production reads the file; a test passes a fake.
  readonly readReceiptFile?: (path: string) => string;
}

// The words after `verify`, or undefined for a usage error (no file, a second file, an unknown flag, a repeated --offline).
export function parseResetVerifyArgs(words: readonly string[]): ResetVerifyArgs | undefined {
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

// Verifies one receipt file: shape, digest, then the audit-chain anchor unless offline.
export function runResetVerify(args: ResetVerifyArgs, deps: ResetVerifyDeps): CliResult {
  let raw: string;
  try {
    raw = (deps.readReceiptFile ?? ((path) => readFileSync(path, "utf8")))(args.file);
  } catch {
    return { exitCode: 2, stdout: "", stderr: `realm reset: the receipt file could not be read: ${args.file}\n` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = undefined;
  }
  const shaped = isResetReceipt(parsed) ? parsed : undefined;
  // The expectation is the receipt's own session and workspace: this check has no outside fact to compare them with.
  const verdict = verifyResetReceipt(parsed, { sessionId: shaped?.sessionId ?? "", workspaceRoot: shaped?.workspaceRoot ?? "" });
  let anchor: AnchorVerdict | "skipped" = "skipped";
  if (verdict.accepted && !args.offline && shaped !== undefined) {
    anchor =
      deps.stateDir === undefined
        ? "no-chain"
        : auditAnchorOf(deps.stateDir, shaped.sessionId, { tool: "reset.end", digest: shaped.digest });
  }
  const accepted = verdict.accepted && (anchor === "skipped" || anchor === "anchored");
  const reason = accepted || !verdict.accepted ? verdict.reason : `unanchored:${anchor}`;
  return {
    exitCode: accepted ? 0 : 1,
    stdout: `${JSON.stringify({ ...verdict, accepted, reason, anchor })}\n`,
    stderr: accepted ? "" : `realm reset: the receipt is ${reason}\n`,
  };
}
