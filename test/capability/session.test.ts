// The verified-session registry (Anda programme n2-2): one live record per (session, host), rekey supersedes,
// close tombstones, and a delegated token is recognised by its chain root's fingerprint.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVerifiedSessionRegistry,
  fingerprintOfToken,
  lineageFingerprintOfToken,
} from "../../src/capability/session.js";
import { ephemeralHostIdentity } from "../../src/capability/host-identity.js";
import { delegateToken, mintRootToken } from "../../src/capability/token-v2.js";

const SESSION = "p0123456789ab";
// The documented bound on one pair's client records.
const MAX_CLIENTS_PER_PAIR = 16;
const KEY = new Uint8Array(32).fill(7);

function establishInput(fingerprint: string, expiresAtSeconds = 2_000, clientId = "") {
  return {
    sessionId: SESSION,
    host: "claude" as const,
    clientId,
    fingerprint,
    kid: "k1",
    issuedAtSeconds: 1_000,
    expiresAtSeconds,
  };
}

void test("n2-2: establish, consult current, and a rekey supersedes the previous fingerprint", () => {
  const registry = createVerifiedSessionRegistry();
  assert.deepEqual(registry.consult(SESSION, "claude", "fp-a", 1_500), { state: "none" });
  const first = registry.establish(establishInput("fp-a"));
  assert.equal(first.generation, 1);
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "current");
  const second = registry.establish(establishInput("fp-b"));
  assert.equal(second.generation, 2);
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "superseded");
  assert.equal(registry.consult(SESSION, "claude", "fp-b", 1_500).state, "current");
  // Another host's session is independent.
  assert.deepEqual(registry.consult(SESSION, "omp", "fp-b", 1_500), { state: "none" });
});

void test("n2-2: an expired record reports expired whatever fingerprint is presented", () => {
  const registry = createVerifiedSessionRegistry();
  registry.establish(establishInput("fp-a", 1_200));
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_200).state, "expired");
  assert.equal(registry.consult(SESSION, "claude", "fp-other", 1_300).state, "expired");
});

void test("n2-2: close tombstones the session until an attach establishes it again", () => {
  const registry = createVerifiedSessionRegistry();
  registry.establish(establishInput("fp-a"));
  assert.equal(registry.close(SESSION), 1);
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "closed");
  // Closing again ends nothing new.
  assert.equal(registry.close(SESSION), 0);
  const reopened = registry.establish(establishInput("fp-c"));
  assert.equal(reopened.generation, 2);
  assert.equal(registry.consult(SESSION, "claude", "fp-c", 1_500).state, "current");
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "superseded");
});

void test("n2-2: a delegated token resolves to its chain root's fingerprint", () => {
  const host = ephemeralHostIdentity();
  const nowS = 1_700_000_000;
  const root = mintRootToken(KEY, {
    aud: host.did,
    sid: SESSION,
    host: "claude",
    kid: "k1",
    caps: ["fs.read", "fs.write"],
    nonce: new Uint8Array(16).fill(3),
    iat: nowS,
    nbf: nowS,
    exp: nowS + 3_600,
  });
  const child = delegateToken(root, host, {
    aud: ephemeralHostIdentity().did,
    sid: SESSION,
    host: "claude",
    kid: "k1",
    caps: ["fs.read"],
    nonce: new Uint8Array(16).fill(9),
    iat: nowS,
    nbf: nowS,
    exp: nowS + 600,
  });
  assert.notEqual(fingerprintOfToken(child), fingerprintOfToken(root));
  assert.equal(lineageFingerprintOfToken(child), fingerprintOfToken(root));
  assert.equal(lineageFingerprintOfToken(root), fingerprintOfToken(root));
  // A non-token string recognises only itself.
  assert.equal(lineageFingerprintOfToken("not-a-token"), fingerprintOfToken("not-a-token"));
});

void test("n2-2: records are retained across consults, and recordOf hides a closed record", () => {
  const registry = createVerifiedSessionRegistry();
  registry.establish(establishInput("fp-a", 1_200));
  registry.establish({ ...establishInput("fp-b"), host: "omp" });
  // Consulting the omp pair leaves the claude pair's expired record untouched: it still reports expired.
  // Retention is deliberate (review round 7): a consult never evicts, so no state can decay into "none".
  assert.equal(registry.consult(SESSION, "omp", "fp-b", 1_300).state, "current");
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_300).state, "expired");
  // A closed record is not a live record for the diagnostics seam, and past its expiry it reports expired.
  registry.close(SESSION);
  assert.equal(registry.recordOf(SESSION, "omp"), undefined);
  assert.equal(registry.consult(SESSION, "omp", "fp-b", 1_500).state, "closed");
  assert.equal(registry.consult(SESSION, "omp", "fp-b", 2_500).state, "expired");
});

void test("clients of one host hold their own records: a rekey supersedes only its own client's fingerprint", () => {
  const registry = createVerifiedSessionRegistry();
  registry.establish(establishInput("fp-a", 2_000, "a"));
  registry.establish(establishInput("fp-b", 2_000, "b"));
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "current");
  assert.equal(registry.consult(SESSION, "claude", "fp-b", 1_500).state, "current");
  assert.equal(registry.establish(establishInput("fp-a2", 2_000, "a")).generation, 2);
  assert.equal(registry.consult(SESSION, "claude", "fp-a", 1_500).state, "superseded");
  assert.equal(registry.consult(SESSION, "claude", "fp-b", 1_500).state, "current");
  assert.equal(registry.close(SESSION), 2);
  assert.equal(registry.consult(SESSION, "claude", "fp-b", 1_500).state, "closed");
});

void test("a signed attach (siws) supersedes every client's token for the pair, so a stolen one is revoked", () => {
  const registry = createVerifiedSessionRegistry();
  const signed = (fingerprint: string, clientId: string) => ({
    ...establishInput(fingerprint, 2_000, clientId),
    did: "did:key:zHost",
  });
  registry.establish(signed("fp-stolen", "a"));
  registry.establish({ ...signed("fp-omp", "a"), host: "omp" });
  registry.establish(signed("fp-new", "b"));
  assert.equal(registry.consult(SESSION, "claude", "fp-stolen", 1_500).state, "superseded");
  assert.equal(registry.consult(SESSION, "claude", "fp-new", 1_500).state, "current");
  assert.equal(registry.recordOf(SESSION, "claude", "a"), undefined);
  // Another host's pair keeps its own record, and the same client's rekey still counts generations.
  assert.equal(registry.consult(SESSION, "omp", "fp-omp", 1_500).state, "current");
  assert.equal(registry.establish(signed("fp-new2", "b")).generation, 2);
});

void test("a pair holds a bounded number of client records and drops the least recently established one", () => {
  const registry = createVerifiedSessionRegistry();
  for (let index = 0; index < MAX_CLIENTS_PER_PAIR; index += 1) {
    registry.establish(establishInput(`fp-${String(index)}`, 2_000, String(index)));
  }
  // A rekey makes client 0 the most recent, so client 1 is now the oldest.
  registry.establish(establishInput("fp-0b", 2_000, "0"));
  registry.establish(establishInput("fp-new", 2_000, "new"));
  assert.equal(registry.consult(SESSION, "claude", "fp-1", 1_500).state, "superseded");
  assert.equal(registry.consult(SESSION, "claude", "fp-0b", 1_500).state, "current");
  assert.equal(registry.consult(SESSION, "claude", "fp-2", 1_500).state, "current");
  assert.equal(registry.consult(SESSION, "claude", "fp-new", 1_500).state, "current");
});
