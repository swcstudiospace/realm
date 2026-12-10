// Daemon anchor keypair + pseudonyms at rest (Phase 92): generation is idempotent, modes are
// 0700/0600, a corrupt or perm-wrong file refuses fail-closed and is never regenerated over,
// and no returned or serialized value carries private key material.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AnchorError } from "../../src/audit/anchor.js";
import {
  anchorKeypairPathOf,
  anchorPseudonymsPathOf,
  loadDaemonAnchorKey,
  loadOrGenerateAnchorKey,
  pseudonymForSession,
  readAnchorPublicKey,
} from "../../src/audit/anchor-key.js";

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-anchor-key-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function assertAnchorError(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => error instanceof AnchorError && error.code === code);
}

void test("load-or-generate creates a 0700/0600 keypair once and returns the same pubkey after", (t) => {
  const stateDir = makeStateDir(t);
  const first = loadOrGenerateAnchorKey(stateDir);
  assert.equal(first.generated, true);
  assert.match(first.publicKey, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.equal(modeOf(join(stateDir, "anchor")), 0o700);
  assert.equal(modeOf(anchorKeypairPathOf(stateDir)), 0o600);
  const stored = JSON.parse(readFileSync(anchorKeypairPathOf(stateDir), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(stored).sort(), ["privateKeyPem", "publicKey"]);
  assert.equal(stored["publicKey"], first.publicKey);
  assert.match(stored["privateKeyPem"] as string, /BEGIN PRIVATE KEY/);

  const second = loadOrGenerateAnchorKey(stateDir);
  assert.equal(second.generated, false);
  assert.equal(second.publicKey, first.publicKey);
  assert.equal(readAnchorPublicKey(stateDir), first.publicKey);
});

void test("the generated signer signs verifiably and never exposes the private key in serialized output", (t) => {
  const stateDir = makeStateDir(t);
  const material = loadOrGenerateAnchorKey(stateDir);
  const stored = JSON.parse(readFileSync(anchorKeypairPathOf(stateDir), "utf8")) as { readonly privateKeyPem: string };
  const message = new TextEncoder().encode("anchor me");
  const signature = material.signer.sign(message);
  assert.equal(signature.length, 64);
  assert.equal(material.signer.publicKey.length, 32);
  const serialized = `${JSON.stringify(material)}${JSON.stringify(material.publicKey)}`;
  assert.ok(!serialized.includes(stored.privateKeyPem), "private pem never serialized");
  assert.ok(!JSON.stringify(material).includes("PRIVATE KEY"), "no private material in result JSON");
  // Independent check: the stored pem's public half is the signer pubkey.
  assert.equal(loadDaemonAnchorKey(stateDir).publicKey, material.publicKey);
  assert.ok(cryptoVerify(null, message, createPublicKey(createPrivateKey(stored.privateKeyPem)), signature));
});

void test("a corrupt keypair file refuses fail-closed and is never regenerated over", (t) => {
  const stateDir = makeStateDir(t);
  loadOrGenerateAnchorKey(stateDir);
  const path = anchorKeypairPathOf(stateDir);
  writeFileSync(path, "not json at all\n", "utf8");
  chmodSync(path, 0o600);
  assertAnchorError(() => loadOrGenerateAnchorKey(stateDir), "SCHEMA_INVALID");
  assertAnchorError(() => loadDaemonAnchorKey(stateDir), "SCHEMA_INVALID");
  assertAnchorError(() => readAnchorPublicKey(stateDir), "SCHEMA_INVALID");
  // The corrupt bytes are untouched: no silent regeneration changed the pubkey an operator funded.
  assert.equal(readFileSync(path, "utf8"), "not json at all\n");
});

void test("a perm-wrong keypair file refuses with POLICY_DENIED and is left untouched", (t) => {
  const stateDir = makeStateDir(t);
  loadOrGenerateAnchorKey(stateDir);
  const path = anchorKeypairPathOf(stateDir);
  const before = readFileSync(path, "utf8");
  chmodSync(path, 0o644);
  assertAnchorError(() => loadOrGenerateAnchorKey(stateDir), "POLICY_DENIED");
  assertAnchorError(() => readAnchorPublicKey(stateDir), "POLICY_DENIED");
  assert.equal(readFileSync(path, "utf8"), before);
});

void test("a keypair whose stored pubkey mismatches its private key refuses", (t) => {
  const stateDir = makeStateDir(t);
  const material = loadOrGenerateAnchorKey(stateDir);
  const path = anchorKeypairPathOf(stateDir);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { publicKey: string; privateKeyPem: string };
  stored.publicKey = material.publicKey.startsWith("1") ? `2${material.publicKey.slice(1)}` : `1${material.publicKey.slice(1)}`;
  writeFileSync(path, `${JSON.stringify(stored)}\n`, "utf8");
  chmodSync(path, 0o600);
  assertAnchorError(() => loadDaemonAnchorKey(stateDir), "SCHEMA_INVALID");
});

void test("absent keypair: readAnchorPublicKey is undefined and loadDaemonAnchorKey refuses SCHEMA_INVALID", (t) => {
  const stateDir = makeStateDir(t);
  assert.equal(readAnchorPublicKey(stateDir), undefined);
  assertAnchorError(() => loadDaemonAnchorKey(stateDir), "SCHEMA_INVALID");
});

void test("pseudonyms mint once per session at 0600, stay stable, and differ across sessions", (t) => {
  const stateDir = makeStateDir(t);
  const a = pseudonymForSession(stateDir, "session-a");
  const b = pseudonymForSession(stateDir, "session-b");
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.match(b, /^[0-9a-f]{16}$/);
  assert.notEqual(a, b);
  assert.equal(pseudonymForSession(stateDir, "session-a"), a);
  assert.equal(modeOf(anchorPseudonymsPathOf(stateDir)), 0o600);
  const stored = JSON.parse(readFileSync(anchorPseudonymsPathOf(stateDir), "utf8")) as Record<string, string>;
  assert.deepEqual(stored, { "session-a": a, "session-b": b });
  assertAnchorError(() => pseudonymForSession(stateDir, "../escape"), "SCHEMA_INVALID");
});

void test("a corrupt pseudonym mapping refuses fail-closed instead of reminting", (t) => {
  const stateDir = makeStateDir(t);
  pseudonymForSession(stateDir, "session-a");
  const path = anchorPseudonymsPathOf(stateDir);
  writeFileSync(path, "{\"session-a\":\"not-hex\"}\n", "utf8");
  chmodSync(path, 0o600);
  assertAnchorError(() => pseudonymForSession(stateDir, "session-a"), "SCHEMA_INVALID");
  assert.equal(readFileSync(path, "utf8"), "{\"session-a\":\"not-hex\"}\n");
});

void test("a symlinked anchor directory refuses", (t) => {
  const stateDir = makeStateDir(t);
  const elsewhere = join(stateDir, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  symlinkSync(elsewhere, join(stateDir, "anchor"));
  assertAnchorError(() => loadOrGenerateAnchorKey(stateDir), "POLICY_DENIED");
});
