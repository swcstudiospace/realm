// Phase 75 (SPE-41499) R5-1..R5-4 predicates: traversal and
// credential-path denial, mirroring validate/machine-input and fs/credentials.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isCanonicalAbsolutePath,
  isCredentialDeniedPath,
  isMachinePathDenied,
  isTraversalDenied,
} from "../../src/harden/path-guard.js";

void test("R5-1: canonical absolute paths pass, traversal is denied", () => {
  assert.equal(isCanonicalAbsolutePath("/srv/realm/workspace"), true);
  assert.equal(isTraversalDenied("/srv/realm/workspace"), false);
  for (const bad of ["/srv/../etc", "/srv/./realm", "/srv//realm", "relative/path", "", 42, null]) {
    assert.equal(isTraversalDenied(bad), true, `expected denial for ${String(bad)}`);
  }
});

void test("R5-2: credential-shaped paths are denied", () => {
  for (const denied of ["/home/u/.ssh/id_rsa", "/srv/realm/.env", "/srv/realm/.env.prod", "/srv/realm/key.pem", "/srv/realm/key.key", "/srv/.aws/credentials"]) {
    assert.equal(isCredentialDeniedPath(denied), true, `expected credential denial for ${denied}`);
  }
});

void test("R5-2: ordinary paths are not credential-denied", () => {
  for (const ok of ["/srv/realm/workspace", "/srv/realm/state", "/srv/realm/workspace/file.txt"]) {
    assert.equal(isCredentialDeniedPath(ok), false, `unexpected denial for ${ok}`);
  }
  assert.equal(isCredentialDeniedPath(42), false);
  assert.equal(isCredentialDeniedPath(null), false);
});

void test("R5-1/R5-2: a machine input with a denied root is denied, a clean one is not", () => {
  assert.equal(isMachinePathDenied({ workspace: "/srv/realm/workspace", stateDir: "/srv/realm/state" }), false);
  assert.equal(isMachinePathDenied({ workspace: "/srv/../etc", stateDir: "/srv/realm/state" }), true);
  assert.equal(isMachinePathDenied({ workspace: "/srv/realm/workspace", stateDir: "/srv/realm/.ssh" }), true);
});

void test("R5-3/R5-4: nested credential segments deny the whole path", () => {
  assert.equal(isCredentialDeniedPath("/a/b/c/.ssh/known_hosts"), true);
  assert.equal(isCredentialDeniedPath("/a/b/id_ed25519.pub"), true);
  assert.equal(isCredentialDeniedPath("/a/b/normal/id_ed25519-guide.txt"), false);
});
