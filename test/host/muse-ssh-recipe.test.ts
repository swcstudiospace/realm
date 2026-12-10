// The Muse SSH recipe (Phase 88, HITL 2026-12-10; session-wide lane): a purpose-built suite for the
// ssh-forced-command kind (there is no shared defineHost...Suite for it). The row owns one authorized_keys
// line under the `.ssh` home (role "mcp", so `.ssh` is never a detection home): sshd runs
// `realm ssh-session --workspace <folder> -- muse` for the Muse key only. Config-only and unproven: no live
// Muse over SSH run is claimed here; in-memory plans only and no Muse binary runs, so the suite proves
// Realm's recipe behaviour against the row, nothing about the SSH profile itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { HostRefusal, ownedPart, planRecipe, sha256Text, type PlanState } from "../../src/host/recipe.js";
import { HOST_RUNTIMES } from "../../src/host/runtimes.js";
import type { InstallRecipe } from "../../src/host/types.js";

const WORKSPACE = "/srv/ws";
const KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test";
const SSH_LINE =
  'command="realm ssh-session --workspace /srv/ws -- muse",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test';
const NEIGHBOR_LINE = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 other@test\n";

// The row recipe completed with the per-deployment values the table carries empty (see
// src/host/runtimes.ts for how an install supplies them).
function completedRecipe(): Extract<InstallRecipe, { kind: "ssh-forced-command" }> {
  const recipe = HOST_RUNTIMES["muse-ssh"].recipe;
  assert.ok(recipe !== null && recipe.kind === "ssh-forced-command");
  return { ...recipe, workspace: WORKSPACE, keyLine: KEY_LINE };
}

function planState(operation: PlanState["operation"], files: PlanState["files"], receipt: PlanState["receipt"] = []): PlanState {
  return { operation, files, dirs: new Set([""]), listings: new Map(), receipt, bundle: [] };
}

void test("HOSTID-01 muse-ssh: the row is the ssh-forced-command shape at tier config-only, with the .config/muse and .ssh homes", () => {
  const row = HOST_RUNTIMES["muse-ssh"];
  assert.equal(row.flag, "--muse-ssh");
  assert.equal(row.displayName, "Muse (SSH)");
  assert.equal(row.tier, "config-only");
  assert.equal(row.integration, "mcp-config");
  assert.deepEqual(row.homes, [
    { rel: ".config/muse", role: "config" },
    { rel: ".ssh", role: "mcp" },
  ]);
  assert.deepEqual(row.envBase, { name: "XDG_CONFIG_HOME", sub: "muse" });
  assert.equal(row.envOverride, null);
  assert.deepEqual([...row.binaries], ["muse"]);
  const recipe = row.recipe;
  assert.ok(recipe !== null && recipe.kind === "ssh-forced-command");
  assert.equal(recipe.file, "authorized_keys");
  assert.equal(recipe.homeRole, "mcp");
  assert.deepEqual([...recipe.agent], ["muse"]);
  // The workspace folder and the Muse public key are per-deployment values the table carries empty:
  // planning directly from the row refuses them (SCHEMA_INVALID) rather than write a wrong line.
  assert.throws(
    () => planRecipe(recipe, planState("install", new Map([["authorized_keys", NEIGHBOR_LINE]]))),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("HOSTID-01 muse-ssh: a completed recipe appends its one owned line, records hashes only, and uninstall removes only it", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(recipe, planState("install", new Map([["authorized_keys", NEIGHBOR_LINE]])));
  const after = plan.changes[0]?.after;
  assert.equal(after, NEIGHBOR_LINE + SSH_LINE + "\n");
  assert.ok(typeof after === "string");
  const entry = plan.entries[0];
  assert.ok(entry !== undefined);
  assert.equal(entry.kind, "ssh-forced-command");
  assert.equal(entry.path, "authorized_keys");
  assert.equal(entry.ownedSha256, sha256Text(SSH_LINE));
  assert.equal(ownedPart(recipe, after).sha256, entry.ownedSha256);
  // The receipt entry carries paths and hashes only: neither the key line, the rendered line nor the
  // workspace folder is in it.
  const entryText = JSON.stringify(entry);
  assert.equal(entryText.includes(KEY_LINE), false);
  assert.equal(entryText.includes(SSH_LINE), false);
  assert.equal(entryText.includes(WORKSPACE), false);

  const removed = planRecipe(recipe, planState("uninstall", new Map([["authorized_keys", after]]), [entry]));
  assert.equal(removed.changes[0]?.after, NEIGHBOR_LINE);
});

void test("HOSTID-01 muse-ssh: a completed recipe refuses a foreign line for the same key", () => {
  const recipe = completedRecipe();
  const foreign = NEIGHBOR_LINE + KEY_LINE + "\n";
  assert.throws(
    () => planRecipe(recipe, planState("install", new Map([["authorized_keys", foreign]]))),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
  );
});
