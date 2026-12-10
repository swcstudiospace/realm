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
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp"]);
  assert.deepEqual(rules.readOnly, ["/usr", "/bin", "/lib", "/lib64", "/etc", "/opt", MUSE_CONFIG_DIR]);
  assert.deepEqual(rules.connect, [CONTROL_SOCKET]);
  assert.deepEqual(rules.refer, [
    "/",
    "/home",
    "/home/alice",
    "/home/alice/projects",
    "/home/alice/.config",
    "/home/alice/.local",
    "/home/alice/.local/state",
    "/home/alice/.local/state/realm",
    "/home/alice/.local/state/realm/run",
  ]);
});

void test("confinement rules: read-write is the root subtree and /tmp only", () => {
  const rules = rulesOf(BASE_INPUT);
  for (const writable of rules.readWrite) {
    assert.ok(writable === ROOT || writable === "/tmp", `unexpected writable path: ${writable}`);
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

void test("confinement rules: unix CONNECT needs Landlock ABI 5 or later", () => {
  assert.equal(LANDLOCK_ABI_UNIX_CONNECT_MIN, 5);
  const result = buildConfinementRules({ ...BASE_INPUT, landlockAbi: 4 });
  assert.equal(result.available, false);
  assert.match(result.reason, /ABI 4/);
  assert.match(result.reason, /CONNECT/);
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
  assert.deepEqual(rules.readWrite, [ROOT, "/tmp"]);
});

void test("confinement rules file: one KIND path line per grant, newline terminated", () => {
  const rendered = renderConfinementRulesFile(rulesOf(BASE_INPUT));
  assert.equal(rendered.endsWith("\n"), true);
  const lines = rendered.slice(0, -1).split("\n");
  for (const line of lines) {
    assert.match(line, /^(RW|RO|REFER|CONNECT) \//);
  }
  assert.equal(lines.includes(`RW ${ROOT}`), true);
  assert.equal(lines.includes(`RO ${MUSE_CONFIG_DIR}`), true);
  assert.equal(lines.includes(`CONNECT ${CONTROL_SOCKET}`), true);
  assert.equal(lines.includes("REFER /"), true);
});

void test("confinement rules: malformed inputs throw SchemaInvalidError", () => {
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, root: "relative/alpha" }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, root: "/home/alice/pro\njects" }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, landlockAbi: -1 }), SchemaInvalidError);
  assert.throws(() => buildConfinementRules({ ...BASE_INPUT, landlockAbi: 4.5 }), SchemaInvalidError);
});
