import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SchemaInvalidError } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { decideMutation, loadPolicyFile, loadPolicyFileDetailed } from "../../src/core/policy.js";

function withTempDir(body: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-policy-")));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected the call to throw");
}

function codeOf(error: unknown): string {
  assert.ok(error instanceof RealmError, "expected a RealmError");
  return error.code;
}

void test("CORE-03: a missing policy file yields the default policy (fail-closed, no roots, shell disabled)", () => {
  withTempDir((dir) => {
    assert.deepEqual(loadPolicyFile(join(dir, "absent.json")), {
      mode: "fail-closed",
      workspaceRoots: [],
      credentialAllow: [],
      egressAllow: [],
      shellEnabled: false,
      sessionRefresh: "off",
      startupBudgetMs: 200000,
      toolQueueMs: 2000,
      capabilityTokens: { mode: "enforce", format: "rcap1", auth: "label", ttlSeconds: 3600, profiles: {} },
      gitCredentials: { enabled: false, source: "git-helper", hosts: [], repos: [], ttlSeconds: 300 },
      leases: { mode: "enforce", ttlMs: 30000, heartbeatMs: 10000, wedgeAfterMs: 60000 },
      health: {
        windowMs: 3600000,
        burnThreshold: 2,
        targets: { statusP95Ms: 2000, execSuccessRatio: 0.99, probeSuccessRatio: 0.99, maxRecoveries: 3, startP95Ms: 60_000, maxWedges: 1, brokerSuccessRatio: 0.99 },
        heal: { enabled: false, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 600000 },
      },
      warmPool: { size: 0, maxAgeMs: 300000 },
      isolation: { tier: "workspace", standardRoots: [] },
      threads: { mode: "exclusive" },
      runtime: { backend: "podman" },
    });
  });
});

void test("D34-1: capabilityTokens loads as enforce for a missing file, an empty object, a bare capabilityTokens object and a partial one; an explicit off loads as off", () => {
  withTempDir((dir) => {
    const load = (document: unknown): unknown => loadPolicyFile(writeJson(join(dir, "policy.json"), document)).capabilityTokens;
    const enforce = { mode: "enforce", format: "rcap1", auth: "label", ttlSeconds: 3600, profiles: {} };
    assert.deepEqual(loadPolicyFile(join(dir, "absent.json")).capabilityTokens, enforce);
    assert.deepEqual(load({}), enforce);
    assert.deepEqual(load({ capabilityTokens: {} }), enforce);
    assert.deepEqual(load({ capabilityTokens: { ttlSeconds: 120 } }), { ...enforce, ttlSeconds: 120 });
    assert.deepEqual(load({ capabilityTokens: { profiles: { claude: ["fs.read"] } } }), { ...enforce, profiles: { claude: ["fs.read"] } });
    assert.deepEqual(load({ capabilityTokens: { mode: "off" } }), { ...enforce, mode: "off" });
  });
});

void test("D4: a policy file with no mode loads as fail-closed and the guard decision denies a write while the realm is not active", () => {
  withTempDir((dir) => {
    const policy = loadPolicyFile(writeJson(join(dir, "policy.json"), { shellEnabled: false }));
    assert.equal(policy.mode, "fail-closed");
    assert.deepEqual(decideMutation(policy, "unbound"), { decision: "deny", code: "REALM_UNBOUND" });
    assert.deepEqual(decideMutation(policy, "error"), { decision: "deny", code: "REALM_NOT_ACTIVE" });
    assert.deepEqual(decideMutation(policy, "active"), { decision: "allow" });
  });
});

void test("D4: a policy file that names advisory loads as advisory and its writes proceed with a warning", () => {
  withTempDir((dir) => {
    const policy = loadPolicyFile(writeJson(join(dir, "policy.json"), { mode: "advisory" }));
    assert.equal(policy.mode, "advisory");
    assert.equal(decideMutation(policy, "error").decision, "allow-with-warning");
  });
});

void test("D4: loadPolicyFileDetailed reports where the mode came from", () => {
  withTempDir((dir) => {
    const absent = loadPolicyFileDetailed(join(dir, "absent.json"));
    assert.equal(absent.modeSource, "no-file");
    assert.equal(absent.policy.mode, "fail-closed");

    const unnamed = loadPolicyFileDetailed(writeJson(join(dir, "unnamed.json"), { shellEnabled: true }));
    assert.equal(unnamed.modeSource, "default");
    assert.equal(unnamed.policy.mode, "fail-closed");

    const closed = loadPolicyFileDetailed(writeJson(join(dir, "closed.json"), { mode: "fail-closed" }));
    assert.equal(closed.modeSource, "explicit");
    assert.equal(closed.policy.mode, "fail-closed");

    const advisory = loadPolicyFileDetailed(writeJson(join(dir, "advisory.json"), { mode: "advisory" }));
    assert.equal(advisory.modeSource, "explicit");
    assert.equal(advisory.policy.mode, "advisory");
  });
});

void test("D-1501: loadPolicyFile returns the policy that loadPolicyFileDetailed reports, for every mode source", () => {
  withTempDir((dir) => {
    const absent = join(dir, "absent.json");
    const unnamed = writeJson(join(dir, "unnamed.json"), { shellEnabled: true });
    const advisory = writeJson(join(dir, "advisory.json"), { mode: "advisory" });
    for (const path of [absent, unnamed, advisory]) {
      assert.deepEqual(loadPolicyFile(path), loadPolicyFileDetailed(path).policy);
    }
  });
});

void test("CORE-03: keys missing from a policy file take the validated defaults", () => {
  withTempDir((dir) => {
    const policy = loadPolicyFile(writeJson(join(dir, "policy.json"), { mode: "fail-closed" }));
    assert.equal(policy.mode, "fail-closed");
    assert.equal(policy.shellEnabled, false);
    assert.equal(policy.startupBudgetMs, 200000);
    assert.equal(policy.toolQueueMs, 2000);
    assert.deepEqual(policy.workspaceRoots, []);
  });
});

void test("a policy file with startupBudgetMs above the client up wait fails SCHEMA_INVALID, and 200000 loads", () => {
  withTempDir((dir) => {
    const error = thrown(() =>
      loadPolicyFile(writeJson(join(dir, "over.json"), { startupBudgetMs: 200001 })),
    );
    assert.ok(error instanceof SchemaInvalidError);
    assert.equal(error.code, "SCHEMA_INVALID");
    assert.match(error.detail, /\/startupBudgetMs/);
    const policy = loadPolicyFile(writeJson(join(dir, "max.json"), { startupBudgetMs: 200000 }));
    assert.equal(policy.startupBudgetMs, 200000);
  });
});

void test("CORE-03: an unknown key in a policy file fails SCHEMA_INVALID and names the key", () => {
  withTempDir((dir) => {
    const error = thrown(() =>
      loadPolicyFile(writeJson(join(dir, "policy.json"), { mode: "advisory", bogus: true })),
    );
    assert.ok(error instanceof SchemaInvalidError);
    assert.equal(error.code, "SCHEMA_INVALID");
    assert.match(error.detail, /\/bogus/);
  });
});

void test("CORE-03: a policy file that is not JSON fails SCHEMA_INVALID without echoing its content", () => {
  withTempDir((dir) => {
    const path = join(dir, "policy.json");
    writeFileSync(path, "{ not-json secret-token-value");
    const error = thrown(() => loadPolicyFile(path));
    assert.equal(codeOf(error), "SCHEMA_INVALID");
    assert.ok(error instanceof SchemaInvalidError);
    assert.doesNotMatch(error.detail, /secret-token-value/);
  });
});

void test("CORE-03: a relative workspace root fails SCHEMA_INVALID, names the index, and never echoes the value", () => {
  withTempDir((dir) => {
    const error = thrown(() =>
      loadPolicyFile(writeJson(join(dir, "policy.json"), { workspaceRoots: ["relative-secret-dir"] })),
    );
    assert.ok(error instanceof SchemaInvalidError);
    assert.equal(error.code, "SCHEMA_INVALID");
    assert.match(error.detail, /\/workspaceRoots\/0/);
    assert.doesNotMatch(error.detail, /relative-secret-dir/);
  });
});

void test("CORE-03: a policy file outside its workspace roots loads with the declared values", () => {
  withTempDir((dir) => {
    const root = join(dir, "ws");
    mkdirSync(root);
    const policy = loadPolicyFile(
      writeJson(join(dir, "policy.json"), { mode: "fail-closed", workspaceRoots: [root] }),
    );
    assert.equal(policy.mode, "fail-closed");
    assert.deepEqual(policy.workspaceRoots, [root]);
  });
});

void test("CORE-03: a policy file directly inside its own workspace root fails POLICY_DENIED", () => {
  withTempDir((dir) => {
    const root = join(dir, "ws");
    mkdirSync(root);
    const path = writeJson(join(root, "policy.json"), { workspaceRoots: [root] });
    assert.equal(codeOf(thrown(() => loadPolicyFile(path))), "POLICY_DENIED");
  });
});

void test("CORE-03: a policy file nested below its own workspace root fails POLICY_DENIED", () => {
  withTempDir((dir) => {
    const root = join(dir, "ws");
    const nested = join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    const path = writeJson(join(nested, "policy.json"), { workspaceRoots: [root] });
    assert.equal(codeOf(thrown(() => loadPolicyFile(path))), "POLICY_DENIED");
  });
});

void test("CORE-03: a policy path that reaches its own workspace root through a symlink fails POLICY_DENIED", () => {
  withTempDir((dir) => {
    const root = join(dir, "ws");
    const outside = join(dir, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    const real = writeJson(join(root, "policy.json"), { workspaceRoots: [root] });
    const link = join(outside, "link.json");
    symlinkSync(real, link);
    assert.equal(codeOf(thrown(() => loadPolicyFile(link))), "POLICY_DENIED");
  });
});

void test("CORE-03: a sibling whose name only shares a prefix with a root is not inside it", () => {
  withTempDir((dir) => {
    const root = join(dir, "ws");
    const sibling = join(dir, "ws-other");
    mkdirSync(root);
    mkdirSync(sibling);
    const policy = loadPolicyFile(
      writeJson(join(sibling, "policy.json"), { workspaceRoots: [root] }),
    );
    assert.deepEqual(policy.workspaceRoots, [root]);
  });
});

void test("CORE-03: a workspace root that cannot be canonicalized fails POLICY_DENIED", () => {
  withTempDir((dir) => {
    const path = writeJson(join(dir, "policy.json"), {
      workspaceRoots: [join(dir, "missing-root")],
    });
    assert.equal(codeOf(thrown(() => loadPolicyFile(path))), "POLICY_DENIED");
  });
});

void test("CORE-03: a policy path that cannot be read as a file fails POLICY_DENIED", () => {
  withTempDir((dir) => {
    const asDirectory = join(dir, "policy-dir");
    mkdirSync(asDirectory);
    assert.equal(codeOf(thrown(() => loadPolicyFile(asDirectory))), "POLICY_DENIED");
  });
});

void test("E5: the loader requires heartbeatMs < ttlMs <= wedgeAfterMs and refuses a policy that breaks the order, naming /leases and no value", () => {
  withTempDir((dir) => {
    const load = (leases: unknown): unknown => loadPolicyFile(writeJson(join(dir, "policy.json"), { leases }));
    assert.deepEqual(load({ heartbeatMs: 500, ttlMs: 1000, wedgeAfterMs: 1000 }), {
      ...(loadPolicyFile(join(dir, "absent.json"))),
      leases: { mode: "enforce", heartbeatMs: 500, ttlMs: 1000, wedgeAfterMs: 1000 },
    });
    for (const leases of [
      { ttlMs: 5000 },
      { heartbeatMs: 30000 },
      { heartbeatMs: 2000, ttlMs: 2000, wedgeAfterMs: 4000 },
      { ttlMs: 90000 },
      { heartbeatMs: 500, ttlMs: 2000, wedgeAfterMs: 1999 },
    ]) {
      const error = thrown(() => load(leases));
      assert.ok(error instanceof SchemaInvalidError, JSON.stringify(leases));
      assert.equal(error.code, "SCHEMA_INVALID");
      assert.equal(error.detail, "/leases must satisfy heartbeatMs < ttlMs <= wedgeAfterMs");
    }
  });
});

void test("FF-L-5: maxLifeMs is optional, may not be shorter than one ttl, and the refusal names /leases and no value", () => {
  withTempDir((dir) => {
    const load = (leases: unknown): unknown => loadPolicyFile(writeJson(join(dir, "policy.json"), { leases }));
    assert.deepEqual(load({ maxLifeMs: 30000 }), {
      ...(loadPolicyFile(join(dir, "absent.json"))),
      leases: { mode: "enforce", heartbeatMs: 10000, ttlMs: 30000, wedgeAfterMs: 60000, maxLifeMs: 30000 },
    });
    for (const leases of [{ maxLifeMs: 29999 }, { ttlMs: 5000, heartbeatMs: 1000, wedgeAfterMs: 9000, maxLifeMs: 4000 }]) {
      const error = thrown(() => load(leases));
      assert.ok(error instanceof SchemaInvalidError, JSON.stringify(leases));
      assert.equal(error.detail, "/leases must satisfy ttlMs <= maxLifeMs");
    }
  });
});
