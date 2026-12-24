// The receipt of one monitor-triggered heal attempt (Realm 20 E12): what the attempt was for (the verdict and burn that sustained it),
// what the loop did (rounds, repairs applied, what remained) and how it ended, under a canonical content digest. The digest proves the
// receipt is self-consistent, not that the daemon issued it: anyone can recompute it over a forged body, like the reap receipt's. It is
// written into the audit result line of the attempt (sha256) and carried on the heal event, so the three join.

import type { ErrorCode } from "../core/errors.js";
import type { HealthVerdict } from "../observe/metrics.js";
import { domainDigest } from "./digest.js";

const HEAL_RECEIPT_DOMAIN = "realm.health.heal-receipt.v1";

export interface HealReceipt {
  readonly sessionId: string;
  readonly correlationId: string;
  // ok when the loop ran, or the catalogue code that refused or timed it out.
  readonly outcome: "ok" | ErrorCode;
  // Whether the loop left the realm healthy.
  readonly healthy: boolean;
  // The verdict and worst burn rate of the evaluation that sustained the attempt.
  readonly verdict: HealthVerdict;
  readonly burnRate: number;
  // Rounds of the loop and repairs it applied, when it reported them.
  readonly rounds: number;
  readonly applied: number;
  // The check and finding ids still failing after the loop.
  readonly remaining: readonly string[];
  // The attempt's ordinal in the window, from 1.
  readonly attempt: number;
  readonly at: string;
  readonly digest: string;
}

type UnsignedHealReceipt = Omit<HealReceipt, "digest">;

// Issues the receipt of one attempt.
export function issueHealReceipt(input: UnsignedHealReceipt): HealReceipt {
  return { ...input, digest: domainDigest(HEAL_RECEIPT_DOMAIN, input) };
}

// True when the receipt's digest is the one its members give.
export function verifyHealReceipt(receipt: HealReceipt): boolean {
  const { digest, ...unsigned } = receipt;
  return digest === domainDigest(HEAL_RECEIPT_DOMAIN, unsigned);
}
