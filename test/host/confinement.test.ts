import { test } from "node:test";
import assert from "node:assert/strict";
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

const BASE_INPUT: ConfinementInput = {
  root: ROOT,
  stateDir: STATE_DIR,
  controlSocket: CONTROL_SOCKET,
  home: HOME,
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
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp", "/dev/null", "/dev/tty"]);
  assert.deepEqual(rules.readOnly, ["/usr", "/bin", "/lib", "/lib64", "/etc", "/opt", MUSE_CONFIG_DIR]);
  assert.deepEqual(rules.connect, [CONTROL_SOCKET]);
  assert.deepEqual(rules.listOnly, ["/"]);
  assert.deepEqual(rules.fileReadOnly, ["/home/alice/.claude/CLAUDE.md"]);
  assert.deepEqual(rules.refer, [
    "/",
    "/home",
    "/home/alice",
    "/home/alice/projects",
    "/dev",
    "/home/alice/.config",
    "/home/alice/.local",
    "/home/alice/.local/state",
    "/home/alice/.local/state/realm",
    "/home/alice/.local/state/realm/run",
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

void test("confinement rules: read-write is the root subtree, /tmp and the two device files only", () => {
  const rules = rulesOf(BASE_INPUT);
  for (const writable of rules.readWrite) {
    assert.ok(
      writable === ROOT || writable === "/tmp" || writable === "/dev/null" || writable === "/dev/tty",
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

void test("confinement rules: unix CONNECT needs Landlock ABI 5 or later", () => {
  assert.equal(LANDLOCK_ABI_UNIX_CONNECT_MIN, 5);
  const atMin = availableOf(BASE_INPUT);
  assert.deepEqual(atMin.rules.connect, [CONTROL_SOCKET]);
  assert.equal(atMin.landlockAbi, LANDLOCK_ABI_UNIX_CONNECT_MIN);
  assert.equal(atMin.connect, true);
});

void test("confinement rules: ABI above 5 builds exactly the ABI 5 rules", () => {
  const atMin = rulesOf(BASE_INPUT);
  const above = availableOf({ ...BASE_INPUT, landlockAbi: 7 });
  assert.deepEqual(above.rules, atMin);
  assert.equal(renderConfinementRulesFile(above.rules), renderConfinementRulesFile(atMin));
  assert.equal(above.connect, true);
});

void test("confinement rules: ABI below 5 adapts — identical rules minus the CONNECT leg, profile surfaced", () => {
  const result = availableOf({ ...BASE_INPUT, landlockAbi: 4 });
  // The reduced profile is surfaced on the result, never silent.
  assert.equal(result.landlockAbi, 4);
  assert.equal(result.connect, false);
  assert.deepEqual(result.rules.connect, []);
  // Every other grant is byte-for-byte the ABI >= 5 grant set.
  const full = rulesOf(BASE_INPUT);
  assert.deepEqual(result.rules.readWrite, full.readWrite);
  assert.deepEqual(result.rules.readOnly, full.readOnly);
  assert.deepEqual(result.rules.refer, full.refer);
  const rendered = renderConfinementRulesFile(result.rules);
  assert.equal(rendered.includes("CONNECT"), false);
  assert.equal(rendered, renderConfinementRulesFile(full).replace(`CONNECT ${CONTROL_SOCKET}\n`, ""));
});

void test("confinement rules: ABI >= 5 with the CONNECT right probed present keeps the leg at any higher ABI", () => {
  const above = availableOf({ ...BASE_INPUT, landlockAbi: 8, landlockConnectUnix: true });
  assert.equal(above.landlockAbi, 8);
  assert.equal(above.connect, true);
  assert.deepEqual(above.rules, rulesOf(BASE_INPUT));
});

void test("confinement rules: ABI >= 5 without the CONNECT right adapts — identical rules minus the CONNECT leg, profile surfaced", () => {
  // The Texas shape: kernel 7.0 reports ABI 8 but mainline Landlock implements no
  // unix-socket CONNECT right, so the probe reports the right absent. Inferring the
  // right from the ABI number would build rules whose ruleset creation the kernel
  // refuses with EINVAL; the leg is dropped instead, exactly as on an ABI < 5 host.
  const result = availableOf({ ...BASE_INPUT, landlockAbi: 8, landlockConnectUnix: false });
  assert.equal(result.landlockAbi, 8);
  assert.equal(result.connect, false);
  assert.deepEqual(result.rules.connect, []);
  const full = rulesOf(BASE_INPUT);
  assert.deepEqual(result.rules.readWrite, full.readWrite);
  assert.deepEqual(result.rules.readOnly, full.readOnly);
  assert.deepEqual(result.rules.refer, full.refer);
  const rendered = renderConfinementRulesFile(result.rules);
  assert.equal(rendered.includes("CONNECT"), false);
  assert.equal(rendered, renderConfinementRulesFile(full).replace(`CONNECT ${CONTROL_SOCKET}\n`, ""));
  // The reduced grant set is byte-for-byte the ABI < 5 grant set.
  const belowMin = availableOf({ ...BASE_INPUT, landlockAbi: 4 });
  assert.deepEqual(result.rules, belowMin.rules);
});

void test("confinement rules: no probe result on an ABI >= 5 host drops the leg (the right is never inferred)", () => {
  const result = availableOf({
    root: ROOT,
    stateDir: STATE_DIR,
    controlSocket: CONTROL_SOCKET,
    home: HOME,
    museConfigDir: MUSE_CONFIG_DIR,
    landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  });
  assert.equal(result.landlockAbi, LANDLOCK_ABI_UNIX_CONNECT_MIN);
  assert.equal(result.connect, false);
  assert.deepEqual(result.rules.connect, []);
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
    landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  });
  assert.equal(rules.readOnly.includes(MUSE_CONFIG_DIR), true);
});

void test("confinement rules: trailing slashes normalize away", () => {
  const rules = rulesOf({ ...BASE_INPUT, root: `${ROOT}/` });
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp", "/dev/null", "/dev/tty"]);
});

void test("confinement rules file: one KIND path line per grant, newline terminated", () => {
  const rendered = renderConfinementRulesFile(rulesOf(BASE_INPUT));
  assert.equal(rendered.endsWith("\n"), true);
  const lines = rendered.slice(0, -1).split("\n");
  for (const line of lines) {
    assert.match(line, /^(RW|RO|REFER|LIST|FILE_RO|CONNECT) \//);
  }
  assert.equal(lines.includes(`RW ${ROOT}`), true);
  assert.equal(lines.includes(`RO ${MUSE_CONFIG_DIR}`), true);
  assert.equal(lines.includes(`CONNECT ${CONTROL_SOCKET}`), true);
  assert.equal(lines.includes("REFER /"), true);
  assert.equal(lines.includes("LIST /"), true);
  assert.equal(lines.includes("FILE_RO /home/alice/.claude/CLAUDE.md"), true);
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
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp", "/dev/null", "/dev/tty", AGENT_STATE_DIR]);
  assert.deepEqual(rules.readOnly, [
    "/usr",
    "/bin",
    "/lib",
    "/lib64",
    "/etc",
    "/opt",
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
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp", "/dev/null", "/dev/tty", MUSE_SSH_ACTIVE_DIR]);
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
  // instead of exiting cleanly (muse-bin 1.5.0, strace + crash-report evidence).
  assert.equal(rules.readWrite.includes("/dev/tty"), true);
  assert.equal(rules.readWrite.includes("/dev"), false);
  // /dev needs REFER (traversal) so Landlock can reach the device files.
  assert.equal(rules.refer.includes("/dev"), true);
  assert.deepEqual(
    rules.readWrite.filter((writable) => writable.startsWith("/dev")),
    ["/dev/null", "/dev/tty"],
  );
  // Every existing grant is unchanged alongside the device file.
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp", "/dev/null", "/dev/tty", AGENT_STATE_DIR, MUSE_SSH_ACTIVE_DIR]);
  assert.equal(rules.readOnly.includes(AGENT_BIN_DIR), true);
  assert.equal(rules.readWrite.includes(AGENT_BIN_DIR), false);
  const rendered = renderConfinementRulesFile(rules);
  assert.equal(rendered.includes("RW /dev/null\n"), true);
  assert.equal(rendered.includes("RW /dev/tty\n"), true);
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
