// The seal of a persisted state record (Realm 20 fix-forward FF-L-10): a keyed tag over the canonical content of a record, made with
// the daemon's own key, the Ed25519 anchor keypair that already signs binding receipts (src/audit/anchor-key.ts). Ed25519 signatures
// are deterministic (RFC 8032), so the holder of the key checks a tag by recomputing it and comparing in constant time: the tag is a
// MAC for the daemon and needs no second key file. The domain is part of what is signed, so a tag of one record family is never a
// tag of another, and so is never a signature over a binding receipt digest.
//
// What it detects: an edit of a sealed record made without the key (a truncation, a hand edit, a script that lowers a counter, a
// record copied from another session). What it does not stop: a process of the same user that can read the key file, which is mode
// 0600 and owned by the daemon user like every other file of the state directory, can seal any record it writes. The seal raises
// the bar from "edit the file" to "read the key and recompute", it is not a boundary against the daemon's own user.

import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { loadDaemonAnchorKey, loadOrGenerateAnchorKey } from "../audit/anchor-key.js";
import { canonicalDigest } from "../core/canonical-json.js";

const SEAL_DOMAIN = "realm-state-seal\n";
const SEAL_PATTERN = /^[0-9a-f]{128}$/;

// Seals and checks the records of one state directory. Both throw (the key's own guard error) when the key cannot be had: a
// store that cannot be sure of a record fails closed, it never treats a missing key as a passing check.
export interface StateSealer {
  // The tag of a record under a domain. Generates the daemon key when the state directory holds none.
  readonly seal: (domain: string, payload: Readonly<Record<string, unknown>>) => string;
  // Whether tag is the tag of the record under the domain. Never generates a key: an absent key is a thrown refusal.
  readonly holds: (domain: string, payload: Readonly<Record<string, unknown>>, tag: string) => boolean;
}

function messageOf(domain: string, payload: Readonly<Record<string, unknown>>): Buffer {
  return Buffer.from(`${SEAL_DOMAIN}${canonicalDigest(domain, payload)}`, "utf8");
}

// The sealer of a state directory, over its daemon anchor keypair.
export function stateSealerOver(stateDir: string): StateSealer {
  return {
    seal: (domain, payload) => Buffer.from(loadOrGenerateAnchorKey(stateDir).signer.sign(messageOf(domain, payload))).toString("hex"),
    holds: (domain, payload, tag) => {
      const key = loadDaemonAnchorKey(stateDir);
      if (!SEAL_PATTERN.test(tag)) {
        return false;
      }
      const expected = Buffer.from(key.signer.sign(messageOf(domain, payload)));
      const presented = Buffer.from(tag, "hex");
      return expected.length === presented.length && timingSafeEqual(expected, presented);
    },
  };
}
