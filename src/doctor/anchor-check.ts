// The anchor doctor item (Phase 92, V14-WEB3), appended after muse-ssh (workspace-traversable, Phase 98, follows it). It reports the checkpoint
// ledger's async anchor queue counts — pending and failed (a pending job with at least one
// failed publish attempt) — and the daemon anchor keypair's public key when one exists.
// Details carry counts and the public key only: never a receipt id, a session id, a path, or
// key material. Balance-zero publishing is never silent: pending jobs with a keypair name the
// pubkey to fund and the devnet faucet; pending jobs without one name the command that
// creates the keypair. Read-only; it installs and repairs nothing.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AnchorError } from "../audit/anchor.js";
import { anchorJobsOf, type AnchorJob } from "../audit/checkpoint-chain.js";
import { readAnchorPublicKey, type AnchorKeyOptions } from "../audit/anchor-key.js";
import type { CheckResult } from "./checks.js";

const ID = "anchor" as const;
const ANCHORS_SUFFIX = ".anchors.jsonl";
const FAUCET_URL = "https://faucet.solana.com";
const LEDGER_DIR = "ledger";

// What the anchor probe reports. corrupt true: a keypair file exists but is malformed or
// perm-wrong (readAnchorPublicKey refused), so publishing is disabled until it is repaired.
export interface AnchorReading {
  readonly pending: number;
  readonly failed: number;
  readonly anchored: number;
  // Phase 93 pending cadence-digest jobs (kind !== "audit"). Optional so older
  // probes stay valid; absent or zero adds nothing to the detail.
  readonly cadencePending?: number;
  readonly publicKey: string | undefined;
  readonly corrupt: boolean;
  // Queue files that are there and could not be read: their jobs are in none of the counts. Absent reads as zero.
  readonly unreadable?: number;
}

export type AnchorProbe = () => AnchorReading;

export interface AnchorCheckOptions {
  readonly stateDir: string;
  // Test seam. Absent, the check folds every <stateDir>/ledger/*.anchors.jsonl queue and
  // reads the daemon keypair's public key through anchor-key.ts.
  readonly probe?: AnchorProbe;
  readonly keyOptions?: AnchorKeyOptions;
}

function defaultProbe(stateDir: string, keyOptions: AnchorKeyOptions | undefined): AnchorProbe {
  return () => {
    let pending = 0;
    let failed = 0;
    let cadencePending = 0;
    let anchored = 0;
    let unreadable = 0;
    let names: string[];
    try {
      names = readdirSync(join(stateDir, LEDGER_DIR));
    } catch (error: unknown) {
      // Only a ledger directory that does not exist is empty; any other failure reaches the check as an unreadable queue.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith(ANCHORS_SUFFIX)) {
        continue;
      }
      const sessionId = name.slice(0, -ANCHORS_SUFFIX.length);
      let jobs: AnchorJob[];
      try {
        jobs = anchorJobsOf(stateDir, sessionId);
      } catch {
        unreadable += 1;
        continue;
      }
      for (const job of jobs) {
        if (job.state === "anchored") {
          anchored += 1;
        } else if (job.state === "pending") {
          pending += 1;
          if (job.kind !== "audit") {
            cadencePending += 1;
          }
          if (job.attempts > 0) {
            failed += 1;
          }
        }
      }
    }
    let publicKey: string | undefined;
    let corrupt = false;
    try {
      publicKey = readAnchorPublicKey(stateDir, keyOptions ?? {});
    } catch (error: unknown) {
      if (error instanceof AnchorError) {
        corrupt = true;
      } else {
        throw error;
      }
    }
    return { pending, failed, anchored, cadencePending, publicKey, corrupt, unreadable };
  };
}

export function anchorCheck(options: AnchorCheckOptions): CheckResult {
  const probe = options.probe ?? defaultProbe(options.stateDir, options.keyOptions);
  let reading: AnchorReading;
  try {
    reading = probe();
  } catch {
    return {
      id: ID,
      status: "warn",
      detail: "the anchor queue cannot be read on this run",
      fix: "re-run realm doctor; if the state directory is unreadable, repair its permissions",
    };
  }
  const baseCounts = `${String(reading.pending)} pending, ${String(reading.failed)} failed, ${String(reading.anchored)} anchored anchor job(s)`;
  const counts =
    reading.cadencePending === undefined || reading.cadencePending === 0
      ? baseCounts
      : `${baseCounts}; ${String(reading.cadencePending)} pending cadence digest job(s)`;
  if (reading.corrupt) {
    return {
      id: ID,
      status: "fail",
      detail: `the daemon anchor keypair is corrupt or has wrong permissions (${counts}); anchoring is refused`,
      fix: "repair its permissions to 0600 in a 0700 directory, or remove it to rotate (deletion regenerates via realm anchor key --pubkey), then re-run realm doctor",
    };
  }
  const unreadable = reading.unreadable ?? 0;
  if (unreadable > 0 && reading.failed > 0) {
    return {
      id: ID,
      status: "fail",
      detail: `${String(unreadable)} anchor queue file(s) cannot be read (${counts} in the rest); publish attempts are being retried with backoff${reading.publicKey === undefined ? "" : ` for pubkey ${reading.publicKey}`}`,
      fix: "repair the permissions or the content of the ledger queue files under the state directory, fund the anchor pubkey with devnet SOL from https://faucet.solana.com, or check REALM_ANCHOR_RPC_URL, then re-run realm doctor",
    };
  }
  if (reading.failed > 0) {
    return {
      id: ID,
      status: "warn",
      detail: `${counts}; publish attempts are being retried with backoff${reading.publicKey === undefined ? "" : ` for pubkey ${reading.publicKey}`}`,
      fix: "fund the anchor pubkey with devnet SOL from https://faucet.solana.com, or check REALM_ANCHOR_RPC_URL, then re-run realm doctor",
    };
  }
  if (unreadable > 0) {
    return {
      id: ID,
      status: "warn",
      detail: `${String(unreadable)} anchor queue file(s) cannot be read (${counts} in the rest)`,
      fix: "repair the permissions or the content of the ledger queue files under the state directory, then re-run realm doctor",
    };
  }
  if (reading.pending > 0) {
    return {
      id: ID,
      status: "warn",
      detail:
        reading.publicKey === undefined
          ? `${counts}; no daemon anchor keypair exists, so jobs stay pending`
          : `${counts}; pubkey ${reading.publicKey} needs devnet SOL to publish`,
      fix:
        reading.publicKey === undefined
          ? "run realm anchor key --pubkey to create the daemon keypair, fund its pubkey with devnet SOL, then run realm anchor --publish"
          : `airdrop devnet SOL to ${reading.publicKey} from ${FAUCET_URL}, then run realm anchor --publish`,
    };
  }
  return {
    id: ID,
    status: "pass",
    detail: `${counts}${reading.publicKey === undefined ? "" : `; pubkey ${reading.publicKey}`}`,
    fix: null,
  };
}
