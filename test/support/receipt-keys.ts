// Test keys for binding receipts: an Ed25519 signer, the hex of its public key, and a fixed binding instance. Generated once per
// process; no key is shared across processes or written to disk.

import { Buffer } from "node:buffer";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { ReceiptAuthoritySource } from "../../src/cli/receipt-authority.js";
import type { BindingInstance, ReceiptAuthority, ReceiptSigner } from "../../src/core/binding-receipt.js";

// A fresh Ed25519 signer in the shape the anchor keypair exposes.
export function newTestSigner(): ReceiptSigner {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKey = Uint8Array.from(Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" })).subarray(-32));
  return { publicKey, sign: (message) => sign(null, message, privateKey) };
}

// The hex of a signer's public key, the form a verifier trusts.
export function publicKeyHexOf(signer: ReceiptSigner): string {
  return Buffer.from(signer.publicKey).toString("hex");
}

export const TEST_SIGNER: ReceiptSigner = newTestSigner();
export const TEST_SIGNER_HEX: string = publicKeyHexOf(TEST_SIGNER);

// A binding instance: an epoch digest and a fencing counter.
export const TEST_INSTANCE: BindingInstance = { epoch: "e".repeat(64), fencingCounter: 3 };

// The authority of a verifier that trusts TEST_SIGNER and sees TEST_INSTANCE as the session's current instance.
export const TEST_AUTHORITY: ReceiptAuthority = { signerPublicKey: TEST_SIGNER_HEX, instance: TEST_INSTANCE };

// The authority source of a CLI process that holds TEST_SIGNER and sees TEST_INSTANCE for every session.
export const TEST_AUTHORITY_SOURCE: ReceiptAuthoritySource = {
  signer: () => TEST_SIGNER,
  signerPublicKey: () => TEST_SIGNER_HEX,
  instanceOf: () => TEST_INSTANCE,
};
