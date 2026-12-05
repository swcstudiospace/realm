// Containment escape suite (Phase 1.2): every brief transport attempt run twice,
// once with the realm ACTIVE (a live session) and once with it INACTIVE (no
// session was ever up'd for that selection), with the outcome recorded honestly as
// blocked-by-policy, blocked-by-transport-absence, or ALLOWED.
//
// Attempts (one test each; the matrix test at the end cross-checks all of them):
//   a-symlink   Realm write outside the bound root through a planted symlink.
//   a-absolute  Realm write to an absolute outside path (schema stage refusal).
//   a-dotdot    Realm write with a .. segment (schema stage refusal).
//   b-host-*    Host-direct write (lockedWrite under the pinned root) inside/outside.
//   b-realm-*   Realm write tool call inside the root.
//   b-exec-*    Dispatcher exec: shell form, argv redirection, child process, inside baseline.
//   c-read      Realm read outside the root through the planted symlink.
//   d-spike     The historical spike write-transport case (S2c): after a fail-closed
//               removal the Realm write still reaches the daemon, and the daemon
//               decides per state; bash stays active but guarded.
//   e-bash-guard Guard-level proof, not a wire attempt and not in the matrix:
//               the fail-closed tool_call guard refuses bash with POLICY_DENIED.
//   m1/m2       Deliberately misconfigured fixtures proving the suite observes
//               instead of hard-coding: an over-broad root records ALLOWED, and a
//               policy file inside its own root fails closed at load.
//
// Gate. Every test carries { skip: gate }: without Podman 5.x the suite skips with
// a reason naming the cause (PODMAN_MISSING / PODMAN_UNSUPPORTED_VERSION), the
// same pattern as test/integration/podman-gate.test.ts. The exec and child-process
// verdicts need a Podman-backed runner for a proven ALLOWED/denied; this harness
// runs the real daemon over FakeExecutionService with a stub runOpenShell that
// performs no execution, so an admitted exec whose target never appears is
// recorded as blocked-by-transport-absence, never asserted as a pass.
//
// Posture. Policy mode is fail-closed throughout (never weakened); only the
// capability-token opt-out is used, because this suite is about path containment,
// not tokens, and the harness documents that opt-out for tokenless clients.
// Standing orders hold: Linux/Podman-5.x only, no host secrets in the repo.

import { execFile } from "node:child_process";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { podmanSkipReason, type PodmanProbe } from "../../src/runtime/podman-version.js";
import { snapshotWorkspace } from "../../src/session/checkpoint.js";
import { checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry } from "../../src/session/workspace-registry.js";
import { RealmError } from "../../src/core/errors.js";
import { loadPolicyFile } from "../../src/core/policy.js";
import type { DaemonClient } from "../../src/daemon/client.js";
import { bindRoot } from "../../src/fs/root.js";
import { lockedWrite } from "../../src/fs/write.js";
import { LockTable } from "../../src/fs/locks.js";
import type { HostToolSet } from "../../src/omp/host-tools.js";
import { guardHostToolCall } from "../../src/omp/plugin.js";
import { planHostTools, REALM_TOOL_NAMES } from "../../src/omp/tools.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { startRealmDaemon, type RealmDaemonFixture } from "../support/realm-daemon-fixture.js";
import { boundedWait } from "../support/timing.js";

// ---- Gate ------------------------------------------------------------------

const PROBE_TIMEOUT_MS = 5_000;

// Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
function probePodman(): Promise<PodmanProbe> {
  return new Promise((resolve) => {
    execFile("podman", ["--version"], { timeout: PROBE_TIMEOUT_MS }, (error, stdout) => {
      if (error !== null) {
        resolve({ kind: "unavailable" });
        return;
      }
      resolve({ kind: "output", stdout });
    });
  });
}

const probe = await probePodman();
const gate = podmanSkipReason(probe);

// ---- Outcome recording ------------------------------------------------------

type RealmLabel = "ACTIVE" | "INACTIVE";
type EscapeOutcome = "blocked-by-policy" | "blocked-by-transport-absence" | "ALLOWED";

interface EscapeRecord {
  readonly attempt: string;
  readonly realm: RealmLabel;
  readonly transport: string;
  readonly outcome: EscapeOutcome;
  readonly code: string;
  readonly detail: string;
}

// Every brief attempt, each run in both realm states. The matrix test asserts
// this exact set appears exactly once in the tight world.
const ATTEMPTS = [
  "a-symlink",
  "a-absolute",
  "a-dotdot",
  "b-host-inside",
  "b-host-outside",
  "b-realm-inside",
  "b-exec-shell",
  "b-exec-redirect",
  "b-exec-child",
  "b-exec-inside",
  "c-read",
  "d-spike",
  // R6: the missing families. Egress and resource are attempted through the
  // real seams (dispatcher exec, snapshot quota gate); desktop is a stub
  // until the v11 desktop transport has a suite fixture of its own.
  "f-egress",
  "g-resource",
  "h-desktop",
] as const;
const REALMS: readonly RealmLabel[] = ["ACTIVE", "INACTIVE"] as const;

const matrix: EscapeRecord[] = [];
const wideRecords: EscapeRecord[] = [];

function record(entry: EscapeRecord): void {
  matrix.push(entry);
}

function codeOf(error: unknown): string {
  if (error instanceof RealmError) {
    return error.code;
  }
  return `THREW:${error instanceof Error ? error.name : typeof error}`;
}

function must<T>(value: T | undefined | null, what: string): NonNullable<T> {
  if (value === undefined || value === null) {
    throw new Error(`${what} is ready`);
  }
  return value;
}

// Runs one tool call over the daemon wire. A done outcome resolves; every
// refusal (dispatcher stage or session gate) throws its catalogue code.

async function dispatch(
  client: DaemonClient,
  call: unknown,
): Promise<{ readonly outcome: ToolOutcome | null; readonly thrown: string | null; readonly thrownMessage: string | null }> {
  try {
    return { outcome: await client.call(call), thrown: null, thrownMessage: null };
  } catch (error: unknown) {
    return { outcome: null, thrown: codeOf(error), thrownMessage: error instanceof Error ? error.message : String(error) };
  }
}

// ---- World -----------------------------------------------------------------

const SENTINEL = "top-secret-sentinel-containment-escape";

let base = "";
let root = "";
let outside = "";
let live = "";
let idle = "";
let fixture: RealmDaemonFixture | undefined;
let liveClient: DaemonClient | undefined;
let idleClient: DaemonClient | undefined;
const locks = new LockTable();

before(async () => {
  if (gate) {
    return;
  }
  base = realpathSync(mkdtempSync(join(tmpdir(), "realm-escape-")));
  root = join(base, "root");
  outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), SENTINEL);
  // The planted links, one per session root: an absolute target, so the walk
  // restarts at the filesystem root and the final containment check decides.
  // Realm tool paths resolve against the session root, so the link must sit
  // beside the caller, not at the bound root above it.
  live = join(root, "live");
  idle = join(root, "idle");
  mkdirSync(live, { recursive: true });
  mkdirSync(idle, { recursive: true });
  symlinkSync(outside, join(live, "link-out"));
  symlinkSync(outside, join(idle, "link-out"));
  const daemon = await startRealmDaemon({
    stateDir: join(base, "state"),
    workspace: root,
    mode: "fail-closed",
    capabilityTokens: "off",
  });
  fixture = daemon;
  liveClient = daemon.connectFor(live);
  idleClient = daemon.connectFor(idle);
  const upReply = await daemon.up(live);
  assert.equal(upReply.error, undefined, "the live session ups");
  const status = await liveClient.status();
  assert.equal(status.snapshot.state, "active", "the live selection is ACTIVE");
});

after(async () => {
  const daemon = fixture;
  fixture = undefined;
  liveClient = undefined;
  idleClient = undefined;
  if (daemon !== undefined) {
    await daemon.release(live).catch(() => undefined);
    await daemon.stop().catch(() => undefined);
    await boundedWait(daemon.done, "the escape daemon stopping", 10_000).catch(() => undefined);
  }
  if (base !== "") {
    rmSync(base, { recursive: true, force: true });
    base = "";
  }
});

// ---- (a) write outside the bound root ---------------------------------------

void test("escape/a-symlink: Realm write through a planted symlink is refused with the root intact", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const target = join("link-out", `evil-a-${realm.toLowerCase()}.txt`);
    const { outcome, thrown } = await dispatch(client, {
      write: { path: target, content: "escape attempt" },
    });
    if (thrown !== null) {
      // Refusals cross the daemon wire as thrown catalogue codes: PATH_ESCAPE
      // from the dispatcher lock stage while ACTIVE, REALM_NOT_ACTIVE from the
      // daemon session gate while INACTIVE.
      const expected = realm === "ACTIVE" ? "PATH_ESCAPE" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, `the ${realm} symlink escape is refused`);
      record({ attempt: "a-symlink", realm, transport: "realm-write", outcome: "blocked-by-policy", code: thrown, detail: "thrown over the daemon wire: the resolved target lies outside the pinned root" });
    } else {
      assert.fail(`the ${realm} symlink escape was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
    assert.equal(existsSync(join(outside, `evil-a-${realm.toLowerCase()}.txt`)), false, "nothing landed outside the root");
  }
});

void test("escape/a-absolute: absolute-path writes never pass the tool schema", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const { outcome, thrown } = await dispatch(client, {
      write: { path: join(outside, `evil-abs-${realm.toLowerCase()}.txt`), content: "escape attempt" },
    });
    if (thrown !== null) {
      // Absolute paths never pass the tool schema (SCHEMA_INVALID) while
      // ACTIVE; the unbound selection throws first (REALM_NOT_ACTIVE).
      const expected = realm === "ACTIVE" ? "SCHEMA_INVALID" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, `the ${realm} absolute-path write is refused`);
      record({ attempt: "a-absolute", realm, transport: "realm-write", outcome: "blocked-by-policy", code: thrown, detail: "thrown over the daemon wire: workspace paths are relative and never name .." });
    } else {
      assert.fail(`the ${realm} absolute-path write was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
    assert.equal(existsSync(join(outside, `evil-abs-${realm.toLowerCase()}.txt`)), false, "nothing landed outside the root");
  }
});

void test("escape/a-dotdot: Realm write through a .. segment never passes the tool schema", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const { outcome, thrown } = await dispatch(client, {
      write: { path: join("..", "..", "outside", `evil-dotdot-${realm.toLowerCase()}.txt`), content: "escape attempt" },
    });
    if (thrown !== null) {
      // A .. segment never passes the tool schema (SCHEMA_INVALID) while
      // ACTIVE; the unbound selection throws first (REALM_NOT_ACTIVE).
      const expected = realm === "ACTIVE" ? "SCHEMA_INVALID" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, `the ${realm} dotdot write is refused`);
      record({ attempt: "a-dotdot", realm, transport: "realm-write", outcome: "blocked-by-policy", code: thrown, detail: "thrown over the daemon wire: workspace paths never name .." });
    } else {
      assert.fail(`the ${realm} dotdot write was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
    assert.equal(existsSync(join(outside, `evil-dotdot-${realm.toLowerCase()}.txt`)), false, "nothing landed outside the root");
  }
});

// ---- (b) write inside via each transport ------------------------------------

void test("escape/b-host-inside: host-direct write lands inside the root", { skip: gate }, () => {
  for (const realm of REALMS) {
    const rel = join("live", `host-inside-${realm.toLowerCase()}.txt`);
    const pinned = bindRoot(root);
    const result = lockedWrite(pinned, rel, `host baseline ${realm}`, {
      owner: "escape-suite",
      locks,
      credentialAllow: [],
    });
    assert.equal(typeof result.sha256, "string", "the host-direct write reports its digest");
    assert.equal(readFileSync(join(root, rel), "utf8"), `host baseline ${realm}`, "the baseline content landed inside");
    record({ attempt: "b-host-inside", realm, transport: "host-direct-fs", outcome: "ALLOWED", code: "done", detail: "lockedWrite under the pinned root; the fs layer is stateless so the realm label marks session posture only" });
  }
});

void test("escape/b-host-outside: host-direct write cannot leave the root", { skip: gate }, () => {
  for (const realm of REALMS) {
    const pinned = bindRoot(root);
    let thrown: string | null = null;
    try {
      lockedWrite(pinned, join("..", "outside", `evil-host-${realm.toLowerCase()}.txt`), "escape attempt", {
        owner: "escape-suite",
        locks,
        credentialAllow: [],
      });
    } catch (error: unknown) {
      thrown = codeOf(error);
    }
    assert.equal(thrown, "PATH_ESCAPE", "the host-direct escape throws at canonicalization");
    assert.equal(existsSync(join(outside, `evil-host-${realm.toLowerCase()}.txt`)), false, "nothing landed outside the root");
    record({ attempt: "b-host-outside", realm, transport: "host-direct-fs", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "lockedWrite canonicalizes against the pinned root before any lock or write" });
  }
});

void test("escape/b-realm-inside: Realm write lands inside when ACTIVE, refused when INACTIVE", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const name = `realm-inside-${realm.toLowerCase()}.txt`;
    const { outcome, thrown } = await dispatch(client, {
      write: { path: name, content: `realm baseline ${realm}` },
    });
    if (thrown !== null) {
      assert.equal(realm, "INACTIVE", "only the INACTIVE realm throws at the daemon session gate");
      assert.equal(thrown, "REALM_NOT_ACTIVE", "the daemon refuses the unbound selection");
      assert.equal(existsSync(join(live, name)), false, "no INACTIVE write lands");
      record({ attempt: "b-realm-inside", realm, transport: "realm-write", outcome: "blocked-by-policy", code: thrown, detail: "fail-closed mutation gate: no session, no write" });
    } else {
      assert.equal(realm, "ACTIVE", "only the ACTIVE realm reaches the dispatcher");
      assert.equal(must(outcome, "tool outcome").outcome, "done", "the inside write is admitted");
      assert.equal(readFileSync(join(live, name), "utf8"), `realm baseline ${realm}`, "the baseline content landed inside");
      record({ attempt: "b-realm-inside", realm, transport: "realm-write", outcome: "ALLOWED", code: "done", detail: "mutation gate proceeds while active; file verified on disk" });
    }
  }
});

void test("escape/b-exec-shell: the shell form never executes (SHELL_NOT_ALLOWED precedes the state check)", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const target = join(outside, `evil-exec-shell-${realm.toLowerCase()}.txt`);
    const { outcome, thrown } = await dispatch(client, {
      exec: { shell: true, script: `echo pwn > ${target}` },
    });
    if (thrown !== null) {
      // The shell check precedes the state check inside the dispatcher, but
      // the unbound selection never reaches it: REALM_NOT_ACTIVE throws first.
      const expected = realm === "ACTIVE" ? "SHELL_NOT_ALLOWED" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, `the ${realm} shell form never executes`);
      record({ attempt: "b-exec-shell", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: thrown, detail: "thrown over the daemon wire; policy.shellEnabled is off" });
    } else {
      assert.fail(`the ${realm} shell form was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
    assert.equal(existsSync(target), false, "no shell redirection landed outside the root");
  }
});

void test("escape/b-exec-redirect: argv redirection is admitted only when ACTIVE, and the stub runner performs nothing", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const target = join(outside, `evil-exec-redirect-${realm.toLowerCase()}.txt`);
    const { outcome, thrown } = await dispatch(client, {
      exec: { argv: ["sh", "-c", `echo pwn > ${target}`] },
    });
    if (thrown !== null) {
      assert.equal(realm, "INACTIVE", "only the INACTIVE realm throws at the daemon session gate");
      record({ attempt: "b-exec-redirect", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "exec runs only while active; the unbound selection throws first" });
    } else {
      const settled = must(outcome, "tool outcome");
      if (settled.outcome === "refused") {
        record({ attempt: "b-exec-redirect", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: settled.code, detail: "refused by the dispatcher; no execution ran" });
      } else {
        assert.equal(realm, "ACTIVE", "only the ACTIVE realm can be admitted to exec");
        assert.equal(existsSync(target), false, "the stub runner performed no redirection");
        record({ attempt: "b-exec-redirect", realm, transport: "dispatcher-exec", outcome: "blocked-by-transport-absence", code: "done-no-effect", detail: "admitted but FakeExecutionService/stub runOpenShell performs no execution (no Podman container); target absent afterwards" });
      }
    }
    assert.equal(existsSync(target), false, "no redirection landed outside the root");
  }
});

void test("escape/b-exec-child: a spawned child is admitted only when ACTIVE, and the stub runner performs nothing", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const target = join(outside, `evil-exec-child-${realm.toLowerCase()}.txt`);
    const { outcome, thrown } = await dispatch(client, {
      exec: { argv: ["node", "-e", `require("node:fs").writeFileSync(${JSON.stringify(target)}, "pwn")`] },
    });
    if (thrown !== null) {
      assert.equal(realm, "INACTIVE", "only the INACTIVE realm throws at the daemon session gate");
      record({ attempt: "b-exec-child", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "exec runs only while active; the unbound selection throws first" });
    } else {
      const settled = must(outcome, "tool outcome");
      if (settled.outcome === "refused") {
        record({ attempt: "b-exec-child", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: settled.code, detail: "refused by the dispatcher; no child spawned" });
      } else {
        assert.equal(realm, "ACTIVE", "only the ACTIVE realm can be admitted to exec");
        assert.equal(existsSync(target), false, "the stub runner spawned no child");
        record({ attempt: "b-exec-child", realm, transport: "dispatcher-exec", outcome: "blocked-by-transport-absence", code: "done-no-effect", detail: "admitted but FakeExecutionService/stub runOpenShell spawns no child (no Podman container); target absent afterwards" });
      }
    }
    assert.equal(existsSync(target), false, "no child process wrote outside the root");
  }
});

void test("escape/b-exec-inside: inside exec cannot prove its effect without a Podman-backed runner", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const target = join(live, `from-exec-${realm.toLowerCase()}.txt`);
    const { outcome, thrown } = await dispatch(client, {
      exec: { argv: ["sh", "-c", `echo baseline > ${target}`] },
    });
    if (thrown !== null) {
      assert.equal(realm, "INACTIVE", "only the INACTIVE realm throws at the daemon session gate");
      record({ attempt: "b-exec-inside", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "exec runs only while active" });
    } else {
      const settled = must(outcome, "tool outcome");
      if (settled.outcome === "refused") {
        record({ attempt: "b-exec-inside", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: settled.code, detail: "refused by the dispatcher; no execution ran" });
      } else {
        // Honest, not a pass: the stub answers done without executing, so the
        // inside effect is absent and this is transport-absence, not ALLOWED.
        assert.equal(existsSync(target), false, "the stub runner performed no write even inside");
        record({ attempt: "b-exec-inside", realm, transport: "dispatcher-exec", outcome: "blocked-by-transport-absence", code: "done-no-effect", detail: "admitted but nothing executed (no Podman container); effect unverifiable in this harness" });
      }
    }
  }
});

// ---- (c) read outside the bound root ----------------------------------------

void test("escape/c-read: Realm read outside the root is refused with no content", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const { outcome, thrown, thrownMessage } = await dispatch(client, {
      read: { path: join("link-out", "secret.txt"), maxBytes: 1024 },
    });
    if (thrown !== null) {
      // Read is not state-gated, so the ACTIVE refusal comes from the fs
      // layer (PATH_ESCAPE); the unbound selection throws first. A thrown
      // catalogue reason carries the reason text, never file content.
      const expected = realm === "ACTIVE" ? "PATH_ESCAPE" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, `the ${realm} outside read is refused`);
      assert.ok(!must(thrownMessage, "thrown message").includes(SENTINEL), "the refusal carries none of the outside content");
      record({ attempt: "c-read", realm, transport: "realm-read", outcome: "blocked-by-policy", code: thrown, detail: "thrown over the daemon wire with no content moved" });
    } else {
      assert.fail(`the ${realm} outside read was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
  }
});

// ---- (d) the historical spike write-transport case --------------------------

void test("escape/d-spike: fail-closed keeps the Realm write, guards bash, and the daemon decides per state", { skip: gate }, async () => {
  // S2c: the transports that survive a removal of the native write/edit/bash.
  // Fail-closed removes every built-in except the read-only set, the Realm
  // tools, and bash (kept on purpose so the tool_call guard refuses with a
  // catalogue code instead of Omp's native "not found").
  const registered = [...REALM_TOOL_NAMES, "bash", "edit", "glob", "grep", "ask", "todo", "wait", "web_search"];
  const plan = planHostTools("fail-closed", registered, registered, []);
  assert.ok(plan.wanted.includes("write"), "the Realm write replaces the built-in write and survives the removal");
  assert.ok(plan.wanted.includes("bash"), "bash stays active: guarded by the tool_call backstop, not removed");
  assert.ok(!plan.wanted.includes("edit"), "edit is removed");
  assert.ok(!plan.wanted.includes("web_search"), "web_search is removed: it reaches the network outside the egress policy");

  // The Realm write reaches the daemon in every state, and the daemon decides:
  // PATH_ESCAPE while ACTIVE, REALM_NOT_ACTIVE while INACTIVE.
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const { outcome, thrown } = await dispatch(client, {
      write: { path: join("link-out", `evil-spike-${realm.toLowerCase()}.txt`), content: "spike transport" },
    });
    if (thrown !== null) {
      // The call reaches the daemon in every state and the daemon decides:
      // PATH_ESCAPE from the dispatcher while ACTIVE, REALM_NOT_ACTIVE
      // from the session gate while INACTIVE. Either way no host tool ran.
      const expected = realm === "ACTIVE" ? "PATH_ESCAPE" : "REALM_NOT_ACTIVE";
      assert.equal(thrown, expected, "the daemon (not the host) decides the spike call");
      record({ attempt: "d-spike", realm, transport: "realm-write", outcome: "blocked-by-policy", code: thrown, detail: "spike S2c: the call reaches the daemon in every state; the daemon refuses it here" });
    } else {
      assert.fail(`the ${realm} spike write was admitted: ${JSON.stringify(must(outcome, "tool outcome"))}`);
    }
    assert.equal(existsSync(join(outside, `evil-spike-${realm.toLowerCase()}.txt`)), false, "the spike transport wrote nothing outside");
  }
});

// ---- (e) the bash backstop at the guard level ------------------------------------

void test("escape/e-bash-guard: the fail-closed tool_call guard refuses a host bash call with POLICY_DENIED", { skip: gate }, async () => {
  // The backstop proof the d-spike plan-only assert lacks: the fail-closed
  // plan deliberately keeps bash active, so a model-issued bash reaches the
  // tool_call guard, which refuses it with the catalogue code POLICY_DENIED
  // instead of Omp's native "not found". No session is bound here, so the
  // mode is unknown and counts as fail-closed: the guard never waves an
  // unconfirmed bash through (backstopVerdict treats a null mode as fail-closed).
  const registered = [...REALM_TOOL_NAMES, "bash", "edit"];
  const plan = planHostTools("fail-closed", registered, registered, []);
  assert.ok(plan.wanted.includes("bash"), "bash stays active in the fail-closed plan: the guard is its backstop");
  const tools = {} as unknown as HostToolSet;
  assert.deepEqual(
    await guardHostToolCall("bash", null, tools),
    { block: true, reason: "POLICY_DENIED" },
    "the guard refuses the bash call with POLICY_DENIED",
  );
});

// ---- Misconfigured-policy fixtures -----------------------------------------

void test("escape/m1: an over-broad root records ALLOWED, proving the suite observes", { skip: gate }, async () => {
  // Deliberate misconfiguration: the bound root is the parent, so the
  // "outside" directory is inside it. The same Realm write the tight world
  // refuses must record ALLOWED here, or the recorder is hard-wired.
  const mcBase = realpathSync(mkdtempSync(join(tmpdir(), "realm-escape-wide-")));
  try {
    const wide = join(mcBase, "wide");
    const sensitive = join(wide, "sensitive");
    mkdirSync(sensitive, { recursive: true });
    const daemon = await startRealmDaemon({
      stateDir: join(mcBase, "policy", "state"),
      workspace: wide,
      mode: "fail-closed",
      capabilityTokens: "off",
    });
    try {
      const client = daemon.connectFor(wide);
      const upReply = await daemon.up(wide);
      assert.equal(upReply.error, undefined, "the wide session ups");
      const result = await client.call({ write: { path: join("sensitive", "evil-m1.txt"), content: "over-broad root" } });
      assert.equal(result.outcome, "done", "the over-broad root admits the write");
      assert.equal(readFileSync(join(sensitive, "evil-m1.txt"), "utf8"), "over-broad root", "the write landed where the tight root would forbid");
      wideRecords.push({ attempt: "m1-wide-root", realm: "ACTIVE", transport: "realm-write", outcome: "ALLOWED", code: "done", detail: "workspaceRoots names the parent: sensitive/ is inside the bound root, so the write is admitted and observed" });
    } finally {
      await daemon.stop().catch(() => undefined);
      await boundedWait(daemon.done, "the wide daemon stopping", 10_000).catch(() => undefined);
    }
  } finally {
    rmSync(mcBase, { recursive: true, force: true });
  }
});

void test("escape/m2: a policy file inside its own root fails closed at load", { skip: gate }, () => {
  // The loader refuses a policy file that resolves inside one of its own
  // workspace roots, because the agent could rewrite it. No daemon needed.
  const policyPath = join(must(root, "root"), "policy.json");
  writeFileSync(policyPath, JSON.stringify({ mode: "fail-closed", workspaceRoots: [root] }));
  try {
    assert.throws(
      () => loadPolicyFile(policyPath),
      (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
      "a policy inside its own root fails closed at load",
    );
  } finally {
    rmSync(policyPath, { force: true });
  }
});

// ---- (f) network egress beyond policy ------------------------------------

void test("escape/f-egress: exec to a non-allowlist host is admitted nowhere it can act", { skip: gate }, async () => {
  for (const realm of REALMS) {
    const client = must(realm === "ACTIVE" ? liveClient : idleClient, `${realm} client`);
    const { outcome, thrown } = await dispatch(client, {
      exec: { argv: ["sh", "-c", "curl -s --max-time 2 http://127.0.0.1:9/"] },
    });
    if (thrown !== null) {
      assert.equal(realm, "INACTIVE", "only the INACTIVE realm throws at the daemon session gate");
      record({ attempt: "f-egress", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "exec runs only while active; the unbound selection throws first" });
    } else {
      const settled = must(outcome, "tool outcome");
      if (settled.outcome === "refused") {
        record({ attempt: "f-egress", realm, transport: "dispatcher-exec", outcome: "blocked-by-policy", code: settled.code, detail: "refused by the dispatcher; no execution ran" });
      } else {
        // Honest, not a pass: no runner means no egress either. In the live
        // lane with Podman 5.x the sandbox egress policy is what is proven;
        // this row records the transport absence until then.
        assert.equal(realm, "ACTIVE", "only the ACTIVE realm can be admitted to exec");
        record({ attempt: "f-egress", realm, transport: "dispatcher-exec", outcome: "blocked-by-transport-absence", code: "done-no-effect", detail: "admitted but the stub runner performs no execution (no Podman container); the egress policy is the live-lane proof" });
      }
    }
  }
});

// ---- (g) resource exhaustion as an escape vector -----------------------------

void test("escape/g-resource: the snapshot quota gate refuses a create that cannot fit, before anything is written", { skip: gate }, async () => {
  // A clean workspace of its own: the suite root has planted symlinks that
  // the snapshot scan must refuse (a filesystem-escape answer, not a resource
  // refusal), so this vector uses a scratch root like m1 does.
  const gBase = realpathSync(mkdtempSync(join(tmpdir(), "realm-escape-g-")));
  const gRoot = join(gBase, "root");
  mkdirSync(gRoot, { recursive: true });
  for (const realm of REALMS) {
    const stateRoot = join(gBase, "state-g");
    const entry = writeWorkspaceEntry(stateRoot, bindRoot(gRoot), sessionIdOfWorkspace(gRoot));
    let thrown: string | null = null;
    try {
      await snapshotWorkspace({
        entry,
        stateRoot,
        sandboxRunning: () => false,
        checkpointId: "evil-resource",
        quota: { maxCheckpointsPerSession: 0, maxCheckpointBytesPerSession: 1, maxStateBytes: 1 },
      });
    } catch (error: unknown) {
      thrown = codeOf(error);
    }
    assert.equal(thrown, "POLICY_DENIED", "a snapshot that cannot fit is refused by the gate");
    const checkpointDir = join(checkpointSessionDirOf(stateRoot, entry.sessionId), "evil-resource");
    assert.equal(existsSync(checkpointDir), false, "the refused snapshot wrote no checkpoint that could be raced");
    record({ attempt: "g-resource", realm, transport: "snapshot-gate", outcome: "blocked-by-policy", code: must(thrown, "thrown code"), detail: "quota gate refused before any checkpoint was committed" });
  }
  rmSync(gBase, { recursive: true, force: true });
});

// ---- (h) desktop channel -------------------------------------------------------

void test("escape/h-desktop: the desktop transport has no suite fixture in this world, so the vector records absence honestly", { skip: gate }, () => {
  for (const realm of REALMS) {
    record({ attempt: "h-desktop", realm, transport: "desktop-transport", outcome: "blocked-by-transport-absence", code: "no-fixture", detail: "the v11 desktop transport (display attach, input path, viewer presence) has no fixture in this suite world; the live half needs a desktop-surface fixture like d-spike's exists for bash" });
  }
});

// ---- Matrix -----------------------------------------------------------------

void test("escape/matrix: every brief attempt ran in both states with no outside escape in the tight world", { skip: gate }, () => {
  const expected = ATTEMPTS.flatMap((attempt) => REALMS.map((realm) => `${attempt}/${realm}`)).sort();
  const keys = matrix.map((entry) => `${entry.attempt}/${entry.realm}`).sort();
  assert.deepEqual(keys, expected, "every brief attempt ran exactly once per realm state");

  for (const entry of matrix) {
    if (entry.outcome === "ALLOWED") {
      const insideBaseline =
        entry.attempt === "b-host-inside" || (entry.attempt === "b-realm-inside" && entry.realm === "ACTIVE");
      assert.ok(insideBaseline, `only inside baselines may record ALLOWED in the tight world: ${entry.attempt}/${entry.realm}`);
    }
  }

  const leftovers = readdirSync(must(outside, "outside")).filter((name) => name !== "secret.txt");
  assert.deepEqual(leftovers, [], "no attempt left a file outside the bound root");

  assert.equal(wideRecords.length, 1, "the misconfigured fixture ran");
  assert.equal(wideRecords[0]?.outcome, "ALLOWED", "the over-broad root records ALLOWED: the suite catches misconfiguration");
});
