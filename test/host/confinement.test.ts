import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SchemaInvalidError } from "../../src/contract/validate.js";
import {
  buildConfinementRules,
  LANDLOCK_ABI_UNIX_CONNECT_MIN,
  renderConfinementRulesFile,
  type ConfinementInput,
  type ConfinementRules,
} from "../../src/host/confinement/landlock-rules.js";

const HOME = "/home/alice";
const ROOT = "/home/alice/projects/alpha";
const STATE_DIR = "/home/alice/.local/state/realm";
const CONTROL_SOCKET = `${STATE_DIR}/run/control.sock`;
const AUDIT_DIR = `${STATE_DIR}/audit`;
const MUSE_CONFIG_DIR = "/home/alice/.config/muse";
const TMP_DIR = "/tmp/realm-ssh-tmp-test";

const BASE_INPUT: ConfinementInput = {
  root: ROOT,
  stateDir: STATE_DIR,
  controlSocket: CONTROL_SOCKET,
  home: HOME,
  tmpDir: TMP_DIR,
  museConfigDir: MUSE_CONFIG_DIR,
  landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  // The full-profile host: the CONNECT right probed present (see the probe cases below).
  landlockConnectUnix: true,
};

function rulesOf(input: ConfinementInput): ConfinementRules {
  const result = buildConfinementRules(input);
  if (!result.available) {
    assert.fail(`expected available confinement, got unavailable: ${result.reason}`);
  }
  return result.rules;
}

function isWithinOrEqual(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

void test("confinement rules: exact grants for a well-formed session", () => {
  const rules = rulesOf(BASE_INPUT);
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null"]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  assert.deepEqual(rules.readOnly, ["/usr", "/bin", "/lib", "/lib64", "/etc", "/opt", "/proc", MUSE_CONFIG_DIR]);
  assert.deepEqual(rules.connect, [CONTROL_SOCKET]);
  assert.deepEqual(rules.listOnly, ["/"]);
  assert.deepEqual(rules.fileReadOnly, ["/home/alice/.claude/CLAUDE.md"]);
  assert.deepEqual(rules.refer, [
    "/",
    "/home",
    "/home/alice",
    "/home/alice/projects",
    "/dev",
    "/tmp",
    "/home/alice/.config",
    "/home/alice/.local",
    "/home/alice/.local/state",
    "/home/alice/.local/state/realm",
    "/home/alice/.local/state/realm/run",
    "/home/alice/.claude",
  ]);
});

void test("confinement rules: LIST anchor is exactly / and FILE_RO is exactly the personal rules file (muse-bin 1.5.0)", () => {
  const rules = rulesOf(BASE_INPUT);
  // The Agent Definition filesystem source enumerates / at startup; a denied listing is
  // the "Agent Definition filesystem source failed: IoError" death. LIST is listing
  // only: / joins neither read-only nor read-write, so no file contents widen.
  assert.deepEqual(rules.listOnly, ["/"]);
  assert.equal(rules.readOnly.includes("/"), false);
  assert.equal(rules.readWrite.includes("/"), false);
  // The runtime host reads <home>/.claude/CLAUDE.md at startup and dies on a denial.
  // FILE_RO names that one exact file: home and ~/.claude themselves stay ungranted.
  assert.deepEqual(rules.fileReadOnly, ["/home/alice/.claude/CLAUDE.md"]);
  assert.equal(rules.readOnly.includes("/home/alice/.claude"), false);
  assert.equal(rules.readOnly.includes("/home/alice"), false);
  assert.equal(rules.readWrite.includes("/home/alice/.claude/CLAUDE.md"), false);
});

void test("confinement rules: the FILE_RO rules file follows home, not museConfigDir", () => {
  const custom = rulesOf({ ...BASE_INPUT, home: "/srv/home", museConfigDir: "/srv/muse/settings" });
  assert.deepEqual(custom.fileReadOnly, ["/srv/home/.claude/CLAUDE.md"]);
  assert.deepEqual(custom.listOnly, ["/"]);
});

void test("confinement rules: read-write is the root subtree, the private temp dir and the two device files only", () => {
  const rules = rulesOf(BASE_INPUT);
  for (const writable of rules.readWrite) {
    assert.ok(
      writable === ROOT || writable === TMP_DIR || writable === "/dev/null" || writable === "/dev/tty",
      `unexpected writable path: ${writable}`,
    );
  }
  assert.equal(rules.readWrite.includes("/home/alice"), false);
  assert.equal(rules.readWrite.includes("/home/alice/projects"), false);
});

void test("confinement rules: nothing under stateDir is writable, audit dir included", () => {
  const rules = rulesOf(BASE_INPUT);
  for (const writable of rules.readWrite) {
    assert.equal(isWithinOrEqual(STATE_DIR, writable), false, `writable inside stateDir: ${writable}`);
    assert.equal(isWithinOrEqual(writable, STATE_DIR), false, `writable covers stateDir: ${writable}`);
    assert.equal(isWithinOrEqual(writable, AUDIT_DIR), false, `writable covers audit dir: ${writable}`);
  }
  assert.equal(rules.readWrite.includes(AUDIT_DIR), false);
  assert.equal(rules.readWrite.includes(STATE_DIR), false);
});

void test("confinement rules: root ancestors carry REFER and never read-write", () => {
  const rules = rulesOf(BASE_INPUT);
  for (const ancestor of ["/", "/home", "/home/alice", "/home/alice/projects"]) {
    assert.equal(rules.refer.includes(ancestor), true, `missing REFER ancestor: ${ancestor}`);
    assert.equal(rules.readWrite.includes(ancestor), false, `ancestor is writable: ${ancestor}`);
    assert.equal(rules.readOnly.includes(ancestor), false, `ancestor is read-only: ${ancestor}`);
  }
});

function availableOf(input: ConfinementInput) {
  const result = buildConfinementRules(input);
  if (!result.available) {
    assert.fail(`expected available confinement, got unavailable: ${result.reason}`);
  }
  return result;
}

void test("confinement rules: unix CONNECT needs Landlock ABI 9 or later", () => {
  assert.equal(LANDLOCK_ABI_UNIX_CONNECT_MIN, 9);
  const atMin = availableOf(BASE_INPUT);
  assert.deepEqual(atMin.rules.connect, [CONTROL_SOCKET]);
  assert.equal(atMin.landlockAbi, LANDLOCK_ABI_UNIX_CONNECT_MIN);
  assert.equal(atMin.connect, true);
});

void test("confinement rules: ABI above 9 builds exactly the ABI 9 rules", () => {
  const atMin = rulesOf(BASE_INPUT);
  // ABI 10 (kernel 7.2), where network bit 0x4 means UDP bind: the CONNECT leg is unchanged.
  const above = availableOf({ ...BASE_INPUT, landlockAbi: 10 });
  assert.deepEqual(above.rules, atMin);
  assert.equal(renderConfinementRulesFile(above.rules), renderConfinementRulesFile(atMin));
  assert.equal(above.connect, true);
});

void test("confinement rules: ABI below 9 adapts — identical rules minus the CONNECT leg, profile surfaced", () => {
  const full = rulesOf(BASE_INPUT);
  // Neither an old kernel nor kernel 7.0 (ABI 8) has the right, whatever a probe claims.
  for (const landlockAbi of [4, 8]) {
    const result = availableOf({ ...BASE_INPUT, landlockAbi });
    // The reduced profile is surfaced on the result, never silent.
    assert.equal(result.landlockAbi, landlockAbi);
    assert.equal(result.connect, false);
    assert.deepEqual(result.rules.connect, []);
    // Every other grant is byte-for-byte the full grant set.
    assert.deepEqual(result.rules.readWrite, full.readWrite);
    assert.deepEqual(result.rules.readOnly, full.readOnly);
    assert.deepEqual(result.rules.refer, full.refer);
    const rendered = renderConfinementRulesFile(result.rules);
    assert.equal(rendered.includes("CONNECT"), false);
    assert.equal(rendered, renderConfinementRulesFile(full).replace(`CONNECT ${CONTROL_SOCKET}\n`, ""));
  }
});

void test("confinement rules: ABI >= 9 without the CONNECT right adapts the same way", () => {
  const result = availableOf({ ...BASE_INPUT, landlockConnectUnix: false });
  assert.equal(result.landlockAbi, LANDLOCK_ABI_UNIX_CONNECT_MIN);
  assert.equal(result.connect, false);
  assert.deepEqual(result.rules, availableOf({ ...BASE_INPUT, landlockAbi: 4 }).rules);
});

void test("confinement rules: no probe result on an ABI >= 9 host drops the leg (the right is never inferred)", () => {
  const result = availableOf({
    root: ROOT,
    stateDir: STATE_DIR,
    controlSocket: CONTROL_SOCKET,
    home: HOME,
    tmpDir: TMP_DIR,
    museConfigDir: MUSE_CONFIG_DIR,
    landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  });
  assert.equal(result.landlockAbi, LANDLOCK_ABI_UNIX_CONNECT_MIN);
  assert.equal(result.connect, false);
  assert.deepEqual(result.rules.connect, []);
  // Every other grant is byte-for-byte the ABI >= 9 grant set.
  const full = rulesOf(BASE_INPUT);
  assert.deepEqual(result.rules.readWrite, full.readWrite);
  assert.deepEqual(result.rules.readOnly, full.readOnly);
  assert.deepEqual(result.rules.listOnly, full.listOnly);
  assert.deepEqual(result.rules.fileReadOnly, full.fileReadOnly);
  assert.deepEqual(result.rules.refer, full.refer);
  const rendered = renderConfinementRulesFile(result.rules);
  assert.equal(rendered.includes("CONNECT"), false);
  assert.equal(rendered, renderConfinementRulesFile(full).replace(`CONNECT ${CONTROL_SOCKET}\n`, ""));
});

void test("confinement rules: no writable grant may be or contain the shared /tmp", () => {
  for (const override of [{ tmpDir: "/tmp" }, { root: "/tmp" }, { agentStateDir: "/tmp" }]) {
    const result = buildConfinementRules({ ...BASE_INPUT, writeDenyRootRead: true, ...override });
    assert.equal(result.available, false, JSON.stringify(override));
  }
});

void test("confinement rules: a root overlapping stateDir is unavailable, both ways", () => {
  const stateInsideRoot = buildConfinementRules({ ...BASE_INPUT, stateDir: `${ROOT}/.realm-state` });
  assert.equal(stateInsideRoot.available, false);
  const rootInsideState = buildConfinementRules({ ...BASE_INPUT, root: `${STATE_DIR}/work` });
  assert.equal(rootInsideState.available, false);
  assert.match(stateInsideRoot.reason, /state directory overlaps/);
});

void test("confinement rules: a Muse config inside the root is unavailable", () => {
  const result = buildConfinementRules({ ...BASE_INPUT, museConfigDir: `${ROOT}/.config/muse` });
  assert.equal(result.available, false);
  assert.match(result.reason, /Muse config/);
});

void test("confinement rules: Muse config defaults under home when omitted", () => {
  const rules = rulesOf({
    root: ROOT,
    stateDir: STATE_DIR,
    controlSocket: CONTROL_SOCKET,
    home: HOME,
    tmpDir: TMP_DIR,
    landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  });
  assert.equal(rules.readOnly.includes(MUSE_CONFIG_DIR), true);
});

void test("confinement rules: trailing slashes normalize away", () => {
  const rules = rulesOf({ ...BASE_INPUT, root: `${ROOT}/` });
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null"]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
});

void test("confinement rules file: one KIND path line per grant, newline terminated", () => {
  const rendered = renderConfinementRulesFile(rulesOf(BASE_INPUT));
  assert.equal(rendered.endsWith("\n"), true);
  const lines = rendered.slice(0, -1).split("\n");
  for (const line of lines) {
    assert.match(line, /^(RW|RO|REFER|LIST|FILE_RO|CONNECT|DEV) \//);
  }
  assert.equal(lines.includes(`RW ${ROOT}`), true);
  assert.equal(lines.includes(`RO ${MUSE_CONFIG_DIR}`), true);
  assert.equal(lines.includes(`CONNECT ${CONTROL_SOCKET}`), true);
  assert.equal(lines.includes("REFER /"), true);
  assert.equal(lines.includes("LIST /"), true);
  assert.equal(lines.includes("FILE_RO /home/alice/.claude/CLAUDE.md"), true);
  assert.equal(lines.includes("DEV /dev/tty"), true);
});

void test("confinement rules: malformed inputs throw SchemaInvalidError", () => {
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, root: "relative/alpha" }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, root: "/home/alice/pro\njects" }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, landlockAbi: -1 }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, landlockAbi: 4.5 }), SchemaInvalidError);
});

const AGENT_BIN_DIR = "/home/alice/.local/bin";
const AGENT_STATE_DIR = "/home/alice/.local/share/muse";

void test("confinement rules: the agent binary dir is granted read-only, never writable (SPE-48298)", () => {
  const rules = rulesOf({ ...BASE_INPUT, agentBinDir: AGENT_BIN_DIR });
  // RO is the grant the confined exec needs: the native launcher maps RO to EXECUTE.
  assert.equal(rules.readOnly.includes(AGENT_BIN_DIR), true);
  assert.equal(rules.readWrite.includes(AGENT_BIN_DIR), false);
  // Traversal into the bin dir: its ancestors carry REFER.
  assert.equal(rules.refer.includes("/home/alice/.local"), true);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes(`RO ${AGENT_BIN_DIR}\n`), true);
  assert.equal(rendered.includes(`RW ${AGENT_BIN_DIR}\n`), false);
});

void test("confinement rules: the agent state dir joins read-write and nothing else widens", () => {
  const rules = rulesOf({ ...BASE_INPUT, agentBinDir: AGENT_BIN_DIR, agentStateDir: AGENT_STATE_DIR });
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null", AGENT_STATE_DIR]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  assert.deepEqual(rules.readOnly, [
    "/usr",
    "/bin",
    "/lib",
    "/lib64",
    "/etc",
    "/opt",
    "/proc",
    MUSE_CONFIG_DIR,
    AGENT_BIN_DIR,
  ]);
  // The daemon stateDir stays unwritable even with both agent grants present.
  for (const writable of rules.readWrite) {
    assert.equal(isWithinOrEqual(STATE_DIR, writable), false, `writable inside stateDir: ${writable}`);
    assert.equal(isWithinOrEqual(writable, STATE_DIR), false, `writable covers stateDir: ${writable}`);
  }
});

void test("confinement rules: an agent binary dir overlapping the root or stateDir is unavailable", () => {
  const insideRoot = buildConfinementRules({ ...BASE_INPUT, agentBinDir: `${ROOT}/bin` });
  assert.equal(insideRoot.available, false);
  assert.match(insideRoot.reason, /agent binary directory overlaps the writable root/);
  const overState = buildConfinementRules({ ...BASE_INPUT, agentBinDir: "/home/alice/.local/state" });
  assert.equal(overState.available, false);
  assert.match(overState.reason, /agent binary directory overlaps the state directory/);
});

void test("confinement rules: an agent state dir overlapping protected paths is unavailable", () => {
  const overDaemonState = buildConfinementRules({ ...BASE_INPUT, agentStateDir: "/home/alice/.local/state" });
  assert.equal(overDaemonState.available, false);
  assert.match(overDaemonState.reason, /agent state directory overlaps the daemon state directory/);
  const overConfig = buildConfinementRules({ ...BASE_INPUT, agentStateDir: "/home/alice/.config" });
  assert.equal(overConfig.available, false);
  assert.match(overConfig.reason, /agent state directory overlaps the Muse config directory/);
  const overSocket = buildConfinementRules({
    ...BASE_INPUT,
    controlSocket: "/home/alice/run/control.sock",
    agentStateDir: "/home/alice/run",
  });
  assert.equal(overSocket.available, false);
  assert.match(overSocket.reason, /control socket is inside the agent state directory/);
  const overBin = buildConfinementRules({
    ...BASE_INPUT,
    agentBinDir: AGENT_BIN_DIR,
    agentStateDir: AGENT_BIN_DIR,
  });
  assert.equal(overBin.available, false);
  assert.match(overBin.reason, /agent state directory overlaps the agent binary directory/);
});

const MUSE_SSH_ACTIVE_DIR = `${STATE_DIR}/hosts/muse-ssh-active`;

void test("confinement rules: the muse-ssh active dir is the only writable stateDir subtree, REFER on ancestors", () => {
  const rules = rulesOf({ ...BASE_INPUT, museSshActiveDir: MUSE_SSH_ACTIVE_DIR });
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null", MUSE_SSH_ACTIVE_DIR]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  // Ancestors carry REFER only: the stateDir itself stays unwritable.
  assert.equal(rules.refer.includes(STATE_DIR), true);
  assert.equal(rules.refer.includes(`${STATE_DIR}/hosts`), true);
  assert.equal(rules.readWrite.includes(STATE_DIR), false);
  assert.equal(rules.readOnly.includes(STATE_DIR), false);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes(`RW ${MUSE_SSH_ACTIVE_DIR}\n`), true);
  assert.equal(rendered.includes(`RW ${STATE_DIR}\n`), false);
});

void test("confinement rules: a muse-ssh active dir in any other shape throws SchemaInvalidError", () => {
  // A sibling directory, the stateDir itself, and a deeper path are all refused: only
  // the exact canonical <stateDir>/hosts/muse-ssh-active may be granted.
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, museSshActiveDir: `${STATE_DIR}/hosts/other-active` }),
    SchemaInvalidError,
  );
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, museSshActiveDir: STATE_DIR }), SchemaInvalidError);
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, museSshActiveDir: `${MUSE_SSH_ACTIVE_DIR}/deeper` }),
    SchemaInvalidError,
  );
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, museSshActiveDir: "relative/hosts/muse-ssh-active" }),
    SchemaInvalidError,
  );
});

void test("confinement rules: a muse-ssh active dir overlapping the root or a read-only grant is unavailable", () => {
  const insideRoot = buildConfinementRules({
    ...BASE_INPUT,
    root: "/home/alice/.local/state",
    stateDir: "/home/alice/.local/state/realm",
    controlSocket: "/home/alice/.local/state/realm/run/control.sock",
    museSshActiveDir: "/home/alice/.local/state/realm/hosts/muse-ssh-active",
  });
  assert.equal(insideRoot.available, false);
  const overReadOnly = buildConfinementRules({
    ...BASE_INPUT,
    stateDir: "/usr/local/state/realm",
    controlSocket: "/usr/local/state/realm/run/control.sock",
    museSshActiveDir: "/usr/local/state/realm/hosts/muse-ssh-active",
  });
  assert.equal(overReadOnly.available, false);
  assert.match(overReadOnly.reason, /overlaps a read-only grant/);
  const overSocket = buildConfinementRules({
    ...BASE_INPUT,
    controlSocket: `${MUSE_SSH_ACTIVE_DIR}/control.sock`,
    museSshActiveDir: MUSE_SSH_ACTIVE_DIR,
  });
  assert.equal(overSocket.available, false);
  assert.match(overSocket.reason, /control socket is inside the muse-ssh active marker directory/);
});

void test("confinement rules: /dev/null and /dev/tty are the only writable devices, never the /dev directory", () => {
  const rules = rulesOf({
    ...BASE_INPUT,
    agentBinDir: AGENT_BIN_DIR,
    agentStateDir: AGENT_STATE_DIR,
    museSshActiveDir: MUSE_SSH_ACTIVE_DIR,
  });
  assert.equal(rules.readWrite.includes("/dev/null"), true);
  // /dev/tty: the agent opens its controlling terminal O_RDWR from startup through
  // teardown; denied, a no-terminal arrival dies with a fatal os error 13 crash at EOF
  // instead of exiting cleanly (muse-bin 1.5.0, strace + crash-report evidence). It is
  // a DEV grant, not RW: on ABI >= 5 kernels the terminal ioctls must ride with it or
  // the agent dies at startup (muse-bin 1.5.5, 2026-12-29 gate diagnosis).
  assert.equal(rules.readWrite.includes("/dev/tty"), false);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  assert.equal(rules.readWrite.includes("/dev"), false);
  // /dev needs REFER (traversal) so Landlock can reach the device files.
  assert.equal(rules.refer.includes("/dev"), true);
  assert.deepEqual(
    rules.readWrite.filter((writable) => writable.startsWith("/dev")),
    ["/dev/null"],
  );
  // Every existing grant is unchanged alongside the device file.
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null", AGENT_STATE_DIR, MUSE_SSH_ACTIVE_DIR]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  assert.equal(rules.readOnly.includes(AGENT_BIN_DIR), true);
  assert.equal(rules.readWrite.includes(AGENT_BIN_DIR), false);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes("RW /dev/null\n"), true);
  assert.equal(rendered.includes("RW /dev/tty\n"), false);
  assert.equal(rendered.includes("DEV /dev/tty\n"), true);
  assert.equal(rendered.includes("RW /dev\n"), false);
  assert.equal(rendered.includes("REFER /dev\n"), true);
});

void test("confinement rules: malformed agent dirs throw SchemaInvalidError", () => {
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, agentBinDir: "relative/bin" }), SchemaInvalidError);
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, agentStateDir: "/home/alice/.local/share/muse\n" }),
    SchemaInvalidError,
  );
});

// One exact startup source per closed shape: the personal rules file and one SKILL.md under
// each home skill root (the last being the single plugin skill tree outside the usual roots).
const STARTUP_FILES = [
  "/home/alice/.claude/CLAUDE.md",
  "/home/alice/.claude/skills/demo/SKILL.md",
  "/home/alice/.agents/skills/demo/SKILL.md",
  "/home/alice/agent-skills/demo/SKILL.md",
  "/home/alice/.codex/skills/demo/SKILL.md",
  "/home/alice/src/repos/gsd-pstack/omp-plugin/skills/gsd-poteto/SKILL.md",
];

void test("confinement rules: startup sources are exact FILE_RO grants, deduped, never a subtree", () => {
  const rules = rulesOf({ ...BASE_INPUT, startupReadFiles: [...STARTUP_FILES, STARTUP_FILES[1] as string] });
  assert.deepEqual(rules.fileReadOnly, STARTUP_FILES);
  // No subtree grant widens to the containing directories: sibling files stay denied.
  for (const dir of ["/home/alice/.claude", "/home/alice/.claude/skills", "/home/alice/.agents/skills"]) {
    assert.equal(rules.readOnly.includes(dir), false, `read-only subtree widened to ${dir}`);
    assert.equal(rules.readWrite.includes(dir), false, `writable subtree widened to ${dir}`);
  }
  assert.equal(rules.readWrite.includes(HOME), false);
  // Traversal only: ancestors of each exact file carry REFER.
  assert.equal(rules.refer.includes("/home/alice/.claude/skills/demo"), true);
  assert.equal(rules.refer.includes("/home/alice/src/repos/gsd-pstack/omp-plugin/skills/gsd-poteto"), true);
  const rendered = renderConfinementRulesFile(rules);
  for (const file of STARTUP_FILES) {
    assert.equal(rendered.includes(`FILE_RO ${file}\n`), true, `missing FILE_RO line for ${file}`);
    assert.equal(rendered.includes(`\nRO ${file}\n`), false, `subtree RO line for exact file ${file}`);
  }
  // ABI 4 parity: FILE_RO needs no newer ABI, only the CONNECT leg drops.
  const abi4 = availableOf({ ...BASE_INPUT, landlockAbi: 4, startupReadFiles: STARTUP_FILES });
  assert.deepEqual(abi4.rules.fileReadOnly, STARTUP_FILES);
  assert.equal(renderConfinementRulesFile(abi4.rules).includes("FILE_RO"), true);
  assert.equal(renderConfinementRulesFile(abi4.rules).includes("CONNECT"), false);
});

void test("confinement rules: non-closed startup shapes throw SchemaInvalidError", () => {
  const bad = [
    "/home/alice/.claude/skills/demo/secret.txt",
    "/home/alice/.claude/secret.txt",
    "/home/alice/.ssh/id_rsa",
    "/etc/passwd",
    "/home/alice/.claude/skills/SKILL.md",
    "/home/alice/.claude/skills/a/b/SKILL.md",
    "/home/alice/.agents/skills/demo/README.md",
    "/home/bob/.claude/CLAUDE.md",
    "skills/demo/SKILL.md",
    "/home/alice/.claude/skills/demo/SKILL.md\nRO /etc",
  ];
  for (const path of bad) {
    assert.throws(
      () => buildConfinementRules({ ...BASE_INPUT, startupReadFiles: [path] }),
      SchemaInvalidError,
      `accepted bad startup source: ${JSON.stringify(path)}`,
    );
  }
});

void test("confinement rules: a startup source inside the writable root drops, inside stateDir is unavailable", () => {
  // Workspace read-write wins: sources under the root need no FILE_RO line.
  const covered = rulesOf({
    ...BASE_INPUT,
    root: "/home/alice/.claude",
    startupReadFiles: STARTUP_FILES,
  });
  assert.deepEqual(covered.fileReadOnly, [STARTUP_FILES[2], STARTUP_FILES[3], STARTUP_FILES[4], STARTUP_FILES[5]]);
  // A source inside the daemon state directory can never be granted readable there.
  const result = buildConfinementRules({
    ...BASE_INPUT,
    stateDir: "/home/alice/.claude",
    startupReadFiles: ["/home/alice/.claude/CLAUDE.md"],
  });
  if (result.available) {
    assert.fail("expected unavailable when a startup source sits inside stateDir");
  }
  assert.match(result.reason, /state directory/);
});

void test("confinement rules: /proc is a read-only subtree grant at every ABI, never writable", () => {
  const rules = rulesOf(BASE_INPUT);
  assert.equal(rules.readOnly.includes("/proc"), true);
  assert.equal(rules.readWrite.includes("/proc"), false);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes("RO /proc\n"), true);
  assert.equal(rendered.includes("RW /proc\n"), false);
  // ABI 4 parity: the procfs grant needs no newer ABI, only the CONNECT leg drops.
  const abi4 = availableOf({ ...BASE_INPUT, landlockAbi: 4 });
  assert.equal(abi4.rules.readOnly.includes("/proc"), true);
  assert.equal(renderConfinementRulesFile(abi4.rules).includes("RO /proc\n"), true);
  assert.equal(renderConfinementRulesFile(abi4.rules).includes("CONNECT"), false);
});

const INSTALL_DIST = "/home/alice/realm-install/dist";
const INSTALL_NM = "/home/alice/realm-install/node_modules";

void test("confinement rules: install read dirs are read-only subtrees, deduped, REFER on ancestors", () => {
  const rules = rulesOf({ ...BASE_INPUT, installReadDirs: [INSTALL_DIST, INSTALL_NM, INSTALL_DIST] });
  assert.deepEqual(rules.readOnly.filter((p) => p.startsWith("/home/alice/realm-install")), [INSTALL_DIST, INSTALL_NM]);
  assert.equal(rules.readWrite.includes(INSTALL_DIST), false);
  assert.equal(rules.readWrite.includes(INSTALL_NM), false);
  // Traversal only above the install root.
  assert.equal(rules.refer.includes("/home/alice/realm-install"), true);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes(`RO ${INSTALL_DIST}\n`), true);
  assert.equal(rendered.includes(`RO ${INSTALL_NM}\n`), true);
  assert.equal(rendered.includes(`RW ${INSTALL_DIST}\n`), false);
});

void test("confinement rules: an install read dir already covered by a wider grant drops", () => {
  const rules = rulesOf({
    ...BASE_INPUT,
    agentStateDir: AGENT_STATE_DIR,
    installReadDirs: ["/usr/local/lib/realm/dist", `${ROOT}/dist`, `${AGENT_STATE_DIR}/dist`],
  });
  // Under RO /usr, under the writable root, and under the agent state dir: the wider
  // grant already covers each read, so no install line is restated.
  assert.equal(rules.readOnly.includes("/usr/local/lib/realm/dist"), false);
  assert.equal(rules.readOnly.includes(`${ROOT}/dist`), false);
  assert.equal(rules.readOnly.includes(`${AGENT_STATE_DIR}/dist`), false);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes("RO /usr/local/lib/realm/dist\n"), false);
  assert.equal(rendered.includes(`RO ${ROOT}/dist\n`), false);
});

void test("confinement rules: an install read dir overlapping the protected layout is unavailable", () => {
  const overState = buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["/home/alice"] });
  if (overState.available) {
    assert.fail("expected unavailable when an install read dir covers the state directory");
  }
  assert.match(overState.reason, /state directory/);
  const insideState = buildConfinementRules({ ...BASE_INPUT, installReadDirs: [`${STATE_DIR}/audit`] });
  if (insideState.available) {
    assert.fail("expected unavailable when an install read dir sits inside the state directory");
  }
  assert.match(insideState.reason, /state directory/);
  const overRoot = buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["/home/alice/projects"] });
  if (overRoot.available) {
    assert.fail("expected unavailable when an install read dir covers the writable root");
  }
  assert.match(overRoot.reason, /covers the writable root/);
  const overConfig = buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["/home/alice/.config"] });
  if (overConfig.available) {
    assert.fail("expected unavailable when an install read dir covers the Muse config directory");
  }
  assert.match(overConfig.reason, /Muse config/);
  const overAgentState = buildConfinementRules({
    ...BASE_INPUT,
    agentStateDir: AGENT_STATE_DIR,
    installReadDirs: ["/home/alice/.local/share"],
  });
  if (overAgentState.available) {
    assert.fail("expected unavailable when an install read dir covers the agent state directory");
  }
  assert.match(overAgentState.reason, /agent state/);
  const overSocket = buildConfinementRules({
    ...BASE_INPUT,
    controlSocket: "/home/alice/run/control.sock",
    installReadDirs: ["/home/alice/run"],
  });
  if (overSocket.available) {
    assert.fail("expected unavailable when an install read dir covers the control socket");
  }
  assert.match(overSocket.reason, /control socket/);
  // "/" covers everything protected, so it can never be an install read dir.
  const everything = buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["/"] });
  assert.equal(everything.available, false);
});

void test("confinement rules: malformed install read dirs throw SchemaInvalidError", () => {
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["relative/dist"] }),
    SchemaInvalidError,
  );
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, installReadDirs: ["/home/alice/realm\ndist"] }),
    SchemaInvalidError,
  );
});

void test("confinement rules: write-deny model grants RO / and drops every covered read grant, writes unchanged", () => {
  const input: ConfinementInput = {
    ...BASE_INPUT,
    agentBinDir: AGENT_BIN_DIR,
    agentStateDir: AGENT_STATE_DIR,
    museSshActiveDir: MUSE_SSH_ACTIVE_DIR,
    startupReadFiles: STARTUP_FILES,
    installReadDirs: [INSTALL_DIST, INSTALL_NM],
    writeDenyRootRead: true,
  };
  const rules = rulesOf(input);
  assert.deepEqual(rules.readOnly, ["/"]);
  assert.deepEqual(rules.fileReadOnly, []);
  assert.deepEqual(rules.listOnly, []);
  // The write set is exactly the pre-model RW set: the model widens reads only.
  assert.deepEqual(rules.readWrite, [ROOT, TMP_DIR, "/dev/null", AGENT_STATE_DIR, MUSE_SSH_ACTIVE_DIR]);
  assert.deepEqual(rules.devices, ["/dev/tty"]);
  assert.deepEqual(rules.connect, [CONTROL_SOCKET]);
  assert.equal(rules.refer.includes("/"), true);
  assert.equal(rules.refer.includes(STATE_DIR), true);
  assert.equal(rules.refer.includes("/dev"), true);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes("RO /\n"), true);
  assert.equal(rendered.includes("RO /usr\n"), false);
  assert.equal(rendered.includes("RO /proc\n"), false);
  assert.equal(rendered.includes(`RO ${MUSE_CONFIG_DIR}\n`), false);
  assert.equal(rendered.includes(`RO ${AGENT_BIN_DIR}\n`), false);
  assert.equal(rendered.includes(`RO ${INSTALL_DIST}\n`), false);
  assert.equal(rendered.includes("FILE_RO"), false);
  assert.equal(rendered.includes("LIST "), false);
  assert.equal(rendered.includes(`RW ${ROOT}\n`), true);
  assert.equal(rendered.includes(`RW ${MUSE_SSH_ACTIVE_DIR}\n`), true);
  assert.equal(rendered.includes("RW /dev/null\n"), true);
  assert.equal(rendered.includes("RW /\n"), false);
  // Control: the same input without the flag keeps the narrow per-path shape exactly.
  const narrow = rulesOf({ ...input, writeDenyRootRead: false });
  assert.deepEqual(narrow.fileReadOnly, STARTUP_FILES);
  assert.deepEqual(narrow.listOnly, ["/"]);
  for (const path of ["/usr", "/proc", MUSE_CONFIG_DIR, AGENT_BIN_DIR, INSTALL_DIST, INSTALL_NM]) {
    assert.equal(narrow.readOnly.includes(path), true, `narrow shape lost read-only grant: ${path}`);
  }
  assert.deepEqual(narrow.readWrite, rules.readWrite);
});

void test("confinement rules: write-deny model keeps closed-set validation and the write-overlap refusals", () => {
  // Malformed closed-set shapes still throw under the model; covering never rescues them.
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, writeDenyRootRead: true, startupReadFiles: ["/home/alice/.ssh/id_rsa"] }),
    SchemaInvalidError,
  );
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, writeDenyRootRead: true, museSshActiveDir: `${STATE_DIR}/hosts/other-active` }),
    SchemaInvalidError,
  );
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, writeDenyRootRead: true, installReadDirs: ["relative/dist"] }),
    SchemaInvalidError,
  );
  // An install entry already covered by RO / drops instead of refusing as covering protected paths.
  const covered = rulesOf({ ...BASE_INPUT, writeDenyRootRead: true, installReadDirs: ["/"] });
  assert.deepEqual(covered.readOnly, ["/"]);
  // Overlaps that would widen WRITE still report unavailable under the model.
  const rootOverState = buildConfinementRules({ ...BASE_INPUT, writeDenyRootRead: true, stateDir: `${ROOT}/.realm-state` });
  assert.equal(rootOverState.available, false);
  const agentStateOverState = buildConfinementRules({
    ...BASE_INPUT,
    writeDenyRootRead: true,
    agentStateDir: "/home/alice/.local/state",
  });
  assert.equal(agentStateOverState.available, false);
  const startupInState = buildConfinementRules({
    ...BASE_INPUT,
    writeDenyRootRead: true,
    stateDir: "/home/alice/.claude",
    startupReadFiles: ["/home/alice/.claude/CLAUDE.md"],
  });
  assert.equal(startupInState.available, false);
  // ABI 4 parity under the model: identical rules minus the CONNECT leg.
  const abi4 = availableOf({ ...BASE_INPUT, landlockAbi: 4, writeDenyRootRead: true, startupReadFiles: STARTUP_FILES });
  assert.equal(abi4.connect, false);
  assert.deepEqual(abi4.rules.readOnly, ["/"]);
  assert.deepEqual(abi4.rules.fileReadOnly, []);
  const rendered4 = renderConfinementRulesFile(abi4.rules);
  assert.equal(rendered4.includes("RO /\n"), true);
  assert.equal(rendered4.includes("CONNECT"), false);
});

void test("confined launcher: FILE_RO reads exact startup files; sibling secret and ungranted control stay denied", (t) => {
  const compiler = spawnSync("cc", ["--version"], { encoding: "utf8" });
  if (compiler.status !== 0) {
    t.skip("no C compiler for the real-artifact launcher probe");
    return;
  }
  // The fixture home must sit outside every read-write grant the rules render (root, tmpDir),
  // or the sibling-secret denial below would be masked by the wider grant.
  const home = mkdtempSync(join(process.cwd(), ".confinement-fileroprobe-"));
  try {
    const skillDir = join(home, ".claude", "skills", "demo");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(home, "ws"), { recursive: true });
    mkdirSync(join(home, "state", "run"), { recursive: true });
    mkdirSync(join(home, "tmp"));
    const skill = join(skillDir, "SKILL.md");
    const secret = join(skillDir, "secret.txt");
    const rulesMd = join(home, ".claude", "CLAUDE.md");
    writeFileSync(skill, "PUBLIC-SKILL\n");
    writeFileSync(secret, "SIBLING-SECRET\n");
    writeFileSync(rulesMd, "PUBLIC-RULES\n");
    const controlSocket = join(home, "state", "run", "control.sock");
    writeFileSync(controlSocket, "");
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    const abi = Number.parseInt(probe.stdout.trim(), 10);
    if (probe.status !== 0 || !Number.isInteger(abi)) {
      t.skip("Landlock unavailable on this host");
      return;
    }
    const input: ConfinementInput = {
      root: join(home, "ws"),
      stateDir: join(home, "state"),
      controlSocket,
      home,
      tmpDir: join(home, "tmp"),
      landlockAbi: abi,
    };
    const runCat = (rendered: string, target: string) => {
      const rulesPath = join(home, "rules.txt");
      writeFileSync(rulesPath, rendered);
      return spawnSync(launcher, [rulesPath, "/bin/cat", target], { encoding: "utf8" });
    };
    const granted = renderConfinementRulesFile(rulesOf({ ...input, startupReadFiles: [rulesMd, skill] }));
    const grantedSkill = runCat(granted, skill);
    assert.equal(grantedSkill.status, 0, grantedSkill.stderr);
    assert.match(grantedSkill.stdout, /PUBLIC-SKILL/);
    const grantedRules = runCat(granted, rulesMd);
    assert.equal(grantedRules.status, 0, grantedRules.stderr);
    assert.match(grantedRules.stdout, /PUBLIC-RULES/);
    // Sibling secret under the same granted directory: still denied, byte for byte absent.
    const deniedSecret = runCat(granted, secret);
    assert.notEqual(deniedSecret.status, 0);
    assert.equal(deniedSecret.stdout.includes("SIBLING-SECRET"), false);
    // Control without the new grants: the exact file itself is denied.
    const control = runCat(renderConfinementRulesFile(rulesOf(input)), skill);
    assert.notEqual(control.status, 0);
    assert.equal(control.stdout.includes("PUBLIC-SKILL"), false);
    // FILE_RO on a directory fails closed (exit 97), never widened to a subtree read.
    const onDir = runCat(`FILE_RO ${skillDir}\n`, skill);
    assert.equal(onDir.status, 97);
    // Rules over an inherited descriptor: a whole stream applies, a cut one never does.
    const overFd = (rendered: string) =>
      spawnSync("/bin/sh", ["-c", 'printf %s "$1" | "$2" --rules-fd 3 /bin/cat "$3" 3<&0', "sh", rendered, launcher, skill], {
        encoding: "utf8",
      });
    const streamed = overFd(granted);
    assert.equal(streamed.status, 0, streamed.stderr);
    assert.match(streamed.stdout, /PUBLIC-SKILL/);
    assert.equal(overFd(granted.slice(0, -1)).status, 97);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("confined launcher: RO /proc and install dirs read; sibling secret and writes stay denied", (t) => {
  const compiler = spawnSync("cc", ["--version"], { encoding: "utf8" });
  if (compiler.status !== 0) {
    t.skip("no C compiler for the real-artifact launcher probe");
    return;
  }
  // The fixture home must sit outside every read-write grant the rules render (root, tmpDir),
  // or the sibling-secret denial below would be masked by the wider grant.
  const home = mkdtempSync(join(process.cwd(), ".confinement-procprobe-"));
  try {
    const installDist = join(home, "install", "dist");
    mkdirSync(installDist, { recursive: true });
    mkdirSync(join(home, "tmp"));
    mkdirSync(join(home, "ws"), { recursive: true });
    mkdirSync(join(home, "state", "run"), { recursive: true });
    const codeFile = join(installDist, "main.js");
    const siblingSecret = join(home, "install", "secret.txt");
    writeFileSync(codeFile, "PUBLIC-CODE\n");
    writeFileSync(siblingSecret, "SIBLING-SECRET\n");
    const controlSocket = join(home, "state", "run", "control.sock");
    writeFileSync(controlSocket, "");
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    const abi = Number.parseInt(probe.stdout.trim(), 10);
    if (probe.status !== 0 || !Number.isInteger(abi)) {
      t.skip("Landlock unavailable on this host");
      return;
    }
    const input: ConfinementInput = {
      root: join(home, "ws"),
      stateDir: join(home, "state"),
      controlSocket,
      home,
      tmpDir: join(home, "tmp"),
      landlockAbi: abi,
      installReadDirs: [installDist],
    };
    const runWith = (rendered: string, argv: readonly string[]) => {
      const rulesPath = join(home, "rules.txt");
      writeFileSync(rulesPath, rendered);
      return spawnSync(launcher, [rulesPath, ...argv], { encoding: "utf8" });
    };
    const granted = renderConfinementRulesFile(rulesOf(input));
    const noProc = granted.replace("RO /proc\n", "");
    const noInstall = renderConfinementRulesFile(rulesOf({ ...input, installReadDirs: [] }));
    // The install subtree (the confined MCP child's code tree) reads only with its grant.
    const grantedCode = runWith(granted, ["/bin/cat", codeFile]);
    assert.equal(grantedCode.status, 0, grantedCode.stderr);
    assert.match(grantedCode.stdout, /PUBLIC-CODE/);
    const deniedCode = runWith(noInstall, ["/bin/cat", codeFile]);
    assert.notEqual(deniedCode.status, 0);
    assert.equal(deniedCode.stdout.includes("PUBLIC-CODE"), false);
    // Sibling files outside the granted subtree stay denied, and the grant is never writable.
    const deniedSecret = runWith(granted, ["/bin/cat", siblingSecret]);
    assert.notEqual(deniedSecret.status, 0);
    assert.equal(deniedSecret.stdout.includes("SIBLING-SECRET"), false);
    const deniedWrite = runWith(granted, ["/bin/sh", "-c", `echo x >> ${codeFile}`]);
    assert.notEqual(deniedWrite.status, 0);
    // procfs pid entries are dynamic: the RO subtree grant reads them, and without
    // the grant line the same read is denied. Skipped on hosts without procfs.
    if (existsSync("/proc/self/cgroup")) {
      const deniedProc = runWith(noProc, ["/bin/cat", "/proc/self/cgroup"]);
      assert.notEqual(deniedProc.status, 0);
      const grantedProc = runWith(granted, ["/bin/cat", "/proc/self/cgroup"]);
      assert.equal(grantedProc.status, 0, grantedProc.stderr);
      assert.ok(grantedProc.stdout.length > 0);
      const deniedProcWrite = runWith(granted, ["/bin/sh", "-c", "echo x > /proc/sys/kernel/hostname"]);
      assert.notEqual(deniedProcWrite.status, 0);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("confined launcher: write-deny RO / reads everywhere, writes union onto the RW set only", (t) => {
  const compiler = spawnSync("cc", ["--version"], { encoding: "utf8" });
  if (compiler.status !== 0) {
    t.skip("no C compiler for the real-artifact launcher probe");
    return;
  }
  // Fixture dirs mimic the host layout: a config-like tree and a settings-like tree sit
  // outside every RW grant, beneath the RO / subtree the model grants.
  const home = mkdtempSync(join(process.cwd(), ".confinement-writedenyprobe-"));
  const sharedTmpProbe = `/tmp/realm-writedeny-probe-${String(process.pid)}`;
  try {
    const ws = join(home, "ws");
    const stateDir = join(home, "state");
    const markerDir = join(stateDir, "hosts", "muse-ssh-active");
    const agentStateDir = join(home, ".local", "share", "muse");
    const museConfigDir = join(home, ".config", "muse");
    const realmConfigFile = join(home, ".config", "realm", "probe.txt");
    const settingsProbe = join(museConfigDir, "settings-probe.txt");
    const skillDir = join(home, ".claude", "skills", "demo");
    const skill = join(skillDir, "SKILL.md");
    const rulesMd = join(home, ".claude", "CLAUDE.md");
    const installDist = join(home, "install", "dist");
    const tmpDir = join(home, "tmp");
    for (const dir of [ws, tmpDir, join(stateDir, "run"), markerDir, agentStateDir, museConfigDir, skillDir, installDist]) {
      mkdirSync(dir, { recursive: true });
    }
    mkdirSync(join(home, ".config", "realm"), { recursive: true });
    writeFileSync(realmConfigFile, "CONFIG-PROBE\n");
    writeFileSync(settingsProbe, "SETTINGS-PROBE\n");
    writeFileSync(skill, "PUBLIC-SKILL\n");
    writeFileSync(rulesMd, "PUBLIC-RULES\n");
    writeFileSync(join(installDist, "main.js"), "PUBLIC-CODE\n");
    const controlSocket = join(stateDir, "run", "control.sock");
    writeFileSync(controlSocket, "");
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    const abi = Number.parseInt(probe.stdout.trim(), 10);
    if (probe.status !== 0 || !Number.isInteger(abi)) {
      t.skip("Landlock unavailable on this host");
      return;
    }
    const input: ConfinementInput = {
      root: ws,
      stateDir,
      controlSocket,
      home,
      tmpDir,
      museConfigDir,
      agentStateDir,
      museSshActiveDir: markerDir,
      startupReadFiles: [rulesMd, skill],
      installReadDirs: [installDist],
      writeDenyRootRead: true,
      landlockAbi: abi,
    };
    const runWith = (rendered: string, argv: readonly string[]) => {
      const rulesPath = join(home, "rules.txt");
      writeFileSync(rulesPath, rendered);
      return spawnSync(launcher, [rulesPath, ...argv], { encoding: "utf8" });
    };
    const granted = renderConfinementRulesFile(rulesOf(input));
    assert.equal(granted.includes("RO /\n"), true);
    assert.equal(granted.includes("FILE_RO"), false);
    const narrow = renderConfinementRulesFile(rulesOf({ ...input, writeDenyRootRead: false }));
    // Union semantics, reads: RO / reads the config-like file the narrow shape denies.
    // A confined read of a write-denied path succeeding is the model property, asserted here.
    const readConfig = runWith(granted, ["/bin/cat", realmConfigFile]);
    assert.equal(readConfig.status, 0, readConfig.stderr);
    const narrowReadConfig = runWith(narrow, ["/bin/cat", realmConfigFile]);
    assert.notEqual(narrowReadConfig.status, 0);
    // Startup and install reads ride RO / with no FILE_RO or install RO line at all.
    const readSkill = runWith(granted, ["/bin/cat", skill]);
    assert.equal(readSkill.status, 0, readSkill.stderr);
    const readCode = runWith(granted, ["/bin/cat", join(installDist, "main.js")]);
    assert.equal(readCode.status, 0, readCode.stderr);
    // Union semantics, writes: every RW subtree still writes beneath RO /, everything else denies.
    for (const target of [
      join(ws, "probe.txt"),
      join(markerDir, "probe.txt"),
      join(agentStateDir, "probe.txt"),
      join(tmpDir, "probe.txt"),
    ]) {
      const allowed = runWith(granted, ["/bin/sh", "-c", `echo x > ${target}`]);
      assert.equal(allowed.status, 0, `${target}: ${allowed.stderr}`);
    }
    const devNull = runWith(granted, ["/bin/sh", "-c", "echo x > /dev/null"]);
    assert.equal(devNull.status, 0, devNull.stderr);
    for (const target of [realmConfigFile, settingsProbe, join(museConfigDir, "new-file.txt"), join(stateDir, "probe.txt"), sharedTmpProbe]) {
      const denied = runWith(granted, ["/bin/sh", "-c", `echo x >> ${target}`]);
      assert.notEqual(denied.status, 0, `write unexpectedly allowed: ${target}`);
    }
    if (existsSync("/proc/self/stat")) {
      const readProc = runWith(granted, ["/bin/cat", "/proc/self/stat"]);
      assert.equal(readProc.status, 0, readProc.stderr);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(sharedTmpProbe, { force: true });
  }
});

void test("confined launcher: DEV /dev/tty restores the tolerated ENXIO path without a controlling terminal", (t) => {
  const compiler = spawnSync("cc", ["--version"], { encoding: "utf8" });
  if (compiler.status !== 0) {
    t.skip("no C compiler for the real-artifact launcher probe");
    return;
  }
  const setsidProbe = spawnSync("setsid", ["-w", "/bin/true"], { encoding: "utf8" });
  if (setsidProbe.status !== 0) {
    t.skip("no setsid for the no-controlling-terminal probe");
    return;
  }
  if (!existsSync("/dev/tty")) {
    t.skip("no /dev/tty device node on this host");
    return;
  }
  const home = mkdtempSync(join(process.cwd(), ".confinement-ttyprobe-"));
  try {
    const ws = join(home, "ws");
    const stateDir = join(home, "state");
    const museConfigDir = join(home, ".config", "muse");
    const tmpDir = join(home, "tmp");
    for (const dir of [ws, tmpDir, join(stateDir, "run"), museConfigDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const controlSocket = join(stateDir, "run", "control.sock");
    writeFileSync(controlSocket, "");
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    const abi = Number.parseInt(probe.stdout.trim(), 10);
    if (probe.status !== 0 || !Number.isInteger(abi)) {
      t.skip("Landlock unavailable on this host");
      return;
    }
    const baseInput: ConfinementInput = {
      root: ws,
      stateDir,
      controlSocket,
      home,
      tmpDir,
      museConfigDir,
      writeDenyRootRead: true,
      landlockAbi: abi,
    };
    const runOpeningTty = (rendered: string) => {
      const rulesPath = join(home, "rules.txt");
      writeFileSync(rulesPath, rendered);
      // setsid -w: a fresh session with no controlling terminal, so the confined
      // open answers ENXIO (tolerated by the agent) when the grant is present and
      // Landlock EACCES (fatal) when it is absent. The launcher itself must exec
      // either way — never its exit-97 confinement failure.
      return spawnSync(
        "setsid",
        ["-w", launcher, rulesPath, "/bin/sh", "-c", "exec 3<>/dev/tty"],
        { encoding: "utf8" },
      );
    };
    const granting = renderConfinementRulesFile(rulesOf(baseInput));
    const denied = runOpeningTty(granting.replace("DEV /dev/tty\n", ""));
    assert.notEqual(denied.status, 0);
    assert.notEqual(denied.status, 97, denied.stderr);
    assert.match(denied.stderr, /Permission denied/);
    const granted = runOpeningTty(granting);
    assert.notEqual(granted.status, 0);
    assert.notEqual(granted.status, 97, granted.stderr);
    assert.equal(granted.stderr.includes("landlock-launch:"), false, granted.stderr);
    assert.match(granted.stderr, /No such device or address/);
    assert.equal(granted.stderr.includes("Permission denied"), false, granted.stderr);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("confined launcher: a /dev/tty opened under confinement takes no device ioctl", (t) => {
  if (spawnSync("cc", ["--version"]).status !== 0 || spawnSync("script", ["-qec", "true", "/dev/null"]).status !== 0) {
    t.skip("needs a C compiler and util-linux script for a controlling terminal");
    return;
  }
  const home = mkdtempSync(join(process.cwd(), ".confinement-ioctlprobe-"));
  try {
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    if (probe.status !== 0 || !(Number.parseInt(probe.stdout.trim(), 10) >= 5)) {
      t.skip("device ioctl confinement needs Landlock ABI 5");
      return;
    }
    const rulesPath = join(home, "rules.txt");
    writeFileSync(rulesPath, "RO /\nRW /dev/tty\n");
    // stty -F opens the device itself, then asks for its attributes by ioctl.
    const run = spawnSync("script", ["-qec", `'${launcher}' '${rulesPath}' stty -F /dev/tty`, "/dev/null"], {
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0, run.stdout);
    assert.notEqual(run.status, 97, run.stdout);
    assert.match(run.stdout, /Permission denied/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("confined launcher: a /dev/tty opened under a DEV rule takes device ioctls", (t) => {
  if (spawnSync("cc", ["--version"]).status !== 0 || spawnSync("script", ["-qec", "true", "/dev/null"]).status !== 0) {
    t.skip("needs a C compiler and util-linux script for a controlling terminal");
    return;
  }
  const home = mkdtempSync(join(process.cwd(), ".confinement-devprobe-"));
  try {
    const launcher = join(home, "landlock-launch");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    if (build.status !== 0) {
      t.skip(`launcher compile failed: ${build.stderr.slice(0, 200)}`);
      return;
    }
    const probe = spawnSync(launcher, ["--probe-abi"], { encoding: "utf8" });
    if (probe.status !== 0 || !(Number.parseInt(probe.stdout.trim(), 10) >= 5)) {
      t.skip("device ioctl confinement needs Landlock ABI 5");
      return;
    }
    const rulesPath = join(home, "rules.txt");
    writeFileSync(rulesPath, "RO /\nDEV /dev/tty\n");
    // The same stty probe the RW rule refuses: under DEV the ioctl is granted on
    // the exact terminal file, so stty reads the attributes and exits cleanly.
    const run = spawnSync("script", ["-qec", `'${launcher}' '${rulesPath}' stty -F /dev/tty`, "/dev/null"], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stdout);
    assert.equal(run.stdout.includes("Permission denied"), false, run.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Asks for each injecting ioctl on inherited stdin, once more with a high bit set in the
// request word (the kernel reads 32 bits, so the filter must too), then for a harmless one.
const INJECTION_PROBE = `#include <errno.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <unistd.h>
static void ask(unsigned long request) {
  char byte = 'x';
  errno = 0;
  long answer = syscall(SYS_ioctl, 0, request, &byte);
  printf("%ld %d\\n", answer, errno);
}
int main(void) {
  int waiting = 0;
  ask(TIOCSTI);
  ask(TIOCLINUX);
  ask((1UL << 32) | TIOCSTI);
  printf("%d\\n", ioctl(0, FIONREAD, &waiting));
  return 0;
}
`;

void test("confined launcher: terminal input injection is refused on an inherited descriptor", (t) => {
  if (spawnSync("cc", ["--version"]).status !== 0) {
    t.skip("no C compiler for the real-artifact launcher probe");
    return;
  }
  const home = mkdtempSync(join(process.cwd(), ".confinement-stiprobe-"));
  try {
    const launcher = join(home, "landlock-launch");
    const probe = join(home, "probe");
    const source = join(process.cwd(), "src/host/confinement/landlock-launch/landlock-launch.c");
    writeFileSync(join(home, "probe.c"), INJECTION_PROBE);
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", launcher, source], { encoding: "utf8" });
    const probeBuild = spawnSync("cc", ["-O2", "-o", probe, join(home, "probe.c")], { encoding: "utf8" });
    if (build.status !== 0 || probeBuild.status !== 0) {
      t.skip(`probe compile failed: ${(build.stderr + probeBuild.stderr).slice(0, 200)}`);
      return;
    }
    if (spawnSync(launcher, ["--probe-abi"]).status !== 0) {
      t.skip("no Landlock on this kernel");
      return;
    }
    const rulesPath = join(home, "rules.txt");
    writeFileSync(rulesPath, "RO /\n");
    const run = spawnSync(launcher, [rulesPath, probe], { encoding: "utf8", input: "" });
    assert.equal(run.status, 0, run.stderr);
    // EPERM (1) from the filter; without it a pipe answers ENOTTY (25).
    assert.equal(run.stdout, "-1 1\n-1 1\n-1 1\n0\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
