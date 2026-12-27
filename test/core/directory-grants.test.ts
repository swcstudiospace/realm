// Directory grants, pure rules (Realm for AI Surfaces): the ceiling, the protected lattice,
// the duplicate rule, the clock-derived status, and the overlap resolution every
// enforcement consumes. Refusal-first: every check that must refuse is asserted to refuse
// with the catalogue code the design names.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { DirectoryGrant, DirectoryGrantCeilingPolicy } from "../../src/contract/validate.js";
import {
  activeDirectoryGrants,
  assertGrantable,
  classifyGrantPath,
  directoryGrantCeilingOf,
  grantStatusAt,
  intersectionScope,
  resolveEffectiveGrants,
} from "../../src/core/directory-grants.js";
import { RealmError } from "../../src/core/errors.js";
import { validate, type Policy } from "../../src/contract/validate.js";

const ROOT = "/work/main";
const PROTECTED: readonly string[] = ["/state", "/state/policy.json", "/state/run/control.sock", "/home/u/.config/muse"];
const CEILING: DirectoryGrantCeilingPolicy = { maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 86_400 };
const NOW = Date.parse("2026-12-23T10:00:00.000Z");

let seq = 0;
function grant(partial: Partial<DirectoryGrant> = {}): DirectoryGrant {
  seq += 1;
  return {
    id: `dg-${String(seq).padStart(12, "0")}`,
    sessionId: "p0123456789ab",
    path: "/work/other",
    dev: 100,
    ino: 200,
    scope: "read-only",
    lifetime: { kind: "session", expiresAt: NOW + 3_600_000 },
    grantorUid: 1000,
    reason: "cross-repo work",
    createdAt: NOW,
    state: "active",
    ...partial,
  };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
  throw new Error("expected a refusal");
}

function grantable(path: string, existing: readonly DirectoryGrant[] = [], lifetime: DirectoryGrant["lifetime"] = { kind: "session", expiresAt: NOW + 3_600_000 }): string {
  assertGrantable({ path, workspaceRoot: ROOT, protectedPaths: PROTECTED, ceiling: CEILING, lifetime, existing, nowMs: NOW });
  return "granted";
}

void test("the ceiling defaults apply when the policy names none, and a named ceiling is read as written", () => {
  const bare = validate("policy", {});
  assert.ok(bare.ok);
  assert.deepEqual(directoryGrantCeilingOf(bare.value), { maxGrantsPerSession: 4, standingAllowed: false, maxTtlSeconds: 86_400 });
  const named = validate("policy", { directoryGrantCeiling: { maxGrantsPerSession: 2, standingAllowed: true, maxTtlSeconds: 60 } });
  assert.ok(named.ok);
  assert.deepEqual(directoryGrantCeilingOf(named.value), { maxGrantsPerSession: 2, standingAllowed: true, maxTtlSeconds: 60 });
  const policy: Policy = named.value;
  assert.equal(policy.directoryGrantCeiling?.maxGrantsPerSession, 2);
});

void test("a grant above the ceiling's count is refused at grant time", () => {
  const existing = [grant({ path: "/a" }), grant({ path: "/b" }), grant({ path: "/c" }), grant({ path: "/d" })];
  assert.equal(codeOf(() => grantable("/e", existing)), "POLICY_DENIED");
  // A revoked or expired record does not count against the ceiling.
  const withFinished = [...existing.slice(0, 3), grant({ path: "/d", state: "revoked", revokedAt: NOW, revokedByUid: 1000 })];
  grantable("/e", withFinished);
});

void test("a standing grant is refused when the policy does not allow standing grants, and a TTL past the cap is refused", () => {
  assert.equal(codeOf(() => grantable("/x", [], { kind: "standing" })), "POLICY_DENIED");
  assert.equal(codeOf(() => grantable("/x", [], { kind: "ttl", expiresAt: NOW + 86_401_000 })), "POLICY_DENIED");
  assert.equal(codeOf(() => grantable("/x", [], { kind: "ttl", expiresAt: NOW - 1 })), "POLICY_DENIED");
  grantable("/x", [], { kind: "ttl", expiresAt: NOW + 86_400_000 });
});

void test("every member of the protected lattice refuses a grant, in either direction", () => {
  for (const protectedPath of PROTECTED) {
    assert.equal(classifyGrantPath(protectedPath, ROOT, PROTECTED), "protected", protectedPath);
    assert.equal(codeOf(() => grantable(protectedPath)), "POLICY_DENIED", protectedPath);
    // A grant inside a protected path, and a grant containing one, both refuse.
    assert.equal(codeOf(() => grantable(`${protectedPath}/sub`)), "POLICY_DENIED", `${protectedPath}/sub`);
  }
  assert.equal(codeOf(() => grantable("/state")), "POLICY_DENIED");
  // The parent of a protected path contains it: refused.
  assert.equal(codeOf(() => grantable("/home/u/.config")), "POLICY_DENIED");
  assert.equal(codeOf(() => grantable("/home/u")), "POLICY_DENIED");
});

void test("a grant containing the workspace root is refused; a grant inside it is classified for dedupe, not refused", () => {
  assert.equal(classifyGrantPath("/work", ROOT, PROTECTED), "contains-root");
  assert.equal(codeOf(() => grantable("/work")), "POLICY_DENIED");
  assert.equal(classifyGrantPath(ROOT, ROOT, PROTECTED), "inside-root");
  assert.equal(classifyGrantPath("/work/main/sub", ROOT, PROTECTED), "inside-root");
  grantable("/work/main/sub");
  assert.equal(classifyGrantPath("/work/other", ROOT, PROTECTED), "ok");
});

void test("a second active grant for the same directory is refused; a revoked one is not a duplicate", () => {
  const existing = [grant({ path: "/work/other" })];
  assert.equal(codeOf(() => grantable("/work/other", existing)), "POLICY_DENIED");
  const revoked = [grant({ path: "/work/other", state: "revoked", revokedAt: NOW, revokedByUid: 1000 })];
  grantable("/work/other", revoked);
});

void test("status is derived from the clock at every use: a TTL grant past its instant is expired however it is stored", () => {
  const ttl = grant({ lifetime: { kind: "ttl", expiresAt: NOW + 1000 } });
  assert.equal(grantStatusAt(ttl, NOW), "active");
  assert.equal(grantStatusAt(ttl, NOW + 1000), "expired");
  assert.equal(grantStatusAt(ttl, NOW + 60_000), "expired");
  assert.deepEqual(activeDirectoryGrants([ttl], NOW + 60_000), []);
  const revoked = grant({ state: "revoked", revokedAt: NOW, revokedByUid: 1000 });
  assert.equal(grantStatusAt(revoked, NOW), "revoked");
});

void test("a session grant expires at its instant, one stored without an instant is expired, and one past the ceiling is refused", () => {
  const bounded = grant({ lifetime: { kind: "session", expiresAt: NOW + 1000 } });
  assert.equal(grantStatusAt(bounded, NOW + 999), "active");
  assert.equal(grantStatusAt(bounded, NOW + 1000), "expired");
  assert.equal(grantStatusAt(grant({ lifetime: { kind: "session" } }), NOW), "expired");
  assert.equal(codeOf(() => grantable("/x", [], { kind: "session" })), "POLICY_DENIED");
  assert.equal(codeOf(() => grantable("/x", [], { kind: "session", expiresAt: NOW + 86_401_000 })), "POLICY_DENIED");
});

void test("a path inside or containing an active grant is refused", () => {
  const existing = [grant({ path: "/work/other/sub" })];
  assert.equal(codeOf(() => grantable("/work/other", existing)), "POLICY_DENIED");
  assert.equal(codeOf(() => grantable("/work/other/sub/deeper", existing)), "POLICY_DENIED");
  grantable("/work/other/sibling", existing);
});

void test("a stored overlap never widens: a read-only grant inside a read-write one narrows both, and siblings under it", () => {
  const outer = grant({ path: "/work/other", scope: "read-write" });
  const inner = grant({ path: "/work/other/a", scope: "read-only" });
  const sibling = grant({ path: "/work/other/b", scope: "read-write" });
  const apart = grant({ path: "/work/apart", scope: "read-write" });
  const { grants } = resolveEffectiveGrants([outer, inner, sibling, apart], ROOT, NOW);
  assert.deepEqual(
    grants.map((entry) => [entry.path, entry.scope]),
    [
      ["/work/apart", "read-write"],
      ["/work/other", "read-only"],
      ["/work/other/a", "read-only"],
      ["/work/other/b", "read-only"],
    ],
  );
});

void test("overlapping grants resolve to the intersection scope, and a grant inside the root is deduped out", () => {
  assert.equal(intersectionScope("read-write", "read-only"), "read-only");
  assert.equal(intersectionScope("read-write", "read-write"), "read-write");
  const outer = grant({ path: "/work/other", scope: "read-only" });
  const inner = grant({ path: "/work/other/sub", scope: "read-write" });
  const insideRoot = grant({ path: "/work/main/sub", scope: "read-write" });
  const resolved = resolveEffectiveGrants([outer, inner, insideRoot], ROOT, NOW);
  assert.deepEqual(resolved.deduped, [insideRoot.id]);
  assert.equal(resolved.grants.length, 2);
  // The inner grant is governed by the outer read-only grant that contains it.
  assert.equal(resolved.grants.find((entry) => entry.path === "/work/other/sub")?.scope, "read-only");
  assert.equal(resolved.grants.find((entry) => entry.path === "/work/other")?.scope, "read-only");
});

void test("same-path grants fold to the intersection and the folded id is deduped, not lost; a protected stored grant folds out too", () => {
  const first = grant({ path: "/work/other", scope: "read-write" });
  const second = grant({ path: "/work/other", scope: "read-only" });
  const protectedGrant = grant({ path: "/home/u/.config" });
  const resolved = resolveEffectiveGrants([first, second, protectedGrant], ROOT, NOW, PROTECTED);
  assert.equal(resolved.grants.length, 1);
  assert.equal(resolved.grants[0]?.scope, "read-only");
  assert.deepEqual([...resolved.deduped].sort(), [protectedGrant.id, second.id].sort());
});

void test("a malformed path is SCHEMA_INVALID, not a policy refusal", () => {
  assert.equal(codeOf(() => grantable("relative/path")), "SCHEMA_INVALID");
  assert.equal(codeOf(() => grantable("/")), "SCHEMA_INVALID");
  assert.equal(codeOf(() => grantable("/work/../work/other")), "SCHEMA_INVALID");
});
