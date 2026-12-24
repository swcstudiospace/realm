// The binding receipt of a confinement phase switch (Realm 20, E1, E10, FF-C-3). The lease fence and the capability token say who
// may call the egress-phase control method; they do not say that the session's binding was just proven live. A policy that asks
// for more (confinement.requireBindingReceipt: true, off by default) makes a switch present the receipt `realm preflight` issued,
// as every other phase seam does: signed by the daemon's anchor key, naming this project and session and the supported host,
// inside its window (with the standard leeway), naming the session's binding instance as it is now (a down and up, a reap, a
// reset recreate or a fence since issuance supersedes it), and the session itself active. This module only judges; the
// admission (control-fence.ts) refuses the switch and audits the refusal. Reading the phase never needs a receipt.

import {
  BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
  isBindingReceipt,
  verifyBindingReceipt,
} from "../core/binding-receipt.js";
import type { Policy } from "../contract/validate.js";
import { authorityOf, receiptAuthorityOver, type ReceiptAuthoritySource } from "../cli/receipt-authority.js";
import type { SessionRegistry } from "./sessions.js";

// Judges the receipt a switch presented for a session the daemon holds: the digest of the receipt when it is accepted, undefined
// for any refusal (a missing, malformed, forged, stale or superseded receipt, or a session the daemon does not hold).
export type SwitchReceiptCheck = (input: { readonly receipt: unknown; readonly sessionId: string }) => string | undefined;

// The check the policy asks for, or undefined when it does not ask (the key is absent or false). `registry` supplies the project's
// pinned workspace and whether its session is active; the key and the binding instance are read from the state directory (the
// `authority` argument is the seam a test replaces).
export function switchReceiptCheckFor(
  policy: Pick<Policy, "confinement">,
  stateDir: string,
  registry: Pick<SessionRegistry, "get">,
  now: () => Date = (): Date => new Date(),
  authority: ReceiptAuthoritySource = receiptAuthorityOver(stateDir, now),
): SwitchReceiptCheck | undefined {
  if (policy.confinement?.requireBindingReceipt !== true) {
    return undefined;
  }
  return ({ receipt, sessionId }) => {
    const entry = registry.get(sessionId);
    if (entry === undefined || !isBindingReceipt(receipt)) {
      return undefined;
    }
    const verdict = verifyBindingReceipt(receipt, {
      workspace: entry.pinned.realPath,
      sessionId,
      host: receipt.host,
      now: now(),
      bindingLive: entry.handle.controller.snapshot().state === "active",
      authority: authorityOf(authority, sessionId),
      skewSeconds: BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
    });
    return verdict.accepted ? receipt.digest : undefined;
  };
}
