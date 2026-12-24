// The binding receipt of a confinement phase switch (Realm 20, FF-C-3): off unless the policy asks; when it asks, the receipt must
// verify at the seam like every other phase seam (the trusted key, this project and session, its window, the binding instance as it
// is now) and the session must be active. The authority (key and instance) and the clock are the test doubles of test/support.

import { test } from "node:test";
import assert from "node:assert/strict";
import { issueBindingReceipt } from "../../src/core/binding-receipt.js";
import type { Policy } from "../../src/contract/validate.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import { switchReceiptCheckFor } from "../../src/daemon/switch-receipt.js";
import { TEST_AUTHORITY_SOURCE, TEST_INSTANCE, TEST_SIGNER, newTestSigner } from "../support/receipt-keys.js";

const SESSION = "p0123456789ab";
const WORKSPACE = "/srv/work";
const ISSUED = new Date("2026-12-19T00:00:00.000Z");
const NOW = new Date(ISSUED.getTime() + 60_000);

function policyOf(requireBindingReceipt: boolean | undefined): Pick<Policy, "confinement"> {
  return requireBindingReceipt === undefined ? {} : { confinement: { requireBindingReceipt } };
}

function registryOf(state: string): { get: (sessionId: string) => SessionEntry | undefined } {
  const entry = { pinned: { realPath: WORKSPACE }, handle: { controller: { snapshot: () => ({ state }) } } } as unknown as SessionEntry;
  return { get: (sessionId) => (sessionId === SESSION ? entry : undefined) };
}

function receipt(overrides: { workspace?: string; sessionId?: string; signer?: typeof TEST_SIGNER; issuedAt?: Date } = {}): unknown {
  return issueBindingReceipt({
    workspace: overrides.workspace ?? WORKSPACE,
    sessionId: overrides.sessionId ?? SESSION,
    host: "muse-ssh",
    checks: [
      { id: "daemon-session-active", outcome: "pass" },
      { id: "designated-broker-live", outcome: "pass" },
    ],
    issuedAt: overrides.issuedAt ?? ISSUED,
    instance: TEST_INSTANCE,
    signer: overrides.signer ?? TEST_SIGNER,
  });
}

const checkOver = (state = "active", authority = TEST_AUTHORITY_SOURCE) => switchReceiptCheckFor(policyOf(true), "/unused", registryOf(state), () => NOW, authority);

void test("a policy that does not ask for a receipt gets no check: the switch is as it was", () => {
  for (const asked of [undefined, false]) {
    assert.equal(switchReceiptCheckFor(policyOf(asked), "/unused", registryOf("active"), () => NOW, TEST_AUTHORITY_SOURCE), undefined);
  }
});

void test("a receipt signed by the trusted key for this project and session, inside its window, is accepted and its digest returned", () => {
  const issued = receipt();
  const digest = checkOver()?.({ receipt: issued, sessionId: SESSION });
  assert.equal(digest, (issued as { digest: string }).digest);
});

void test("a missing, malformed, forged, foreign, stale or superseded receipt is refused", () => {
  const check = checkOver();
  assert.ok(check !== undefined);
  const refused = (value: unknown): string | undefined => check({ receipt: value, sessionId: SESSION });
  assert.equal(refused(undefined), undefined, "no receipt");
  assert.equal(refused({ digest: "x" }), undefined, "malformed");
  assert.equal(refused(receipt({ signer: newTestSigner() })), undefined, "signed by a key the verifier does not trust");
  assert.equal(refused(receipt({ workspace: "/srv/other" })), undefined, "another project");
  assert.equal(refused(receipt({ sessionId: "pother0000000" })), undefined, "another session");
  assert.equal(refused(receipt({ issuedAt: new Date(ISSUED.getTime() - 3_600_000) })), undefined, "expired");
  assert.equal(check({ receipt: receipt(), sessionId: "pnotheld00000" }), undefined, "a session the daemon does not hold");
  const superseded = checkOver("active", { ...TEST_AUTHORITY_SOURCE, instanceOf: () => ({ ...TEST_INSTANCE, fencingCounter: TEST_INSTANCE.fencingCounter + 1 }) });
  assert.equal(superseded?.({ receipt: receipt(), sessionId: SESSION }), undefined, "a fence or a restart since issuance");
  const keyless = checkOver("active", { ...TEST_AUTHORITY_SOURCE, signerPublicKey: () => undefined });
  assert.equal(keyless?.({ receipt: receipt(), sessionId: SESSION }), undefined, "a verifier with no trusted key trusts nothing");
});

void test("a session that is not active has no live binding to credential", () => {
  assert.equal(checkOver("stopped")?.({ receipt: receipt(), sessionId: SESSION }), undefined);
});
