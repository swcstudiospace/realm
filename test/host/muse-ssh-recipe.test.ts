// The Muse SSH recipe (Phase 88, HITL 2026-12-10; session-wide lane): a purpose-built suite for the
// ssh-forced-command kind (there is no shared defineHost...Suite for it). The row owns one authorized_keys
// line under the `.ssh` home (role "mcp", so `.ssh` is never a detection home): sshd runs
// `realm ssh-session --workspace <folder> -- muse` for the Muse key only. Config-only and unproven: no live
// Muse over SSH run is claimed here; in-memory plans only and no Muse binary runs, so the suite proves
// Realm's recipe behaviour against the row, nothing about the SSH profile itself.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createHostAdapter, type HostAdapterDeps, type RecipeHostAdapter } from "../../src/host/adapter.js";
import { defaultManifestFor } from "../../src/host/manifest.js";
import { canonicalJson, HostRefusal, ownedPart, planRecipe, sha256Text, type PlanState } from "../../src/host/recipe.js";
import { readReceipt, writeReceipt, type Receipt } from "../../src/host/receipt.js";
import { HOST_RUNTIMES } from "../../src/host/runtimes.js";
import type { InstallRecipe } from "../../src/host/types.js";
import { captureLog, makeFixtureHost, type FixtureHost } from "../support/fixture-host.js";

const WORKSPACE = "/srv/ws";
const KEY_LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test";
// The resolved absolute agent the installer threads into the recipe (the table's bare
// "muse" resolves through PATH at install time; planning a bare agent refuses).
const AGENT = "/opt/fake/bin/muse";
function sshLine(agent: string): string {
  return `command="realm ssh-session --workspace /srv/ws -- ${agent}",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest muse@test`;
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
  return { ...recipe, workspace: WORKSPACE, keyLine: KEY_LINE, agent: [AGENT] };
}

function planState(
  operation: PlanState["operation"],
  files: PlanState["files"],
  receipt: PlanState["receipt"] = [],
  otherReceipts?: readonly Receipt[],
): PlanState {
  const withSettings = new Map(files);
  if (!withSettings.has(SETTINGS_FILE)) {
    withSettings.set(SETTINGS_FILE, null);
  }
  return {
    operation,
    files: withSettings,
    dirs: new Set([""]),
    listings: new Map(),
    receipt,
    bundle: [],
    ...(otherReceipts === undefined ? {} : { otherReceipts }),
  };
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
  // The settings companion: mcpServers.realm labelled --host muse-ssh, seeded like muse-code.
  assert.deepEqual(recipe.settings, {
    file: SETTINGS_FILE,
    keyPath: ["mcpServers", "realm"],
    value: { type: "stdio", command: "realm", args: ["mcp", "--host", "muse-ssh"], required: true },
    seed: { schema_version: 1 },
    refuseIfPresent: ["mcp_servers"],
  });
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

  // The settings companion is the second owned entry, labelled --host muse-ssh.
  const settingsEntry = plan.entries[1];
  assert.ok(settingsEntry !== undefined);
  assert.equal(settingsEntry.kind, "ssh-forced-command");
  assert.equal(settingsEntry.path, SETTINGS_FILE);
  const settingsAfter = plan.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  assert.ok(typeof settingsAfter === "string");
  const settingsDoc = JSON.parse(settingsAfter) as { mcpServers: { realm: { args: string[] } }; schema_version: number };
  assert.equal(settingsDoc.schema_version, 1);
  assert.deepEqual(settingsDoc.mcpServers.realm.args, ["mcp", "--host", "muse-ssh"]);
  assert.equal(ownedPart(recipe, settingsAfter, settingsEntry.ownedSha256).sha256, settingsEntry.ownedSha256);

  const removed = planRecipe(
    recipe,
    planState(
      "uninstall",
      new Map([
        [SSH_FILE, after],
        [SETTINGS_FILE, settingsAfter],
      ]),
      plan.entries,
    ),
  );
  assert.equal(removed.changes.find((change) => change.path === SSH_FILE)?.after, NEIGHBOR_LINE);
  // The settings file Realm created is removed whole once its only owned entry is gone.
  assert.equal(removed.changes.find((change) => change.path === SETTINGS_FILE)?.action, "remove");
});

void test("HOSTID-01 muse-ssh: a completed recipe refuses a foreign line for the same key", () => {
  const recipe = completedRecipe();
  const foreign = NEIGHBOR_LINE + KEY_LINE + "\n";
  assert.throws(
    () => planRecipe(recipe, planState("install", new Map([[SSH_FILE, foreign]]))),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
  );
});

void test("HOSTID-01 muse-ssh: uninstall with a renamed settings path is drifted, never a silent no-op", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(recipe, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]])));
  const settingsAfter = plan.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  const sshAfter = plan.changes.find((change) => change.path === SSH_FILE)?.after;
  assert.ok(typeof settingsAfter === "string" && typeof sshAfter === "string");
  const completedSettings = recipe.settings;
  assert.ok(completedSettings !== undefined);
  const renamed = { ...recipe, settings: { ...completedSettings, file: ".config/muse/settings-renamed.json" } };
  assert.throws(
    () =>
      planRecipe(
        renamed,
        planState(
          "uninstall",
          new Map([
            [SSH_FILE, sshAfter],
            [SETTINGS_FILE, settingsAfter],
          ]),
          plan.entries,
        ),
      ),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "drifted",
  );
  // A legacy receipt with no settings entry still uninstalls as a no-op for the companion.
  const forcedOnly = plan.entries.filter((entry) => entry.path === SSH_FILE);
  const legacy = planRecipe(recipe, planState("uninstall", new Map([[SSH_FILE, sshAfter]]), forcedOnly));
  assert.equal(legacy.changes.find((change) => change.path === SETTINGS_FILE), undefined);
  assert.equal(legacy.changes.find((change) => change.path === SSH_FILE)?.after, NEIGHBOR_LINE);
});

void test("HOSTID-01 muse-ssh: uninstall with a renamed forced path is drifted, never a silent no-op", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(recipe, planState("install", new Map([[SSH_FILE, NEIGHBOR_LINE]])));
  const settingsAfter = plan.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  const sshAfter = plan.changes.find((change) => change.path === SSH_FILE)?.after;
  assert.ok(typeof settingsAfter === "string" && typeof sshAfter === "string");
  const renamedForced = { ...recipe, file: ".ssh/authorized_keys-renamed" };
  assert.throws(
    () =>
      planRecipe(
        renamedForced,
        planState(
          "uninstall",
          new Map([
            [SSH_FILE, sshAfter],
            [SETTINGS_FILE, settingsAfter],
          ]),
          plan.entries,
        ),
      ),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "drifted",
  );
});

void test("HOSTID-01 muse-ssh: a legacy authorized_keys entry uninstalls the forced line and no-ops the settings companion", () => {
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

async function installedSshAdapter(
  t: TestContext,
  runtimeDir?: string,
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
  const installed = await adapter.install(
    { ...host.env, pathDirs: [agentBin] },
    { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE, ...(runtimeDir === undefined ? {} : { runtimeDir }) },
  );
  assert.equal(installed.status, "installed");
  const content = readFileSync(file, "utf8");
  assert.ok(content.includes(sshLine(agentPath)), "the rendered forced line (resolved absolute agent) was installed alongside the plain lines");
  assert.ok(content.startsWith(NEIGHBOR_LINE + PLAIN_LINE), "the pre-existing plain lines are untouched");
  const settings = JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as {
    mcpServers: { realm: { args: string[] } };
  };
  assert.deepEqual(settings.mcpServers.realm.args, ["mcp", "--host", "muse-ssh"]);
  return { host, adapter, file };
}

void test("muse-ssh install threads the broker runtime dir into the settings companion env, verifies, and uninstalls clean", async (t) => {
  const { host, adapter } = await installedSshAdapter(t, "/run/user/0");
  const settings = JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as {
    mcpServers: { realm: { args: string[]; env?: Record<string, string> } };
  };
  assert.deepEqual(settings.mcpServers.realm.env, { XDG_RUNTIME_DIR: "/run/user/0" });
  assert.deepEqual(settings.mcpServers.realm.args, ["mcp", "--host", "muse-ssh"]);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "installed");
  assert.deepEqual(found.entries, [
    { path: SSH_FILE, state: "ok" },
    { path: SETTINGS_FILE, state: "ok" },
  ]);
  const removed = await adapter.uninstall(host.env, { dryRun: false });
  assert.equal(removed.outcome, "removed");
  let realm: unknown;
  try {
    realm = (JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as {
      mcpServers?: { realm?: unknown };
    }).mcpServers?.realm;
  } catch {
    realm = undefined;
  }
  assert.equal(realm, undefined);
});

void test("muse-ssh install without a runtime dir writes no settings env", async (t) => {
  const { host } = await installedSshAdapter(t);
  const settings = JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as {
    mcpServers: { realm: { env?: unknown } };
  };
  assert.equal(settings.mcpServers.realm.env, undefined);
});

void test("muse-code install ignores a threaded runtime dir: its settings entry never gains env", async (t) => {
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
  const adapter = createHostAdapter(HOST_RUNTIMES["muse-code"], defaultManifestFor("muse-code", "1.2.3"), deps);
  mkdirSync(join(host.home, ".config", "muse"), { recursive: true });
  const agentBin = join(host.home, "bin");
  mkdirSync(agentBin, { recursive: true });
  const agentPath = join(agentBin, "muse");
  writeFileSync(agentPath, "#!/bin/sh\nexit 0\n");
  chmodSync(agentPath, 0o755);
  const installed = await adapter.install(
    { ...host.env, pathDirs: [agentBin] },
    { dryRun: false, runtimeDir: "/run/user/0" },
  );
  assert.equal(installed.status, "installed");
  const settings = JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as {
    mcpServers: { realm: { args: string[]; env?: unknown } };
  };
  assert.deepEqual(settings.mcpServers.realm.args, ["mcp", "--host", "muse-code"]);
  assert.equal(settings.mcpServers.realm.env, undefined);
});

void test("muse-ssh status: an intact install verifies ok against the placeholder table recipe", async (t) => {
  const { host, adapter } = await installedSshAdapter(t);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "installed");
  assert.deepEqual(found.entries, [
    { path: SSH_FILE, state: "ok" },
    { path: SETTINGS_FILE, state: "ok" },
  ]);
});

void test("muse-ssh status: one tampered character in the forced line is drifted, not unreadable", async (t) => {
  const { host, adapter, file } = await installedSshAdapter(t);
  const tampered = readFileSync(file, "utf8").replace("/srv/ws", "/srv/wx");
  assert.notEqual(tampered, readFileSync(file, "utf8"));
  writeFileSync(file, tampered);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "drifted");
  assert.deepEqual(found.entries, [
    { path: SSH_FILE, state: "drifted" },
    { path: SETTINGS_FILE, state: "ok" },
  ]);
});

void test("muse-ssh status: the forced line removed, plain lines left, is drifted, not unreadable", async (t) => {
  const { host, adapter, file } = await installedSshAdapter(t);
  writeFileSync(file, NEIGHBOR_LINE + PLAIN_LINE);
  const found = await adapter.status(host.env);
  assert.equal(found.status, "drifted");
  assert.deepEqual(found.entries, [
    { path: SSH_FILE, state: "drifted" },
    { path: SETTINGS_FILE, state: "ok" },
  ]);
});

// ---- settings supersede (planner) ----------------------------------------------------

const MUSE_CODE_VALUE = { type: "stdio", command: "realm", args: ["mcp", "--host", "muse-code"], required: true };

function settingsContent(realm: unknown): string {
  return `${JSON.stringify({ schema_version: 1, mcpServers: { realm } }, null, 2)}\n`;
}

function otherMuseCodeReceipt(): Receipt {
  return {
    schemaVersion: 1,
    hostId: "muse-code",
    recipeKind: "json-merge",
    state: "installed",
    configHome: "/home/test/.config/muse",
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [
      {
        path: "settings.json",
        kind: "json-merge",
        beforeSha256: null,
        afterSha256: sha256Text(settingsContent(MUSE_CODE_VALUE)),
        ownedSha256: sha256Text(canonicalJson(MUSE_CODE_VALUE)),
      },
    ],
  };
}

void test("muse-ssh settings supersede: an entry owned by the muse-code receipt is replaced and recorded", () => {
  const recipe = completedRecipe();
  const plan = planRecipe(
    recipe,
    planState(
      "install",
      new Map([
        [SSH_FILE, NEIGHBOR_LINE],
        [SETTINGS_FILE, settingsContent(MUSE_CODE_VALUE)],
      ]),
      [],
      [otherMuseCodeReceipt()],
    ),
  );
  const settingsEntry = plan.entries.find((entry) => entry.path === SETTINGS_FILE);
  assert.ok(settingsEntry !== undefined);
  assert.deepEqual(settingsEntry.settingsSupersede, { priorOwner: "muse-code", priorHostArg: "muse-code" });
  const after = plan.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  assert.ok(typeof after === "string");
  const doc = JSON.parse(after) as { mcpServers: { realm: { args: string[] } } };
  assert.deepEqual(doc.mcpServers.realm.args, ["mcp", "--host", "muse-ssh"]);

  // Uninstall after the supersede removes the new entry cleanly.
  const removed = planRecipe(
    recipe,
    planState(
      "uninstall",
      new Map([
        [SSH_FILE, plan.changes.find((change) => change.path === SSH_FILE)?.after ?? ""],
        [SETTINGS_FILE, after],
      ]),
      plan.entries,
    ),
  );
  const settingsAfter = removed.changes.find((change) => change.path === SETTINGS_FILE)?.after;
  assert.ok(typeof settingsAfter === "string");
  assert.equal(settingsAfter.includes('"realm"'), false);
});

void test("muse-ssh settings supersede: the known stripped form is replaced and recorded", () => {
  const recipe = completedRecipe();
  for (const hostArg of ["muse-code", "muse-ssh"]) {
    const stripped = { command: "realm", args: ["mcp", "--host", hostArg] };
    const plan = planRecipe(
      recipe,
      planState(
        "install",
        new Map([
          [SSH_FILE, NEIGHBOR_LINE],
          [SETTINGS_FILE, settingsContent(stripped)],
        ]),
      ),
    );
    const settingsEntry = plan.entries.find((entry) => entry.path === SETTINGS_FILE);
    assert.ok(settingsEntry !== undefined, hostArg);
    assert.deepEqual(settingsEntry.settingsSupersede, { priorOwner: "known-drifted", priorHostArg: hostArg });
  }
});

void test("muse-ssh settings supersede: unknown shapes stay foreign-content", () => {
  const recipe = completedRecipe();
  const refused: unknown[] = [
    { command: "realm", args: ["mcp", "--host", "muse-code"], env: { A: "1" } },
    { ...MUSE_CODE_VALUE, extra: true },
    { command: "other", args: ["mcp", "--host", "muse-code"] },
    { command: "realm", args: ["mcp", "--host", "claude"] },
    { command: "realm", args: ["mcp", "--host", "muse-code", "--verbose"] },
    "realm",
  ];
  for (const realm of refused) {
    assert.throws(
      () =>
        planRecipe(
          recipe,
          planState(
            "install",
            new Map([
              [SSH_FILE, NEIGHBOR_LINE],
              [SETTINGS_FILE, settingsContent(realm)],
            ]),
            [],
            [otherMuseCodeReceipt()],
          ),
        ),
      (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
      JSON.stringify(realm),
    );
  }
  // The plain json-merge kind never supersedes: muse-code over a stripped entry refuses.
  const museCode = HOST_RUNTIMES["muse-code"].recipe;
  assert.ok(museCode !== null && museCode.kind === "json-merge");
  assert.throws(
    () =>
      planRecipe(museCode, {
        operation: "install",
        files: new Map([["settings.json", settingsContent({ command: "realm", args: ["mcp", "--host", "muse-code"] })]]),
        dirs: new Set([""]),
        listings: new Map(),
        receipt: [],
        bundle: [],
        otherReceipts: [otherMuseCodeReceipt()],
      }),
    (error: unknown) => error instanceof HostRefusal && error.refusal === "foreign-content",
  );
});

// ---- legacy-home and settings supersede (adapter, real receipts) ----------------------

function sshAdapterRig(t: TestContext): { host: FixtureHost; adapter: RecipeHostAdapter; agentPath: string; agentBin: string } {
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
  const adapter = createHostAdapter(HOST_RUNTIMES["muse-ssh"], defaultManifestFor("muse-ssh", "1.2.3"), deps);
  mkdirSync(join(host.home, ".config", "muse"), { recursive: true });
  mkdirSync(join(host.home, ".ssh"), { recursive: true });
  const agentBin = join(host.home, "bin");
  mkdirSync(agentBin, { recursive: true });
  const agentPath = join(agentBin, "muse");
  writeFileSync(agentPath, "#!/bin/sh\nexit 0\n");
  chmodSync(agentPath, 0o755);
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

void test("muse-ssh settings supersede via adapter: muse-code-owned entry is replaced, uninstall removes it", async (t) => {
  const { host, adapter, agentBin } = sshAdapterRig(t);
  writeFileSync(join(host.home, ".ssh", "authorized_keys"), NEIGHBOR_LINE);
  writeFileSync(join(host.home, ".config", "muse", "settings.json"), settingsContent(MUSE_CODE_VALUE));
  writeReceipt(host.stateDir, {
    ...otherMuseCodeReceipt(),
    configHome: join(host.home, ".config", "muse"),
  });
  const installed = await adapter.install({ ...host.env, pathDirs: [agentBin] }, { dryRun: false, workspace: WORKSPACE, keyLine: KEY_LINE });
  assert.equal(installed.status, "installed");
  const receipt = await readReceipt(host.stateDir, "muse-ssh");
  assert.ok(receipt !== null);
  const settingsEntry = receipt.receipt.entries.find((entry) => entry.path === SETTINGS_FILE);
  assert.ok(settingsEntry !== undefined);
  assert.deepEqual(settingsEntry.settingsSupersede, { priorOwner: "muse-code", priorHostArg: "muse-code" });

  await adapter.uninstall({ ...host.env, pathDirs: [agentBin] }, { dryRun: false });
  const settings = JSON.parse(readFileSync(join(host.home, ".config", "muse", "settings.json"), "utf8")) as Record<string, unknown>;
  // The pre-existing file keeps an empty mcpServers object; the realm entry is gone.
  assert.deepEqual(settings["mcpServers"], {});
  assert.equal(readFileSync(join(host.home, ".ssh", "authorized_keys"), "utf8"), NEIGHBOR_LINE);
});
