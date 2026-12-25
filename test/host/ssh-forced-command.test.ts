// ssh-forced-command planner (Phase 88): the one authorized_keys line Realm owns for a host
// key: appended when absent, refused when a foreign line binds the same key, updated in
// place when Realm owns it, and removed alone on uninstall. Pure planning over PlanState;
// no file system is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { HostRefusal, ownedPart, planRecipe, sha256Text, type PlanState } from "../../src/host/recipe.js";
import type { InstallRecipe } from "../../src/host/types.js";

const SSH_RECIPE: InstallRecipe = {
  kind: "ssh-forced-command",
  file: "authorized_keys",
  homeRole: "mcp",
  command: "/usr/local/bin/realm",
  workspace: "/srv/ws",
  // The planner requires the resolved absolute agent (the installer resolves the
  // table's bare name through PATH before planning).
  agent: ["/opt/fake/bin/muse"],
  keyLine: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test",
};

const SSH_LINE =
  'command="/usr/local/bin/realm ssh-session --workspace /srv/ws -- /opt/fake/bin/muse",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test';

function planState(operation: PlanState["operation"], files: PlanState["files"], receipt: PlanState["receipt"] = []): PlanState {
  return { operation, files, dirs: new Set([""]), listings: new Map(), receipt, bundle: [] };
}

void test("ssh-forced-command appends one owned line and refuses a foreign same-key line", () => {
  const other = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 other@test\n";
  const plan = planRecipe(SSH_RECIPE, planState("install", new Map(Object.entries({ authorized_keys: other }))));
  const after = plan.changes[0]?.after;
  assert.equal(after, other + SSH_LINE + "\n");
  const entry = plan.entries[0];
  assert.ok(entry !== undefined);
  assert.equal(entry.kind, "ssh-forced-command");
  assert.equal(entry.ownedSha256, sha256Text(SSH_LINE));
  assert.equal(ownedPart(SSH_RECIPE, after).sha256, entry.ownedSha256);
  const foreign = other + "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test\n";
  assert.throws(
    () => planRecipe(SSH_RECIPE, planState("install", new Map(Object.entries({ authorized_keys: foreign })))),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
  );
});

void test("ssh-forced-command legacy uninstall resolves old authorized_keys under new .ssh/authorized_keys home", () => {
  const other = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 other@test\n";
  const installed = other + SSH_LINE + "\n";
  // Legacy receipt: old ".ssh" home + "authorized_keys"; new recipe file ".ssh/authorized_keys" under ".".
  // PlanState is built from the new home-relative paths (".ssh/authorized_keys").
  const legacyEntry = {
    path: "authorized_keys",
    kind: "ssh-forced-command" as const,
    beforeSha256: null,
    afterSha256: sha256Text(installed),
    ownedSha256: sha256Text(SSH_LINE),
    createdFile: false,
  };
  const migratedRecipe: InstallRecipe = { ...SSH_RECIPE, file: ".ssh/authorized_keys" };
  const plan = planRecipe(migratedRecipe, planState("uninstall", new Map(Object.entries({ ".ssh/authorized_keys": installed })), [legacyEntry]));
  assert.equal(plan.changes.find((change) => change.path === ".ssh/authorized_keys")?.after, other);
});

void test("ssh-forced-command updates its owned line in place and uninstall removes only it", () => {
  const other = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 other@test\n";
  const first = planRecipe(SSH_RECIPE, planState("install", new Map(Object.entries({ authorized_keys: other }))));
  const entry = first.entries[0];
  const installed = first.changes[0]?.after;
  assert.ok(entry !== undefined && installed !== null && installed !== undefined);
  const moved: InstallRecipe = { ...SSH_RECIPE, workspace: "/srv/ws2" };
  const second = planRecipe(moved, planState("install", new Map(Object.entries({ authorized_keys: installed })), [entry]));
  const updated = second.changes[0]?.after;
  assert.ok(updated !== null && updated !== undefined);
  assert.equal(updated.split("ssh-ed25519").length - 1, 1);
  assert.match(updated, /--workspace \/srv\/ws2 -- \/opt\/fake\/bin\/muse/);
  assert.equal(updated.includes("/srv/ws --"), false);
  assert.ok(updated.startsWith(other));
  const removed = planRecipe(SSH_RECIPE, planState("uninstall", new Map(Object.entries({ authorized_keys: installed })), [entry]));
  assert.equal(removed.changes[0]?.after, other);
});

void test("ssh-forced-command refuses any word the login shell would not read literally", () => {
  const bad: InstallRecipe[] = [
    { ...SSH_RECIPE, command: "realm" },
    { ...SSH_RECIPE, workspace: "/srv/R&D" },
    { ...SSH_RECIPE, workspace: "/srv/$HOME" },
    { ...SSH_RECIPE, agent: ["/opt/fake/bin/muse", "a;b"] },
    { ...SSH_RECIPE, agent: ["/opt/fake/bin/muse", "$(x)"] },
  ];
  for (const recipe of bad) {
    assert.throws(
      () => planRecipe(recipe, planState("install", new Map([["authorized_keys", null]]))),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      JSON.stringify(recipe),
    );
  }
});
