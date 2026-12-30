// The Muse SSH recipe (Phase 88, HITL 2026-12-10; session-wide lane): a purpose-built suite for the
// ssh-forced-command kind (there is no shared defineHost...Suite for it). The row owns one authorized_keys
// line under the `.ssh` home (role "mcp", so `.ssh` is never a detection home): sshd runs
// `realm ssh-session --workspace <folder> -- muse` for the Muse key only. Config-only and unproven: no live
// Muse over SSH run is claimed here; in-memory plans only and no Muse binary runs, so the suite proves
// Realm's recipe behaviour against the row, nothing about the SSH profile itself.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createHostAdapter, type HostAdapterDeps, type RecipeHostAdapter } from "../../src/host/adapter.js";
import { defaultManifestFor } from "../../src/host/manifest.js";
import { canonicalJson, HostRefusal, ownedPart, planRecipe, sha256Text, type PlanState } from "../../src/host/recipe.js";
import { readReceipt, writeReceipt } from "../../src/host/receipt.js";
import { HOST_RUNTIMES } from "../../src/host/runtimes.js";
import type { InstallRecipe } from "../../src/host/types.js";
import { captureLog, makeFixtureHost, type FixtureHost } from "../support/fixture-host.js";

const WORKSPACE = "/srv/ws";
const KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test";
// The resolved absolute agent the installer threads into the recipe (the table's bare
// "muse" resolves through PATH at install time; planning a bare agent refuses).
const AGENT = "/opt/fake/bin/muse";
const REALM = "/opt/fake/bin/realm";
function sshLine(agent: string, realm: string = REALM): string {
  return `command="${realm} ssh-session --workspace /srv/ws -- ${agent}",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test`;
}
const SSH_LINE = sshLine(AGENT);
const SSH_FILE = ".ssh/authorized_keys";
const SETTINGS_FILE = ".config/muse/settings.json";
const NEIGHBOR_LINE = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 other@test\n";

// The row recipe completed with the per-deployment values the table carries empty (see
// src/host/runtimes.ts for how an install supplies them).
function completedRecipe(): Extract<InstallRecipe, { kind: "ssh-forced-command" }> {
  const recipe = HOST_RUNTIMES["muse-ssh"].recipe;
  assert.ok(recipe !== null && recipe.kind === "ssh-forced-command");
  return { ...recipe, command: REALM, workspace: WORKSPACE, keyLine: KEY_LINE, agent: [AGENT] };
}

function planState(operation: PlanState["operation"], files: PlanState["files"], receipt: PlanState["receipt"] = []): PlanState {
  return { operation, files, dirs: new Set([""]), listings: new Map(), receipt, bundle: [] };
}

const MUSE_SSH_VALUE = { type: "stdio", command: "realm", args: ["mcp", "--host", "muse-ssh"], required: true };
const MUSE_CODE_VALUE = { type: "stdio", command: "realm", args: ["mcp", "--host", "muse-code"], required: true };

function settingsContent(realm: unknown): string {
  return `${JSON.stringify({ schema_version: 1, mcpServers: { realm } }, null, 2)}\n`;
}

// The receipt an earlier release left: the forced line's entry plus the settings companion's.
function legacyEntries(settings: string, replacedMuseCode = false): PlanState["receipt"] {
  return [
    { path: SSH_FILE, kind: "ssh-forced-command", beforeSha256: null, afterSha256: sha256Text(SSH_LINE + "\n"), ownedSha256: sha256Text(SSH_LINE) },
    {
      path: SETTINGS_FILE,
      kind: "ssh-forced-command",
      beforeSha256: null,
      afterSha256: sha256Text(settings),
      ownedSha256: sha256Text(canonicalJson(MUSE_SSH_VALUE)),
      ...(replacedMuseCode ? { settingsSupersede: { priorOwner: "muse-code", priorHostArg: "muse-code" } } : {}),
    },
  ];
}

void test("HOSTID-01 muse-ssh: the row is the ssh-forced-command shape at tier config-only, with the .config/muse and .ssh homes", () => {
  const row = HOST_RUNTIMES["muse-ssh"];
  assert.equal(row.flag, "--muse-ssh");
  assert.equal(row.displayName, "Muse (SSH)");
  assert.equal(row.tier, "config-only");
  assert.equal(row.integration, "mcp-config");
  assert.deepEqual(row.homes, [
    { rel: ".config/muse", role: "config" },
    { rel: ".", role: "mcp" },
  ]);
  assert.deepEqual(row.envBase, { name: "XDG_CONFIG_HOME", sub: "muse" });
  assert.equal(row.envOverride, null);
  assert.deepEqual([...row.binaries], ["muse"]);
  const recipe = row.recipe;
  assert.ok(recipe !== null && recipe.kind === "ssh-forced-command");
  assert.equal(recipe.file, ".ssh/authorized_keys");
  assert.equal(recipe.homeRole, "mcp");
  assert.deepEqual([...recipe.agent], ["muse"]);
  // Nothing is written into the account's Muse settings; the retired entry is only removed.
  assert.equal(recipe.retiredSettings?.file, SETTINGS_FILE);
  // The workspace folder and the Muse public key are per-deployment values the table carries empty:
  // planning directly from the row refuses them (SCHEMA_INVALID) rather than write a wrong line.
  assert.throws(
    () => planRecipe(recipe, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]]))),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("HOSTID-01 muse-ssh: a completed recipe appends its one owned line, records hashes only, and uninstall removes only it", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(recipe, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]])));
  const after = plan.changes[0]?.after;
  assert.equal(after, NEIGHBOR_LINE + SSH_LINE + "\n");
  assert.ok(typeof after === "string");
  const entry = plan.entries[0];
  assert.ok(entry !== undefined);
  assert.equal(entry.kind, "ssh-forced-command");
  assert.equal(entry.path, SSH_FILE);
  assert.equal(entry.ownedSha256, sha256Text(SSH_LINE));
  // The receipt records the resolved absolute agent the forced line execs.
  assert.equal(entry.agent, AGENT);
  assert.equal(ownedPart(recipe, after).sha256, entry.ownedSha256);
  // The receipt entry carries paths and hashes only: neither the key line, the rendered line nor the
  // workspace folder is in it.
  const entryText = JSON.stringify(entry);
  assert.equal(entryText.includes(KEY_LINE), false);
  assert.equal(entryText.includes(SSH_LINE), false);
  assert.equal(entryText.includes(WORKSPACE), false);

  // The forced line is the only thing written.
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.entries.length, 1);

  const removed = planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, after]]), plan.entries));
  assert.equal(removed.changes.find((change) => change.path === SSH_FILE)?.after, NEIGHBOR_LINE);
});

void test("HOSTID-01 muse-ssh: a completed recipe refuses a foreign line for the same key", () => {
  const recipe = completedRecipe();
  const foreign = NEIGHBOR_LINE + KEY_LINE + "\n";
  assert.throws(
    () => planRecipe(recipe, planState("install", new Map([[SSH_FILE, foreign]]))),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
  );
});

void test("HOSTID-01 muse-ssh: a key already authorised with options or other spacing is foreign content, never shadowed", () => {
  const recipe = completedRecipe();
  const variants = [
    `restrict ${KEY_LINE}`,
    `command="/bin/bash" ${KEY_LINE}`,
    `command="x y" ${KEY_LINE}`,
    `no-pty,no-port-forwarding ${KEY_LINE}`,
    `  ${KEY_LINE}`,
    KEY_LINE.replace(" ", "\t"),
  ];
  for (const variant of variants) {
    assert.throws(
      () => planRecipe(recipe, planState("install", new Map([[SSH_FILE, `${NEIGHBOR_LINE}${variant}\n`]]))),
      (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
      JSON.stringify(variant),
    );
  }
  // A commented-out copy authorises nothing.
  const plan = planRecipe(recipe, planState("install", new Map([[SSH_FILE, `# ${KEY_LINE}\n`]])));
  assert.equal(plan.changes[0]?.after, `# ${KEY_LINE}\n${SSH_LINE}\n`);
});

void test("HOSTID-01 muse-ssh: installing another key replaces the owned line, so uninstall leaves no forced line", () => {
  const first = completedRecipe();
  const installed = planRecipe(first, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]])));
  const before = installed.changes[0]?.after;
  assert.ok(typeof before === "string");
  const second = { ...first, keyLine: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIrotated muse@test" };
  const rotated = planRecipe(second, planState("install", new Map([[SSH_FILE, before]]), installed.entries));
  const after = rotated.changes[0]?.after;
  assert.equal(after, NEIGHBOR_LINE + SSH_LINE.replace(KEY_LINE, second.keyLine) + "\n");
  assert.ok(typeof after === "string");
  const removed = planRecipe(second, planState("uninstall", new Map([[SSH_FILE, after]]), rotated.entries));
  assert.equal(removed.changes[0]?.after, NEIGHBOR_LINE);
});

void test("HOSTID-01 muse-ssh: uninstall keeps the separator when a line was appended after the owned one", () => {
  const recipe = completedRecipe();
  const unterminated = NEIGHBOR_LINE.trimEnd();
  const installed = planRecipe(recipe, planState("install", new Map([[SSH_FILE, unterminated]])));
  const after = installed.changes[0]?.after;
  assert.ok(typeof after === "string");
  const later = "ssh-ed25519 AAAAnewkey new@host\n";
  const removed = planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, after + later]]), installed.entries));
  assert.equal(removed.changes[0]?.after, `${unterminated}\n${later}`);
  // Nothing appended: the original bytes come back.
  const restored = planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, after]]), installed.entries));
  assert.equal(restored.changes[0]?.after, unterminated);
});

void test("HOSTID-01 muse-ssh: reinstall and uninstall take a retired settings entry back out", () => {
  const recipe = completedRecipe();
  const stripped = { command: "realm", args: ["mcp", "--host", "muse-ssh"] };
  for (const value of [MUSE_SSH_VALUE, stripped]) {
    for (const operation of ["install", "uninstall"] as const) {
      const settings = settingsContent(value);
      const files = new Map([[SSH_FILE, SSH_LINE + "\n"], [SETTINGS_FILE, settings]]);
      const plan = planRecipe(recipe, planState(operation, files, legacyEntries(settings)));
      const after = plan.changes.find((change) => change.path === SETTINGS_FILE)?.after;
      assert.ok(typeof after === "string");
      assert.equal(after.includes('"realm"'), false);
      assert.deepEqual(plan.entries.map((entry) => entry.path), operation === "install" ? [SSH_FILE] : []);
    }
  }
  // Where the companion had replaced the muse-code entry, that entry comes back.
  const settings = settingsContent(MUSE_SSH_VALUE);
  const files = new Map([[SSH_FILE, SSH_LINE + "\n"], [SETTINGS_FILE, settings]]);
  const restored = planRecipe(recipe, planState("install", files, legacyEntries(settings, true)));
  const after = restored.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  assert.ok(typeof after === "string");
  assert.deepEqual((JSON.parse(after) as { mcpServers: { realm: unknown } }).mcpServers.realm, MUSE_CODE_VALUE);
  // An entry someone else edited is drifted, never silently removed.
  const edited = settingsContent({ ...MUSE_SSH_VALUE, extra: true });
  assert.throws(
    () => planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, SSH_LINE + "\n"], [SETTINGS_FILE, edited]]), legacyEntries(settings))),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "drifted",
  );
});

void test("HOSTID-01 muse-ssh: uninstall with a renamed forced path is drifted, never a silent no-op", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(recipe, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]])));
  const sshAfter = plan.changes.find((change) => change.path === SSH_FILE)?.after;
  assert.ok(typeof sshAfter === "string");
  const renamedForced = { ...recipe, file: ".ssh/authorized_keys-renamed" };
  assert.throws(
    () => planRecipe(renamedForced, planState("uninstall", new Map([[SSH_FILE, sshAfter]]), plan.entries)),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "drifted",
  );
});

void test("HOSTID-01 muse-ssh: a legacy authorized_keys entry uninstalls the forced line and touches no settings", () => {
  const recipe = completedRecipe();
  const installed = NEIGHBOR_LINE + SSH_LINE + "\n";
  const legacyEntry = {
    path: "authorized_keys",
    kind: "ssh-forced-command" as const,
    beforeSha256: null,
    afterSha256: sha256Text(installed),
    ownedSha256: sha256Text(SSH_LINE),
    createdFile: false,
  };
  const plan = planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, installed]]), [legacyEntry]));
  assert.equal(plan.changes.find((change) => change.path === SSH_FILE)?.after, NEIGHBOR_LINE);
  assert.equal(plan.changes.find((change) => change.path === SETTINGS_FILE), undefined);
});

// ---- status against the unmodified table recipe --------------------------------------
//
// Status builds its adapter from the runtime table, whose muse-ssh recipe carries the empty
// workspace/keyLine placeholders: the per-deployment values exist only in the receipt (as the
// owned line's hash) and in the installed authorized_keys line itself. Status must therefore
// verify the ssh entry by the receipt's ownedSha256, never by re-rendering the table recipe
// (rendering the placeholders throws SCHEMA_INVALID, which used to surface as "unreadable").

const PLAIN_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIplain plain@test\n";

// A fixture realm CLI beside the fixture muse on the install env's PATH.
function fixtureRealm(agentBin: string): string {
  const realmPath = join(agentBin, "realm");
  writeFileSync(realmPath, "#!/bin/sh\nexit 0\n");
  chmodSync(realmPath, 0o755);
  return realmPath;
}

async function installedSshAdapter(
  t: TestContext,
): Promise<{ host: FixtureHost; adapter: RecipeHostAdapter; file: string }> {
  const host = makeFixtureHost(t);
  const log = captureLog();
  let counter = 0;
  const deps: HostAdapterDeps = {
    stateDir: host.stateDir,
    adaptersDir: host.adaptersDir,
    logger: log.logger,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    newCorrelationId: () => {
      counter += 1;
      return `corr-${String(counter)}`;
    },
    readTimeoutMs: 2000,
  };
  // The adapter under test is built from the UNMODIFIED table entry (placeholder recipe).
  const adapter = createHostAdapter(HOST_RUNTIMES["muse-ssh"], defaultManifestFor("muse-ssh", "1.2.3"), deps);
  mkdirSync(join(host.home, ".config", "muse"), { recursive: true });
  mkdirSync(join(host.home, ".ssh"), { recursive: true });
  const file = join(host.home, ".ssh", "authorized_keys");
  writeFileSync(file, NEIGHBOR_LINE + PLAIN_LINE);
  // The install resolves the table's bare agent name through PATH: a fixture muse
  // executable stands on the install env's pathDirs.
  const agentBin = join(host.home, "bin");
  mkdirSync(agentBin, { recursive: true });
  const agentPath = join(agentBin, "muse");
  writeFileSync(agentPath, "#!/bin/sh\nexit 0\n");
  chmodSync(agentPath, 0o755);
  const realmPath = fixtureRealm(agentBin);
  const installed = await adapter.install({ ...host.env, pathDirs: [agentBin] }, { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE });
  assert.equal(installed.status, "installed");
  const content = readFileSync(file, "utf8");
  assert.ok(content.includes(sshLine(agentPath, realmPath)), "the rendered forced line (resolved absolute realm and agent) was installed alongside the plain lines");
  assert.ok(content.startsWith(NEIGHBOR_LINE + PLAIN_LINE), "the pre-existing plain lines are untouched");
  // Local Muse runs read this file: the install leaves it alone.
  assert.equal(existsSync(join(host.home, ".config", "muse", "settings.json")), false);
  return { host, adapter, file };
}

void test("muse-ssh status: an intact install verifies ok against the placeholder table recipe", async (t) => {
  const { host, adapter } = await installedSshAdapter(t);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "installed");
  assert.deepEqual(found.entries, [{ path: SSH_FILE, state: "ok" }]);
});

void test("muse-ssh status: one tampered character in the forced line is drifted, not unreadable", async (t) => {
  const { host, adapter, file } = await installedSshAdapter(t);
  const tampered = readFileSync(file, "utf8").replace("/srv/ws", "/srv/wx");
  assert.notEqual(tampered, readFileSync(file, "utf8"));
  writeFileSync(file, tampered);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "drifted");
  assert.deepEqual(found.entries, [{ path: SSH_FILE, state: "drifted" }]);
});

void test("muse-ssh status: the forced line removed, plain lines left, is drifted, not unreadable", async (t) => {
  const { host, adapter, file } = await installedSshAdapter(t);
  writeFileSync(file, NEIGHBOR_LINE + PLAIN_LINE);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "drifted");
  assert.deepEqual(found.entries, [{ path: SSH_FILE, state: "drifted" }]);
});

// ---- legacy-home and retired settings (adapter, real receipts) ----------------------

function sshAdapterRig(
  t: TestContext,
  stageHook?: HostAdapterDeps["stageHook"],
): { host: FixtureHost; adapter: RecipeHostAdapter; agentPath: string; agentBin: string } {
  const host = makeFixtureHost(t);
  const log = captureLog();
  let counter = 0;
  const deps: HostAdapterDeps = {
    stateDir: host.stateDir,
    adaptersDir: host.adaptersDir,
    logger: log.logger,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    newCorrelationId: () => {
      counter += 1;
      return `corr-${String(counter)}`;
    },
    readTimeoutMs: 2000,
    ...(stageHook === undefined ? {} : { stageHook }),
  };
  const adapter = createHostAdapter(HOST_RUNTIMES["muse-ssh"], defaultManifestFor("muse-ssh", "1.2.3"), deps);
  mkdirSync(join(host.home, ".config", "muse"), { recursive: true });
  mkdirSync(join(host.home, ".ssh"), { recursive: true });
  const agentBin = join(host.home, "bin");
  mkdirSync(agentBin, { recursive: true });
  const agentPath = join(agentBin, "muse");
  writeFileSync(agentPath, "#!/bin/sh\nexit 0\n");
  chmodSync(agentPath, 0o755);
  fixtureRealm(agentBin);
  return { host, adapter, agentPath, agentBin };
}

void test("muse-ssh legacy home: a same-file legacy receipt supersedes and records the new home", async (t) => {
  const { host, adapter, agentPath, agentBin } = sshAdapterRig(t);
  const line = sshLine(agentPath);
  const content = NEIGHBOR_LINE + line + "\n";
  writeFileSync(join(host.home, ".ssh", "authorized_keys"), content);
  writeReceipt(host.stateDir, {
    schemaVersion: 1,
    hostId: "muse-ssh",
    recipeKind: "ssh-forced-command",
    state: "installed",
    configHome: join(host.home, ".ssh"),
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [
      {
        path: "authorized_keys",
        kind: "ssh-forced-command",
        beforeSha256: sha256Text(NEIGHBOR_LINE),
        afterSha256: sha256Text(content),
        ownedSha256: sha256Text(line),
        agent: agentPath,
      },
    ],
  });
  const installed = await adapter.install({ ...host.env, pathDirs: [agentBin] }, { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE });
  assert.equal(installed.status, "installed");
  const receipt = await readReceipt(host.stateDir, "muse-ssh");
  assert.ok(receipt !== null);
  assert.equal(receipt.receipt.configHome, host.home);
  const forcedEntry = receipt.receipt.entries.find((entry) => entry.kind === "ssh-forced-command" && entry.path === SSH_FILE);
  assert.ok(forcedEntry !== undefined);
  assert.deepEqual(forcedEntry.supersedeRecord, {
    priorConfigHome: join(host.home, ".ssh"),
    priorEntryAbsPath: join(host.home, ".ssh", "authorized_keys"),
    newHome: host.home,
  });
});

void test("muse-ssh legacy home: a different-file or content-drifted legacy receipt stays drifted", async (t) => {
  for (const variant of ["different-file", "content-drift"] as const) {
    const { host, adapter, agentPath, agentBin } = sshAdapterRig(t);
    const line = sshLine(agentPath);
    const content = variant === "content-drift" ? NEIGHBOR_LINE + line.replace("/srv/ws", "/srv/wx") + "\n" : NEIGHBOR_LINE + line + "\n";
    writeFileSync(join(host.home, ".ssh", "authorized_keys"), content);
    writeReceipt(host.stateDir, {
      schemaVersion: 1,
      hostId: "muse-ssh",
      recipeKind: "ssh-forced-command",
      state: "installed",
      configHome: variant === "different-file" ? join(host.home, "other") : join(host.home, ".ssh"),
      createdAt: "2026-01-01T00:00:00.000Z",
      entries: [
        {
          path: "authorized_keys",
          kind: "ssh-forced-command",
          beforeSha256: sha256Text(NEIGHBOR_LINE),
          afterSha256: sha256Text(content),
          ownedSha256: sha256Text(line),
          agent: agentPath,
        },
      ],
    });
    await assert.rejects(
      adapter.install({ ...host.env, pathDirs: [agentBin] }, { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE }),
      (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
      variant,
    );
    const receipt = await readReceipt(host.stateDir, "muse-ssh");
    assert.equal(receipt?.receipt.configHome, variant === "different-file" ? join(host.home, "other") : join(host.home, ".ssh"), variant);
  }
});

void test("muse-ssh: an upgrade that crashed before removing the retired settings entry removes it on the next install", async (t) => {
  let crash = true;
  const { host, adapter, agentBin } = sshAdapterRig(t, (stage, path) => {
    if (crash && stage === "after-change" && path === SSH_FILE) {
      crash = false;
      throw new Error("simulated crash");
    }
  });
  const settingsPath = join(host.home, ".config", "muse", "settings.json");
  const settings = settingsContent(MUSE_SSH_VALUE);
  writeFileSync(settingsPath, settings);
  writeFileSync(join(host.home, ".ssh", "authorized_keys"), SSH_LINE + "\n");
  writeReceipt(host.stateDir, {
    schemaVersion: 1,
    hostId: "muse-ssh",
    recipeKind: "ssh-forced-command",
    state: "installed",
    configHome: host.home,
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [...legacyEntries(settings)],
  });
  const env = { ...host.env, pathDirs: [agentBin] };
  const options = { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE };
  await assert.rejects(adapter.install(env, options));
  assert.equal(readFileSync(settingsPath, "utf8"), settings, "the crash left the retired entry");
  assert.equal((await adapter.install(env, options)).status, "installed");
  assert.equal(readFileSync(settingsPath, "utf8").includes('"realm"'), false);
  const receipt = await readReceipt(host.stateDir, "muse-ssh");
  assert.equal(receipt?.receipt.state, "installed");
  assert.deepEqual(receipt.receipt.entries.map((entry) => entry.path), [SSH_FILE]);
});

void test("muse-ssh reinstall restores the muse-code entry an earlier release had replaced", async (t) => {
  const { host, adapter, agentBin } = sshAdapterRig(t);
  const settingsPath = join(host.home, ".config", "muse", "settings.json");
  const settings = settingsContent(MUSE_SSH_VALUE);
  writeFileSync(settingsPath, settings);
  writeFileSync(join(host.home, ".ssh", "authorized_keys"), SSH_LINE + "\n");
  writeReceipt(host.stateDir, {
    schemaVersion: 1,
    hostId: "muse-ssh",
    recipeKind: "ssh-forced-command",
    state: "installed",
    configHome: host.home,
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [...legacyEntries(settings, true)],
  });
  const installed = await adapter.install({ ...host.env, pathDirs: [agentBin] }, { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE });
  assert.equal(installed.status, "installed");
  const after = JSON.parse(readFileSync(settingsPath, "utf8")) as { mcpServers: { realm: unknown } };
  assert.deepEqual(after.mcpServers.realm, MUSE_CODE_VALUE);
  const receipt = await readReceipt(host.stateDir, "muse-ssh");
  assert.deepEqual(receipt?.receipt.entries.map((entry) => entry.path), [SSH_FILE]);
});
