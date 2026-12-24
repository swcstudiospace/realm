// The `brokers` policy key (Realm 20, E9): the schema accepts declared capabilities and nothing else, the key has no default
// (a policy that says nothing declares nothing), and the loader refuses an invalid registry at load.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type BrokerCapabilityPolicy } from "../../src/contract/validate.js";
import { compileBrokerRegistry } from "../../src/core/broker-registry.js";
import { RealmError } from "../../src/core/errors.js";
import { loadPolicyFile } from "../../src/core/policy.js";

const NPM: BrokerCapabilityPolicy = {
  id: "npm",
  kind: "file-token",
  tokenFile: "/host/tokens/npm",
  hosts: ["registry.npmjs.org"],
  paths: ["/@acme/"],
  ttlSeconds: 90,
  rate: { requests: 5, windowSeconds: 30 },
};
const MIRROR: BrokerCapabilityPolicy = { id: "mirror", kind: "git-credential", hosts: ["github.com"], paths: ["acme/widgets"] };

function accepted(input: unknown): boolean {
  return validate("policy", input).ok;
}

void test("a policy that says nothing declares no brokers, and the key is not added as a default", () => {
  const result = validate("policy", {});
  assert.ok(result.ok);
  assert.equal(Object.hasOwn(result.value, "brokers"), false);
  assert.deepEqual(compileBrokerRegistry(result.value), []);
});

void test("declared capabilities validate as written, without defaults added to their members", () => {
  const result = validate("policy", { brokers: [NPM, MIRROR] });
  assert.ok(result.ok);
  assert.deepEqual(result.value.brokers, [NPM, MIRROR]);
  assert.deepEqual(
    compileBrokerRegistry(result.value).map((capability) => capability.id),
    ["npm", "mirror"],
  );
});

void test("the schema refuses an unknown key, a missing required member, a malformed id or host, an unknown kind and out-of-range numbers", () => {
  const refused: readonly unknown[] = [
    { brokers: "npm" },
    { brokers: [{ ...NPM, extra: true }] },
    { brokers: [{ ...NPM, rate: { requests: 5, windowSeconds: 30, burst: 2 } }] },
    { brokers: [{ id: "npm", kind: "file-token", hosts: [] }] },
    { brokers: [{ id: "npm", hosts: [], paths: [] }] },
    { brokers: [{ ...NPM, id: "NPM" }] },
    { brokers: [{ ...NPM, id: "9npm" }] },
    { brokers: [{ ...NPM, kind: "env-token" }] },
    { brokers: [{ ...NPM, hosts: ["Registry.NPMJS.org"] }] },
    { brokers: [{ ...NPM, hosts: ["registry.npmjs.org", "registry.npmjs.org"] }] },
    { brokers: [{ ...NPM, paths: [""] }] },
    { brokers: [{ ...NPM, ttlSeconds: 29 }] },
    { brokers: [{ ...NPM, ttlSeconds: 301 }] },
    { brokers: [{ ...NPM, rate: { requests: 0 } }] },
    { brokers: [{ ...NPM, rate: { windowSeconds: 3601 } }] },
    { brokers: [{ ...NPM, username: "bad user" }] },
    { brokers: Array.from({ length: 17 }, (_, index) => ({ ...NPM, id: `npm-${String.fromCharCode(97 + index)}` })) },
  ];
  for (const input of refused) {
    assert.equal(accepted(input), false, JSON.stringify(input));
  }
  assert.equal(accepted({ brokers: [] }), true);
});

void test("gitCredentials and brokers coexist in one policy, and the loader compiles both into one registry", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-policy-brokers-")));
  try {
    const path = join(dir, "policy.json");
    writeFileSync(path, JSON.stringify({ gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["acme/widgets"] }, brokers: [NPM] }));
    const policy = loadPolicyFile(path);
    assert.deepEqual(
      compileBrokerRegistry(policy).map((capability) => capability.id),
      ["git", "npm"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the loader refuses at load a registry the schema cannot express: a file-token without a token file, the reserved id git, a duplicate id, a relative token file", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-policy-brokers-")));
  try {
    const path = join(dir, "policy.json");
    const bad: readonly (readonly BrokerCapabilityPolicy[])[] = [
      [{ id: "npm", kind: "file-token", hosts: ["registry.npmjs.org"], paths: ["/"] }],
      [{ ...NPM, id: "git" }],
      [NPM, NPM],
      [{ ...NPM, tokenFile: "tokens/npm" }],
      [{ ...NPM, tokenFile: "/host/../npm" }],
      [{ ...NPM, paths: ["/a/../b"] }],
      [{ ...MIRROR, paths: ["Acme/Widgets"] }],
      [{ ...MIRROR, tokenFile: "/host/tokens/x" }],
    ];
    for (const brokers of bad) {
      writeFileSync(path, JSON.stringify({ brokers }));
      try {
        loadPolicyFile(path);
        assert.fail(`expected the policy to be refused: ${JSON.stringify(brokers)}`);
      } catch (error: unknown) {
        assert.ok(error instanceof RealmError, JSON.stringify(brokers));
        assert.equal(error.code, "SCHEMA_INVALID", JSON.stringify(brokers));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
