// Confinement rules with directory grants (Realm for AI Surfaces): an owner-granted
// directory joins the ruleset at its scope — a read-write grant one RW line, a read-only
// grant one RO line, REFER on its ancestors — and a grant that touches anything protected
// makes the whole ruleset unavailable, so the session does not launch. The pre-grant
// grant set (the F1–F3 exception lines included) is undisturbed when no grant applies.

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
const MUSE_CONFIG_DIR = "/home/alice/.config/muse";
const AGENT_BIN_DIR = "/home/alice/.local/bin";
const AGENT_STATE_DIR = "/home/alice/.local/share/muse";
const ACTIVE_DIR = `${STATE_DIR}/hosts/muse-ssh-active`;
const OTHER = "/home/alice/projects/beta";
const THIRD = "/srv/repos/gamma";

const BASE_INPUT: ConfinementInput = {
  root: ROOT,
  stateDir: STATE_DIR,
  controlSocket: CONTROL_SOCKET,
  home: HOME,
  tmpDir: "/tmp/realm-ssh-tmp-a1",
  museConfigDir: MUSE_CONFIG_DIR,
  agentBinDir: AGENT_BIN_DIR,
  agentStateDir: AGENT_STATE_DIR,
  museSshActiveDir: ACTIVE_DIR,
  landlockAbi: LANDLOCK_ABI_UNIX_CONNECT_MIN,
  landlockConnectUnix: true,
};

function rulesOf(input: ConfinementInput): ConfinementRules {
  const result = buildConfinementRules(input);
  if (!result.available) {
    assert.fail(`expected available confinement, got unavailable: ${result.reason}`);
  }
  return result.rules;
}

function unavailable(input: ConfinementInput): string {
  const result = buildConfinementRules(input);
  if (result.available) {
    assert.fail("expected unavailable confinement");
  }
  return result.reason;
}

void test("a read-only grant joins readOnly, a read-write grant joins readWrite, and both gain REFER ancestors", () => {
  const rules = rulesOf({
    ...BASE_INPUT,
    additionalDirs: [
      { path: OTHER, scope: "read-only" },
      { path: THIRD, scope: "read-write" },
    ],
  });
  assert.ok(rules.readOnly.includes(OTHER));
  assert.equal(rules.readWrite.includes(OTHER), false);
  assert.ok(rules.readWrite.includes(THIRD));
  assert.equal(rules.readOnly.includes(THIRD), false);
  for (const ancestor of ["/home/alice/projects", "/srv", "/srv/repos"]) {
    assert.ok(rules.refer.includes(ancestor), ancestor);
  }
  const rendered = renderConfinementRulesFile(rules);
  assert.match(rendered, new RegExp(`^RO ${OTHER}$`, "m"));
  assert.match(rendered, new RegExp(`^RW ${THIRD}$`, "m"));
});

void test("the pre-grant lines are undisturbed: the exception grants keep their exact places", () => {
  const base = rulesOf(BASE_INPUT);
  const granted = rulesOf({ ...BASE_INPUT, additionalDirs: [{ path: OTHER, scope: "read-write" }] });
  assert.deepEqual(
    granted.readWrite.filter((path) => path !== OTHER),
    base.readWrite,
  );
  assert.deepEqual(granted.readOnly, base.readOnly);
  assert.deepEqual(granted.connect, base.connect);
  assert.deepEqual(granted.listOnly, base.listOnly);
  assert.deepEqual(granted.fileReadOnly, base.fileReadOnly);
  assert.deepEqual(
    granted.refer.filter((path) => !base.refer.includes(path)),
    [],
    "the grant's ancestors were already the root's ancestors here",
  );
});

void test("a grant inside the root adds no RW or RO line; a grant containing the root makes the rules unavailable", () => {
  const base = rulesOf(BASE_INPUT);
  const inside = rulesOf({ ...BASE_INPUT, additionalDirs: [{ path: `${ROOT}/sub`, scope: "read-write" }] });
  assert.deepEqual(inside.readWrite, base.readWrite, "the root's own grant already covers the inside grant");
  assert.deepEqual(inside.readOnly, base.readOnly);
  // REFER alone grows: the inside grant's ancestors include the root itself, which the
  // root's own ancestor list stops one short of. REFER on an already-writable root widens
  // nothing.
  assert.deepEqual(inside.refer, [...base.refer, ROOT]);
  const reason = unavailable({ ...BASE_INPUT, additionalDirs: [{ path: "/home/alice/projects", scope: "read-write" }] });
  assert.match(reason, /contains the writable root/);
  const atRoot = rulesOf({ ...BASE_INPUT, additionalDirs: [{ path: ROOT, scope: "read-write" }] });
  assert.deepEqual(atRoot.readWrite, base.readWrite, "a grant of the root itself dedupes to the root's own line");
  assert.deepEqual(atRoot.refer, base.refer);
});

void test("a grant overlapping any protected path makes the rules unavailable, in either direction", () => {
  const protectedPaths: readonly string[] = [
    STATE_DIR,
    `${STATE_DIR}/audit`,
    MUSE_CONFIG_DIR,
    `${MUSE_CONFIG_DIR}/settings`,
    AGENT_BIN_DIR,
    AGENT_STATE_DIR,
    ACTIVE_DIR,
    "/home/alice/.local/state",
    "/home/alice/.config",
    "/home/alice/.local",
  ];
  for (const path of protectedPaths) {
    const reason = unavailable({ ...BASE_INPUT, additionalDirs: [{ path, scope: "read-only" }] });
    assert.match(reason, /granted directory/, path);
  }
  const socketReason = unavailable({ ...BASE_INPUT, additionalDirs: [{ path: `${STATE_DIR}/run`, scope: "read-write" }] });
  assert.match(socketReason, /control socket|state directory/);
});

void test("overlapping grants compose to the narrower scope at the ruleset too", () => {
  const rules = rulesOf({
    ...BASE_INPUT,
    additionalDirs: [
      { path: OTHER, scope: "read-only" },
      { path: `${OTHER}/sub`, scope: "read-write" },
    ],
  });
  assert.ok(rules.readOnly.includes(`${OTHER}/sub`), "the contained grant takes the containing grant's read-only scope");
  assert.equal(rules.readWrite.includes(`${OTHER}/sub`), false);
});

void test("one directory granted in both scopes is read-only at the ruleset", () => {
  const rules = rulesOf({
    ...BASE_INPUT,
    additionalDirs: [
      { path: OTHER, scope: "read-write" },
      { path: OTHER, scope: "read-only" },
    ],
  });
  assert.ok(rules.readOnly.includes(OTHER));
  assert.equal(rules.readWrite.includes(OTHER), false);
});

void test("under write-deny a read-only grant adds no line and a read-write grant stays the only added write", () => {
  const input: ConfinementInput = { ...BASE_INPUT, writeDenyRootRead: true };
  const rules = rulesOf({
    ...input,
    additionalDirs: [
      { path: OTHER, scope: "read-only" },
      { path: THIRD, scope: "read-write" },
    ],
  });
  assert.deepEqual(rules.readOnly, ["/"]);
  assert.deepEqual(rules.readWrite.filter((path) => path !== THIRD), rulesOf(input).readWrite);
  assert.ok(rules.readWrite.includes(THIRD));
});

void test("a read-write grant over realm's install, temporary or startup paths makes the rules unavailable; read-only does not", () => {
  const input: ConfinementInput = {
    ...BASE_INPUT,
    writeDenyRootRead: true,
    installReadDirs: [`${THIRD}/dist`],
    startupReadFiles: [`${HOME}/.claude/CLAUDE.md`],
  };
  for (const path of [THIRD, `${THIRD}/dist/src`, "/tmp/realm-ssh-tmp-a1", `${HOME}/.claude`]) {
    assert.match(unavailable({ ...input, additionalDirs: [{ path, scope: "read-write" }] }), /install, temporary or startup|shared \/tmp/, path);
  }
  rulesOf({ ...input, additionalDirs: [{ path: THIRD, scope: "read-only" }] });
});

void test("a malformed grant input is a schema refusal, never a weaker ruleset", () => {
  assert.throws(
    () => buildConfinementRules({ ...BASE_INPUT, additionalDirs: [{ path: "relative", scope: "read-only" }] }),
    SchemaInvalidError,
  );
  assert.throws(
    () =>
      buildConfinementRules({
        ...BASE_INPUT,
        additionalDirs: [{ path: OTHER, scope: "write" as never }],
      }),
    SchemaInvalidError,
  );
});
