// The authentication of a persisted drift report (Realm 20 E11, FF-H-9). A report's own digest is an unkeyed sha256 over public
// canonical JSON, so any process that can write the drift directory can forge a clean report that recomputes. The daemon's sentinel
// therefore signs each report digest with the daemon's Ed25519 anchor keypair (src/audit/anchor-key.ts, generated at the first
// signature when absent and never overwritten when corrupt), and a reader (realm drift, the doctor item) trusts a report only when
// that signature verifies against the public key of the same state directory's keypair, which a reader never generates.
//
// A same-uid process that can read the 0600 key file can still sign: the signature raises the report from a recomputable digest to a
// value only the holder of the key makes, as it does for binding receipts (src/cli/receipt-authority.ts). Every failure to load a
// key verifies nothing (fail closed).

import { Buffer } from "node:buffer";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { loadDaemonAnchorKey, loadOrGenerateAnchorKey } from "../audit/anchor-key.js";

// The domain the signature covers ahead of the report digest, so a signature made for another purpose never verifies here.
const SIGNATURE_DOMAIN = "realm-drift-report-signature\n";
const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// The lowercase hex Ed25519 signature of the state directory's daemon key over a report digest. The key is generated when the
// directory holds none; a corrupt or unsafe key file throws and nothing is signed.
export function signDriftDigest(stateDir: string, digest: string): string {
  const { signer } = loadOrGenerateAnchorKey(stateDir);
  return Buffer.from(signer.sign(Buffer.from(`${SIGNATURE_DOMAIN}${digest}`, "utf8"))).toString("hex");
}

// Whether signature is the signature of the state directory's daemon key over digest. No key, a key that cannot be loaded and a
// malformed signature all verify nothing.
export function driftSignatureHolds(stateDir: string, digest: string, signature: string): boolean {
  if (!SIGNATURE_PATTERN.test(signature)) {
    return false;
  }
  try {
    const { signer } = loadDaemonAnchorKey(stateDir);
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(signer.publicKey)]), format: "der", type: "spki" });
    return verifySignature(null, Buffer.from(`${SIGNATURE_DOMAIN}${digest}`, "utf8"), key, Buffer.from(signature, "hex"));
  } catch {
    // A key that is absent, perm-wrong, corrupt or that the crypto library cannot load is not a key that verified.
    return false;
  }
}
