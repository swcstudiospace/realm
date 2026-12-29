// Directory grants in the sandbox (Realm for AI Surfaces): the binding derives every
// grant mount from the grant record — destination a pure function of the record, so a
// create and both verifiers agree by construction — the spec validator refuses a grant
// source that breaks the host-path rules, the policy document lists each destination at
// its scope with its shape unchanged, and a revoked grant's leftover mount reads as
// drift to the verifier.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirectoryGrant } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { grantDestinationOf, sandboxBindingOf, type SandboxGrantMount, type SandboxRoots } from "../../src/runtime/driver/sandbox-binding.js";
import { assertGrantSourcesClear } from "../../src/runtime/driver/lifecycle-guards.js";
import { HARDENING_PROFILE, verifyInspect, type HardeningBinding } from "../../src/runtime/hardening.js";
import { validateContainerSpec, type ContainerSpec } from "../../src/runtime/libpod-client.js";
import { buildPolicyDocument, policyDocumentChanged, realmSandboxName, writePolicyDocument } from "../../src/runtime/openshell.js";

const NAME = realmSandboxName("sess-01");
const ROOTS: SandboxRoots = {
  workspaceRoot: "/home/alice/projects/alpha",
  stateRoot: "/state",
  secretRoot: "/secrets",
};

function grant(partial: Partial<DirectoryGrant> = {}): DirectoryGrant {
  return {
    id: "dg-0123456789ab",
    sessionId: "p0123456789ab",
    path: "/home/alice/projects/beta",
    dev: 1,
    ino: 2,
    scope: "read-only",
    lifetime: { kind: "session", expiresAt: Date.now() + 3_600_000 },
    grantorUid: 1000,
    reason: "r",
    createdAt: 1,
    state: "active",
    ...partial,
  };
}

function mount(partial: Partial<SandboxGrantMount> = {}): SandboxGrantMount {
  return {
    grantId: "dg-0123456789ab",
    source: "/srv/other",
    destination: "/grants/other-dg-01234",
    scope: "read-only",
    ...partial,
  };
}

void test("the destination is a pure function of the record: sanitised basename plus the grant id's head", () => {
  assert.equal(grantDestinationOf(grant()), "/grants/beta-dg-01234");
  assert.equal(grantDestinationOf(grant({ path: "/srv/my repo" })), "/grants/my-repo-dg-01234");
  const a = grantDestinationOf(grant({ id: "dg-aaaaaaaaaaaa", path: "/x/same" }));
  const b = grantDestinationOf(grant({ id: "dg-bbbbbbbbbbbb", path: "/y/same" }));
  assert.notEqual(a, b, "two grants of same-named directories never share a destination");
});

void test("the binding carries the grants beside the three fixed paths, and the default stays empty", () => {
  const plain = sandboxBindingOf(ROOTS, NAME);
  assert.deepEqual(plain.grants, []);
  const granted = sandboxBindingOf(ROOTS, NAME, [grant(), grant({ id: "dg-fedcba987654", path: "/srv/gamma", scope: "read-write" })]);
  assert.deepEqual(granted.grants, [
    { grantId: "dg-0123456789ab", source: "/home/alice/projects/beta", destination: "/grants/beta-dg-01234", scope: "read-only" },
    { grantId: "dg-fedcba987654", source: "/srv/gamma", destination: "/grants/gamma-dg-fedcb", scope: "read-write" },
  ]);
  assert.equal(granted.workspaceRoot, ROOTS.workspaceRoot);
});

function specFor(grantMounts: readonly SandboxGrantMount[]): ContainerSpec {
  const binding = sandboxBindingOf(ROOTS, NAME);
  return {
    sandboxName: NAME,
    image: `img@sha256:${"a".repeat(64)}`,
    workspaceDir: binding.workspaceRoot,
    stateDir: binding.stateDir,
    channelDir: binding.channelDir,
    grantMounts,
  };
}

function schemaRefused(run: () => void, label: string): void {
  assert.throws(
    run,
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    label,
  );
}

void test("the spec validator accepts a grant mount and refuses a source that breaks the host-path rules", () => {
  validateContainerSpec(specFor([mount()]));
  for (const source of ["relative", "/srv/podman.sock/dir", "/srv/x\0y"]) {
    schemaRefused(() => { validateContainerSpec(specFor([mount({ source })])); }, source);
  }
  schemaRefused(
    () => { validateContainerSpec(specFor([mount(), mount({ grantId: "dg-fedcba987654", source: "/srv/b" })])); },
    "two grants at one destination are refused",
  );
  schemaRefused(
    () => { validateContainerSpec(specFor([mount({ destination: "/workspace" })])); },
    "a grant destination colliding with a fixed mount is refused",
  );
  schemaRefused(
    () => { validateContainerSpec(specFor([mount({ scope: "write" as never })])); },
    "a scope outside the grant pair is refused",
  );
});

void test("the policy document lists each grant destination at its scope, and its shape is unchanged", () => {
  const binding = sandboxBindingOf(ROOTS, NAME, [grant(), grant({ id: "dg-fedcba987654", path: "/srv/gamma", scope: "read-write" })]);
  const document = buildPolicyDocument([], "/usr/bin/agent", binding.grants);
  assert.equal(document.version, 1);
  assert.deepEqual(Object.keys(document).sort(), ["filesystem_policy", "landlock", "network_policies", "process", "version"]);
  assert.ok(document.filesystem_policy.read_only.includes("/grants/beta-dg-01234"));
  assert.ok(document.filesystem_policy.read_write.includes("/grants/gamma-dg-fedcb"));
  assert.equal(document.filesystem_policy.read_write.includes("/grants/beta-dg-01234"), false);
  const plain = buildPolicyDocument([], "/usr/bin/agent");
  assert.deepEqual(
    document.filesystem_policy.read_only.filter((path) => !path.startsWith("/grants/")),
    plain.filesystem_policy.read_only,
    "without the grant entries the read-only list is exactly the pre-grant list",
  );
  assert.deepEqual(
    document.filesystem_policy.read_write.filter((path) => !path.startsWith("/grants/")),
    plain.filesystem_policy.read_write,
  );
});

void test("the verifier accepts the granted sandbox and reads a revoked grant's leftover mount as drift", () => {
  const binding = sandboxBindingOf(ROOTS, NAME, [grant()]);
  const hardening: HardeningBinding = {
    image: `img@sha256:${"a".repeat(64)}`,
    rootless: true,
    workspaceRoot: binding.workspaceRoot,
    stateDir: binding.stateDir,
    channelDir: binding.channelDir,
    sessionId: "sess-01",
    grants: binding.grants,
  };
  const mounts = [
    { Type: "bind", Source: binding.workspaceRoot, Destination: "/workspace", RW: true },
    { Type: "bind", Source: binding.stateDir, Destination: "/realm-state", RW: false },
    { Type: "bind", Source: binding.channelDir, Destination: HARDENING_PROFILE.channelDestination, RW: true },
    { Type: "volume", Name: "scratch-vol", Destination: HARDENING_PROFILE.scratchDestination, RW: true },
    { Type: "bind", Source: "/home/alice/projects/beta", Destination: "/grants/beta-dg-01234", RW: false },
  ];
  assert.equal(verifyInspect(hardening, { Mounts: mounts }).includes("mounts"), false, "the granted sandbox verifies");
  assert.ok(verifyInspect(hardening, { Mounts: mounts.slice(0, 4) }).includes("mounts"), "a binding grant with no mount fails");
  // After revocation the binding no longer carries the grant; the leftover mount is drift.
  const revoked: HardeningBinding = { ...hardening, grants: [] };
  assert.ok(verifyInspect(revoked, { Mounts: mounts }).includes("mounts"), "a revoked grant's mount is drift the lifecycle removes");
  const wrongScope = [...mounts.slice(0, 4), { Type: "bind", Source: "/home/alice/projects/beta", Destination: "/grants/beta-dg-01234", RW: true }];
  assert.ok(verifyInspect(hardening, { Mounts: wrongScope }).includes("mounts"), "a read-only grant mounted read-write fails");
});

void test("a grant source overlapping the state root, the state directory or the channel directory is refused at create", (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-grant-overlap-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const roots: SandboxRoots = {
    workspaceRoot: join(base, "ws"),
    stateRoot: join(base, "state"),
    secretRoot: join(base, "secrets"),
  };
  const other = join(base, "other");
  const binding = sandboxBindingOf(roots, NAME);
  for (const dir of [roots.workspaceRoot, roots.stateRoot, binding.stateDir, binding.channelDir, other]) {
    mkdirSync(dir, { recursive: true });
  }
  const spec = (source: string): ContainerSpec => ({ ...specFor([mount({ source })]), workspaceDir: binding.workspaceRoot, stateDir: binding.stateDir, channelDir: binding.channelDir });
  const refused = (source: string): void => {
    assert.throws(
      () => { assertGrantSourcesClear(spec(source), roots.stateRoot, binding); },
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      source,
    );
  };
  refused(roots.stateRoot);
  refused(binding.stateDir);
  refused(join(binding.channelDir, "sub"));
  assertGrantSourcesClear(spec(other), roots.stateRoot, binding);
});

void test("a sandbox's policy document is unchanged under its grants and changed once one is revoked", (t: TestContext) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-grant-policy-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const { grants } = sandboxBindingOf(ROOTS, NAME, [grant()]);
  writePolicyDocument(stateDir, "sess-01", [], "/usr/bin/agent", grants);
  assert.equal(policyDocumentChanged(stateDir, "sess-01", [], "/usr/bin/agent", grants), false);
  assert.equal(policyDocumentChanged(stateDir, "sess-01", [], "/usr/bin/agent"), true);
});
