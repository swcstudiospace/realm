// What a binding receipt is signed by and bound to (Realm 20 E1, the issuance proof and the binding instance). The pure contract
// (src/core/binding-receipt.ts) takes these facts as arguments; this module reads them from the state directory, for the CLI
// processes that issue and verify receipts (realm preflight, realm checkpoint boundary, realm reset):
//
// - the signing key is the daemon's Ed25519 anchor keypair (src/audit/anchor-key.ts), generated at the first issuance when absent
//   and never overwritten when corrupt; the public key a verifier trusts is read from that same file and never generated;
// - the binding instance is the session's epoch (a digest of its runner's identity record, which a down and up, a wedge reap or a
//   reset recreate replaces) and its lease fencing counter (which an acquire or a fence advances);
// - the issuance register (src/session/receipt-register.ts, FF-R-11) is the issuer's own record of when each receipt was issued, on
//   the monotonic clock: every issuance is recorded before the receipt is handed out, and a seam that holds the register refuses a
//   receipt it has no record of and measures a receipt's age on the monotonic clock as well as the wall clock, so a rewound or
//   skewed clock cannot extend a window.
//
// Every read is fail-closed: a key, a runner record or a lease store that cannot be read gives no authority, never a default. A
// same-uid process can read the key file as it can read every file of the state directory; the signature raises the credential from
// a recomputable digest to a value only the holder of the key makes (docs/integration/events.md, the receipt notes).

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { loadDaemonAnchorKey, loadOrGenerateAnchorKey } from "../audit/anchor-key.js";
import type { BindingInstance, BindingReceipt, IssuanceLookup, ReceiptAuthority, ReceiptSigner } from "../core/binding-receipt.js";
import { LeaseStore } from "../session/lease.js";
import { productionLeaseMonotonic } from "../session/lease-monotonic.js";
import { ReceiptRegister } from "../session/receipt-register.js";
import { readRunnerRecord } from "../session/runner-record.js";
import { stateSealerOver } from "../session/state-seal.js";
import { nomadGuestEpochOf, readNomadGuestRecord } from "../runtime/nomad-guest-record.js";

// The reads of the receipt authority. Tests inject fakes; production is receiptAuthorityOver.
export interface ReceiptAuthoritySource {
  // The key a new receipt is signed with, generated when the state directory holds none. Undefined when it cannot be had: no
  // receipt is issued then.
  readonly signer: () => ReceiptSigner | undefined;
  // The hex of the public key receipts are accepted from, never generating one. Undefined when there is none.
  readonly signerPublicKey: () => string | undefined;
  // The session's binding instance now. Undefined when its runner record or lease store cannot be read.
  readonly instanceOf: (sessionId: string) => BindingInstance | undefined;
  // Records that a receipt was issued, before it is handed out. Throws when it cannot be recorded: no receipt is issued then.
  // Absent in a source with no register (a test double).
  readonly recordIssuance?: (receipt: BindingReceipt) => void;
  // The register lookup of one session's receipts. Absent in a source with no register: only the wall-clock window is judged.
  readonly issuanceOf?: (sessionId: string) => IssuanceLookup;
}

// The epoch of a runner identity: a digest over its boot id, pid and start ticks, so no process id leaves the host.
function epochOf(bootId: string, pid: number, startTicks: number): string {
  return createHash("sha256").update(`realm-binding-epoch\n${bootId}\n${String(pid)}\n${String(startTicks)}`, "utf8").digest("hex");
}

// The receipt authority of a state directory. clock is the lease store's wall clock.
export function receiptAuthorityOver(stateDir: string, clock: () => Date): ReceiptAuthoritySource {
  const register = new ReceiptRegister(stateDir, clock, productionLeaseMonotonic(), stateSealerOver(stateDir));
  return {
    recordIssuance: (receipt) => {
      register.record(receipt);
    },
    issuanceOf: (sessionId) => register.lookupFor(sessionId),
    signer: () => {
      try {
        return loadOrGenerateAnchorKey(stateDir).signer;
      } catch {
        return undefined;
      }
    },
    signerPublicKey: () => {
      try {
        return Buffer.from(loadDaemonAnchorKey(stateDir).signer.publicKey).toString("hex");
      } catch {
        return undefined;
      }
    },
    instanceOf: (sessionId) => {
      let fencingCounter: number;
      try {
        const leases = new LeaseStore(stateDir, clock).read(sessionId);
        fencingCounter = leases?.counter ?? 0;
      } catch {
        return undefined;
      }
      const runner = readRunnerRecord(stateDir, sessionId);
      if (runner !== null) {
        return { epoch: epochOf(runner.bootId, runner.pid, runner.startTicks), fencingCounter };
      }
      const guest = readNomadGuestRecord(stateDir, sessionId);
      if (guest !== null) {
        return { epoch: nomadGuestEpochOf(guest), fencingCounter };
      }
      return undefined;
    },
  };
}

// The authority a seam presents for one session: the trusted key and the instance now, each undefined when it cannot be read
// (the contract refuses as unauthenticated and superseded).
export function authorityOf(source: ReceiptAuthoritySource | undefined, sessionId: string | undefined): ReceiptAuthority {
  const issuanceOf = source?.issuanceOf;
  const issuance = issuanceOf === undefined || sessionId === undefined ? undefined : issuanceOf(sessionId);
  return {
    signerPublicKey: source?.signerPublicKey(),
    instance: source === undefined || sessionId === undefined ? undefined : source.instanceOf(sessionId),
    ...(issuance === undefined ? {} : { issuance }),
  };
}
