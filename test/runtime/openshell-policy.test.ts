import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import type { EgressRule } from "../../src/contract/validate.js";
import { buildPolicyDocument, writePolicyDocument } from "../../src/runtime/openshell.js";
import { HARDENING_PROFILE } from "../../src/runtime/hardening.js";
import { renderNetworkPolicies } from "../../src/runtime/egress.js";

const SESSION = "sess-01";
const BINARY = "/usr/bin/agent";
const DENY: readonly EgressRule[] = [];
const ALLOW: readonly EgressRule[] = [{ host: "api.example.com", port: 443 }];

function stateDirFor(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-policy-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test("RT-03: the policy document round-trips through JSON unchanged", () => {
  const document = buildPolicyDocument(DENY, BINARY);
  const parsed: unknown = JSON.parse(JSON.stringify(document));
  assert.deepEqual(parsed, document);
});

void test("RT-03: the policy declares version 1, a hard-requirement Landlock, and a non-root run user", () => {
  const document = buildPolicyDocument(DENY, BINARY);
  assert.equal(document.version, 1);
  assert.deepEqual(document.landlock, { compatibility: "hard_requirement" });
  assert.equal(document.process.run_as_user, "sandbox");
  assert.equal(document.process.run_as_group, "sandbox");
  assert.notEqual(document.process.run_as_user, "root");
  assert.notEqual(document.process.run_as_user, "0");
});

void test("RT-03: the policy grants the workspace, /tmp and the scratch mount point read-write and the system paths read-only", () => {
  const document = buildPolicyDocument(DENY, BINARY);
  assert.deepEqual(document.filesystem_policy, {
    read_only: ["/usr", "/bin", "/lib", "/lib64", "/etc", "/opt", "/proc", "/dev/urandom", "/dev/zero", "/dev/random"],
    read_write: ["/workspace", "/tmp", HARDENING_PROFILE.scratchDestination, "/dev/null"],
  });
});

void test("RT-03: the policy grants the scratch mount point read-write and no other path beyond the workspace, /tmp and /dev/null", () => {
  const scratch = HARDENING_PROFILE.scratchDestination;
  const { read_write: readWrite } = buildPolicyDocument(DENY, BINARY).filesystem_policy;
  assert.ok(readWrite.includes(scratch), `${scratch} is granted read-write`);
  assert.deepEqual([...readWrite].sort(), ["/dev/null", "/tmp", "/workspace", scratch].sort());
});

void test("RT-03: baked git config and corepack live on the read-only rootfs (never volume-masked), and the pnpm store under /scratch is writable via the scratch grant", () => {
  const { read_write: readWrite, read_only: readOnly } = buildPolicyDocument(DENY, BINARY).filesystem_policy;
  assert.ok(readWrite.includes(HARDENING_PROFILE.scratchDestination));
  for (const path of ["/usr/local/share/realm-home/.gitconfig", "/usr/local/share/realm-home/corepack"]) {
    assert.ok(
      readOnly.some((grant) => path === grant || path.startsWith(`${grant}/`)),
      `${path} is readable on the rootfs`,
    );
  }
  for (const path of ["/scratch/home/.local/share/pnpm/store"]) {
    assert.ok(
      readWrite.some((grant) => path === grant || path.startsWith(`${grant}/`)),
      `${path} is writable under the scratch grant`,
    );
  }
});

void test("RT-03: /dev/null is the only writable device, and /dev/zero, /dev/random, /dev/urandom are read-only", () => {
  const { read_only: readOnly, read_write: readWrite } = buildPolicyDocument(DENY, BINARY).filesystem_policy;
  assert.deepEqual(readWrite.filter((p) => p.startsWith("/dev")), ["/dev/null"]);
  assert.deepEqual(readOnly.filter((p) => p.startsWith("/dev")).sort(), ["/dev/random", "/dev/urandom", "/dev/zero"]);
  for (const path of [...readOnly, ...readWrite]) {
    assert.ok(!path.includes("*"), `no wildcard in ${path}`);
    assert.notEqual(path, "/dev");
    assert.notEqual(path, "/dev/");
  }
});

void test("RT-03: an empty allowlist renders network_policies as an empty map, which is deny-all egress (D-103)", () => {
  assert.deepEqual(buildPolicyDocument(DENY, BINARY).network_policies, {});
});

void test("RT-05: a non-empty allowlist renders network_policies to the exact D-78 shape for the workload binary and baked tools", () => {
  const document = buildPolicyDocument(ALLOW, BINARY);
  assert.deepEqual(document.network_policies, {
    egress_0: {
      name: "api.example.com:443",
      endpoints: [{ host: "api.example.com", port: 443 }],
      binaries: [{ path: BINARY }, { path: "/usr/bin/git" }, { path: "/usr/bin/curl" }, { path: "/usr/bin/ssh" }],
    },
  });
  assert.deepEqual(
    document.network_policies,
    renderNetworkPolicies(ALLOW, BINARY, ["/usr/bin/git", "/usr/bin/curl", "/usr/bin/ssh"]),
  );
});

void test("RT-05: a non-empty allowlist leaves version, filesystem_policy, landlock, and process at their D-57 values", () => {
  const withRules = buildPolicyDocument(ALLOW, BINARY);
  const denied = buildPolicyDocument(DENY, BINARY);
  assert.equal(withRules.version, denied.version);
  assert.deepEqual(withRules.filesystem_policy, denied.filesystem_policy);
  assert.deepEqual(withRules.landlock, denied.landlock);
  assert.deepEqual(withRules.process, denied.process);
});

void test("RT-03: the policy file lands at <stateDir>/runtime/<sessionId>.policy.json with mode 0600", (t) => {
  const stateDir = stateDirFor(t);
  const path = writePolicyDocument(stateDir, SESSION, DENY, BINARY);

  assert.equal(path, join(stateDir, "runtime", `${SESSION}.policy.json`));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), buildPolicyDocument(DENY, BINARY));
});

void test("RT-05: a non-empty allowlist is written as JSON at mode 0600 with its rendered network_policies", (t) => {
  const stateDir = stateDirFor(t);
  const path = writePolicyDocument(stateDir, SESSION, ALLOW, BINARY);

  assert.equal(statSync(path).mode & 0o777, 0o600);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(parsed, buildPolicyDocument(ALLOW, BINARY));
});

void test("RT-05: an allowlist entry that is refused, or a relative workload binary, writes no file and creates no runtime directory", (t) => {
  const stateDir = stateDirFor(t);
  const schemaInvalid = (error: unknown): boolean => error instanceof RealmError && error.code === "SCHEMA_INVALID";
  assert.throws(() => writePolicyDocument(stateDir, SESSION, [{ host: "localhost", port: 80 }], BINARY), schemaInvalid);
  assert.throws(() => writePolicyDocument(stateDir, SESSION, [{ host: "2001:db8::1", port: 443 }], BINARY), schemaInvalid);
  assert.throws(() => writePolicyDocument(stateDir, SESSION, ALLOW, "agent"), schemaInvalid);
  assert.equal(existsSync(join(stateDir, "runtime")), false);
});

void test("RT-03: a second write replaces the file with identical content and keeps mode 0600", (t) => {
  const stateDir = stateDirFor(t);
  const path = writePolicyDocument(stateDir, SESSION, ALLOW, BINARY);
  const first = readFileSync(path, "utf8");

  const again = writePolicyDocument(stateDir, SESSION, ALLOW, BINARY);

  assert.equal(again, path);
  assert.equal(readFileSync(path, "utf8"), first);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

void test("RT-03: the deny-all policy holds exactly the documented top-level keys and no secret, environment, or endpoint", () => {
  const document = buildPolicyDocument(DENY, BINARY);
  assert.deepEqual(Object.keys(document).sort(), [
    "filesystem_policy",
    "landlock",
    "network_policies",
    "process",
    "version",
  ]);
  assert.doesNotMatch(JSON.stringify(document), /PATH|HOME|TOKEN|SECRET|PASSWORD|CREDENTIAL|endpoint|binaries/i);
});

void test("RT-03: an invalid session id or a relative state directory is refused with SCHEMA_INVALID and no runtime directory is created", (t) => {
  const stateDir = stateDirFor(t);
  assert.throws(
    () => writePolicyDocument(stateDir, "../escape", DENY, BINARY),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.throws(
    () => writePolicyDocument("relative/state", SESSION, DENY, BINARY),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(existsSync(join(stateDir, "runtime")), false);
});
