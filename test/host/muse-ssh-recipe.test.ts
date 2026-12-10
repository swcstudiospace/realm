// The Muse SSH recipe (Phase 88, HITL 2026-12-10) on fixture hosts built from the real table row: `mcpServers.realm` in
// <XDG_CONFIG_HOME or ~/.config>/muse/settings.json, written with `required: true`, the seed `schema_version: 1` only into a
// file Realm creates and a refusal while the rival `mcp_servers` spelling is present — the muse-code row shape, cloned for the
// muse.ai SSH profile. Config-only and unproven: no live Muse over SSH run is claimed here; temporary directories only and no
// Muse binary runs, so the suite proves Realm's recipe behaviour against the row, nothing about the SSH profile itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { HOST_RUNTIMES } from "../../src/host/runtimes.js";
import { defineHostRecipeSuite, type JsonFormat, type JsonSuiteDescriptor } from "../support/host-recipe-suite.js";

// The fixture format mirrors the muse-code suite's: sorted keys, two-space indent and no trailing newline.
const MUSE_SSH_FORMAT: JsonFormat = { indent: "  ", eol: "\n", trailing: false };

const SEED_DOC = {
  schema_version: 1,
  mcpServers: { other: { type: "stdio", command: "other", args: ["--x"] } },
};

const DESCRIPTOR: JsonSuiteDescriptor = {
  id: "muse-ssh",
  req: "HOSTID-01",
  file: "settings.json",
  installHomeRel: ".config/muse",
  detectHomeRel: ".config/muse",
  binary: "muse",
  // XDG_CONFIG_HOME is a base: the home is <base>/muse.
  override: { variable: "XDG_CONFIG_HOME", homeOf: (value) => join(value, "muse") },
  parentKey: "mcpServers",
  entry: { type: "stdio", command: "realm", args: ["mcp", "--host", "muse-ssh"], required: true },
  seedDoc: SEED_DOC,
  seedFormat: MUSE_SSH_FORMAT,
  createdSeed: { schema_version: 1 },
  rival: "mcp_servers",
};

defineHostRecipeSuite(DESCRIPTOR);

void test("HOSTID-01 muse-ssh: the row is the muse-code row shape at tier config-only, with the seed and the rival key", () => {
  const row = HOST_RUNTIMES["muse-ssh"];
  assert.equal(row.flag, "--muse-ssh");
  assert.equal(row.displayName, "Muse (SSH)");
  assert.equal(row.tier, "config-only");
  assert.equal(row.integration, "mcp-config");
  assert.deepEqual(row.homes, [{ rel: ".config/muse", role: "config" }]);
  assert.deepEqual(row.envBase, { name: "XDG_CONFIG_HOME", sub: "muse" });
  assert.equal(row.envOverride, null);
  assert.deepEqual([...row.binaries], ["muse"]);
  const recipe = row.recipe;
  assert.ok(recipe !== null && recipe.kind === "json-merge");
  assert.equal(recipe.file, "settings.json");
  assert.deepEqual([...recipe.keyPath], ["mcpServers", "realm"]);
  assert.deepEqual(recipe.value, DESCRIPTOR.entry);
  assert.deepEqual(recipe.seed, { schema_version: 1 });
  assert.deepEqual(recipe.refuseIfPresent, ["mcp_servers"]);
});
