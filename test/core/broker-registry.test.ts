// The brokered capability registry (Realm 20, E9): the pure compile from the policy and the pure request-matching rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrokerCapabilityPolicy, GitCredentialsPolicy } from "../../src/contract/validate.js";
import {
  capabilityOfGitCredentials,
  compileBrokerRegistry,
  isGenericRequestPath,
  normalizeRequestPath,
  pathAllowed,
  type BrokeredCapability,
} from "../../src/core/broker-registry.js";
import { RealmError } from "../../src/core/errors.js";

const GIT: GitCredentialsPolicy = { enabled: true, source: "gh", hosts: ["github.com"], repos: ["acme/widgets"], ttlSeconds: 120 };
const FILE: BrokerCapabilityPolicy = { id: "npm", kind: "file-token", tokenFile: "/host/tokens/npm", hosts: ["registry.npmjs.org"], paths: ["/@acme/"] };

function invalidCode(policy: Parameters<typeof compileBrokerRegistry>[0]): string {
  try {
    compileBrokerRegistry(policy);
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
  return assert.fail("expected the registry to be refused");
}

function capability(policy: BrokerCapabilityPolicy): BrokeredCapability {
  const compiled = compileBrokerRegistry({ brokers: [policy] })[0];
  assert.ok(compiled !== undefined);
  return compiled;
}

void test("the legacy gitCredentials key compiles to the capability git with its own ttl and the Phase 106 window, and is absent when off", () => {
  assert.deepEqual(compileBrokerRegistry({ gitCredentials: GIT }), [
    {
      id: "git",
      kind: "git-credential",
      hosts: ["github.com"],
      paths: ["acme/widgets"],
      ttlSeconds: 120,
      rate: { requests: 20, windowMs: 60_000 },
      source: { type: "gh" },
    },
  ]);
  assert.equal(capabilityOfGitCredentials({ ...GIT, enabled: false }), undefined);
  assert.deepEqual(compileBrokerRegistry({ gitCredentials: { ...GIT, enabled: false } }), []);
  assert.deepEqual(compileBrokerRegistry({}), []);
});

void test("a declared capability gets the defaults of the members it leaves out, after the legacy git capability", () => {
  const registry = compileBrokerRegistry({ gitCredentials: GIT, brokers: [FILE] });
  assert.deepEqual(
    registry.map((entry) => entry.id),
    ["git", "npm"],
  );
  assert.deepEqual(registry[1], {
    id: "npm",
    kind: "file-token",
    hosts: ["registry.npmjs.org"],
    paths: ["/@acme/"],
    ttlSeconds: 300,
    rate: { requests: 20, windowMs: 60_000 },
    source: { type: "file-token", tokenFile: "/host/tokens/npm", username: "token" },
  });
  const tuned = capability({ ...FILE, ttlSeconds: 45, username: "ci", rate: { requests: 5, windowSeconds: 30 } });
  assert.equal(tuned.ttlSeconds, 45);
  assert.deepEqual(tuned.rate, { requests: 5, windowMs: 30_000 });
  assert.deepEqual(tuned.source, { type: "file-token", tokenFile: "/host/tokens/npm", username: "ci" });
  const git = capability({ id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["acme/widgets"] });
  assert.deepEqual(git.source, { type: "git-helper" });
});

void test("an invalid declaration, a duplicate id, the reserved id git and a kind-specific mismatch are each SCHEMA_INVALID", () => {
  const refused: readonly BrokerCapabilityPolicy[] = [
    { ...FILE, id: "git" },
    { ...FILE, id: "Npm" },
    { ...FILE, id: "1npm" },
    { ...FILE, id: "" },
    { ...FILE, hosts: ["Registry.NPMJS.org"] },
    { ...FILE, hosts: ["registry.npmjs.org:443"] },
    { ...FILE, hosts: Array.from({ length: 9 }, (_, index) => `h${String(index)}.example`) },
    { ...FILE, paths: ["/a/../b"] },
    { ...FILE, paths: ["relative"] },
    { ...FILE, paths: ["/a%2fb"] },
    { ...FILE, paths: ["/x".repeat(150)] },
    { ...FILE, paths: Array.from({ length: 65 }, (_, index) => `/p${String(index)}`) },
    { ...FILE, ttlSeconds: 29 },
    { ...FILE, ttlSeconds: 301 },
    { ...FILE, ttlSeconds: 60.5 },
    { ...FILE, rate: { requests: 0 } },
    { ...FILE, rate: { requests: 1001 } },
    { ...FILE, rate: { windowSeconds: 3601 } },
    { ...FILE, rate: { windowSeconds: 0 } },
    { id: "npm", kind: "file-token", hosts: ["registry.npmjs.org"], paths: ["/"] },
    { ...FILE, tokenFile: "relative/token" },
    { ...FILE, tokenFile: "/host/../etc/shadow" },
    { ...FILE, tokenFile: "/host/tok\0en" },
    { ...FILE, username: "bad user" },
    { ...FILE, source: "gh" },
    { id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["Acme/Widgets"] },
    { id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["/acme/widgets"] },
    { id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["acme/widgets"], tokenFile: "/host/tokens/x" },
    { id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["acme/widgets"], username: "x" },
  ];
  for (const entry of refused) {
    assert.equal(invalidCode({ brokers: [entry] }), "SCHEMA_INVALID", JSON.stringify(entry));
  }
  assert.equal(invalidCode({ brokers: [FILE, FILE] }), "SCHEMA_INVALID");
  const distinct = (count: number): BrokerCapabilityPolicy[] =>
    Array.from({ length: count }, (_, index) => ({ ...FILE, id: `npm-${String.fromCharCode(97 + index)}` }));
  assert.equal(compileBrokerRegistry({ brokers: distinct(16) }).length, 16);
  assert.equal(invalidCode({ brokers: distinct(17) }), "SCHEMA_INVALID");
});

void test("a request path is generic-valid when it is bounded, made of safe segments and has no dot segment", () => {
  for (const path of ["/", "a", "/a", "/a/", "acme/widgets.git", "/@scope/pkg", "/a.b/c-d_e~f+g", "/".concat("a".repeat(199))]) {
    assert.equal(isGenericRequestPath(path), true, path);
  }
  for (const path of ["", "//", "/a//b", "/a/./b", "/a/..", "..", "/a b", "/a?x", "/a#x", "/a%2e", "/a\\b", "/\u00e9", `/${"a".repeat(200)}`]) {
    assert.equal(isGenericRequestPath(path), false, path);
  }
});

void test("a path is normalised per kind: a lowercase owner/name for git, an absolute path without its trailing slash for a file token", () => {
  assert.equal(normalizeRequestPath("git-credential", "/Acme/Widgets.git/"), "acme/widgets");
  assert.equal(normalizeRequestPath("git-credential", "acme/widgets"), "acme/widgets");
  for (const path of ["acme", "acme/widgets/extra", "/", "acme/../widgets"]) {
    assert.equal(normalizeRequestPath("git-credential", path), undefined, path);
  }
  assert.equal(normalizeRequestPath("file-token", "/@acme/pkg/"), "/@acme/pkg");
  assert.equal(normalizeRequestPath("file-token", "/"), "/");
  assert.equal(normalizeRequestPath("file-token", "/a"), "/a");
  assert.equal(normalizeRequestPath("file-token", "a/b"), undefined);
  assert.equal(normalizeRequestPath("file-token", "/a/../b"), undefined);
});

void test("pathAllowed matches git entries exactly and file-token entries exactly or by trailing-slash prefix, and an empty list allows nothing", () => {
  const files = capability({ ...FILE, paths: ["/exact", "/dir/", "/"] });
  for (const path of ["/exact", "/dir", "/dir/x", "/dir/x/y", "/anything", "/"]) {
    assert.equal(pathAllowed(files, path), true, path);
  }
  const narrow = capability({ ...FILE, paths: ["/exact", "/dir/"] });
  for (const path of ["/exact/x", "/exactly", "/directory", "/dirx/y", "/"]) {
    assert.equal(pathAllowed(narrow, path), false, path);
  }
  const git = capability({ id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["acme/widgets"] });
  assert.equal(pathAllowed(git, "acme/widgets"), true);
  assert.equal(pathAllowed(git, "acme/other"), false);
  assert.equal(pathAllowed(capability({ ...FILE, paths: [] }), "/x"), false);
});
