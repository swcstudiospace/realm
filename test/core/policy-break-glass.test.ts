// The breakGlass policy key at load (Realm 20, E20): absent means off and is not filled in, a present key gets its defaults,
// a malformed ceiling entry or an unknown member fails the load, and loading never changes the file.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breakGlassConfigOf } from "../../src/core/break-glass.js";
import { loadPolicyFile } from "../../src/core/policy.js";

function policyFile(t: TestContext, doc: unknown): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-policy-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "policy.json");
  writeFileSync(path, JSON.stringify(doc));
  return path;
}

function refuses(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof Error && "code" in error && error.code === code);
}

void test("E20: a policy without the breakGlass key loads without it, and the feature is off", (t) => {
  const policy = loadPolicyFile(policyFile(t, { mode: "fail-closed" }));
  assert.equal(Object.hasOwn(policy, "breakGlass"), false);
  assert.equal(breakGlassConfigOf(policy).enabled, false);
});

void test("E20: an empty breakGlass key gets the defaults: disabled, one hour, an empty ceiling", (t) => {
  const policy = loadPolicyFile(policyFile(t, { breakGlass: {} }));
  assert.deepEqual(policy.breakGlass, { enabled: false, maxTtlSeconds: 3600, ceiling: [] });
});

void test("E20: the settings round-trip, and the loaded config carries the ceiling only when the feature is on", (t) => {
  const doc = { breakGlass: { enabled: true, maxTtlSeconds: 900, ceiling: ["registry.npmjs.org:443", "/srv/shared"] } };
  const policy = loadPolicyFile(policyFile(t, doc));
  assert.deepEqual(policy.breakGlass, doc.breakGlass);
  const config = breakGlassConfigOf(policy);
  assert.equal(config.enabled, true);
  assert.equal(config.maxTtlSeconds, 900);
  assert.deepEqual(config.ceiling.map((entry) => entry.grant), ["registry.npmjs.org:443", "/srv/shared"]);
});

void test("E20: a malformed key refuses the load: a ceiling entry that is not host:port or an absolute path, an unknown member, a bad bound", (t) => {
  for (const breakGlass of [
    { ceiling: ["*.example.org:443"] },
    { ceiling: ["relative/path"] },
    { ceiling: ["registry.npmjs.org"] },
    { ceiling: ["localhost:80"] },
    { ceiling: ["/srv/shared/"] },
    { enabled: true, ceiling: ["10.0.0.1:22"] },
    { ceiling: ["registry.npmjs.org:443", "registry.npmjs.org:443"] },
    { enabled: "yes" },
    { maxTtlSeconds: 0 },
    { maxTtlSeconds: 86_401 },
    { maxTtlSeconds: 60.5 },
    { ceiling: "registry.npmjs.org:443" },
    { unknown: true },
  ]) {
    refuses(() => loadPolicyFile(policyFile(t, { breakGlass })), "SCHEMA_INVALID");
  }
});

void test("E20: loading the policy never rewrites the file", (t) => {
  const path = policyFile(t, { breakGlass: { enabled: true, ceiling: ["registry.npmjs.org:443"] } });
  const before = readFileSync(path, "utf8");
  loadPolicyFile(path);
  assert.equal(readFileSync(path, "utf8"), before);
});
