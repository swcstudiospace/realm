// realm ssh-session (Phase 88): the forced-command entry refuses before spawning on every
// failed check, and spawns exactly once, confined and env-scrubbed, when they all pass.
// Hermetic: temp directories, a scripted FakeDaemon attach and a recording spawn fake; no
// daemon, no socket, no agent binary runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { runSshSession, type SpawnConfinedRequest } from "../../src/cli/ssh-session.js";
import { makeRealmError } from "../../src/core/errors.js";
import { buildConfinementRules, type ConfinementRules } from "../../src/host/confinement/landlock-rules.js";
import { selectionOf } from "../../src/daemon/client.js";
import { defaultPolicyPath } from "../../src/runtime/host-paths.js";
import { FakeDaemon } from "../support/fake-host-daemon.js";

interface Fixture {
  readonly workspace: string;
  readonly stateDir: string;
  readonly home: string;
  readonly launcherPath: string;
  readonly socketPath: string;
  readonly sessionId: string;
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "realm-ssh-session-"));
  const workspaceDir = join(base, "ws");
  mkdirSync(workspaceDir);
  const workspace = realpathSync(workspaceDir);
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const home = join(base, "home");
  mkdirSync(home);
  const launcherPath = join(base, "landlock-launch");
  writeFileSync(launcherPath, "#!/bin/sh\n");
  chmodSync(launcherPath, 0o755);
  return {
    workspace,
    stateDir,
    home,
    launcherPath,
    socketPath: join(stateDir, "run", "control.sock"),
    sessionId: selectionOf(workspace).sessionId,
  };
}

function recorder() {
  const calls: SpawnConfinedRequest[] = [];
  const spawnConfined = (request: SpawnConfinedRequest) => {
    calls.push(request);
    return Promise.resolve(0);
  };
  return { calls, spawnConfined };
}

const availableRules = (() => ({
  available: true,
  rules: { root: "ws" },
  landlockAbi: 5,
  connect: true,
})) as never;

void test("ssh-session spawns the agent once, confined and env-scrubbed, after every check", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    {
      env: { HOME: fx.home, PATH: "/usr/bin:/bin", REALM_STATE_DIR: "/evil", REALM_DRIVER_SOCKET: "/evil.sock" },
      stateDir: fx.stateDir,
      socketPath: fx.socketPath,
    },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
    landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["muse"]);
  assert.equal(call.cwd, fx.workspace);
  assert.equal(call.launcherPath, fx.launcherPath);
  assert.deepEqual(Object.keys(call.env).filter((key) => key.startsWith("REALM_")), []);
  assert.equal(call.env["PATH"], "/usr/bin:/bin");
  assert.equal(daemon.closeCalls, 1);
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"tool":"status"/);
  assert.match(audit, /"host":"muse-ssh"/);
  assert.match(audit, /"landlockAbi":5/);
  assert.match(audit, /"landlockConnect":true/);
  assert.match(audit, /"fdPassing":false/);
  assert.deepEqual(result.confinement, { landlockAbi: 5, connect: true, fdPassing: false });
});

void test("ssh-session refuses an advisory policy without attaching or spawning", async () => {
  const fx = fixture();
  writeFileSync(defaultPolicyPath(fx.stateDir), JSON.stringify({ mode: "advisory" }) + "\n");
  const rec = recorder();
  let attachCalls = 0;
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => {
        attachCalls += 1;
        return { client: new FakeDaemon({ root: fx.workspace }), refusal: null };
      },
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
    landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(attachCalls, 0);
  assert.equal(rec.calls.length, 0);
  assert.equal(existsSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl")), false);
});

void test("ssh-session refuses a readback naming another root and spawns nothing", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace, boundRoot: "/elsewhere" });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
    landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.equal(daemon.closeCalls, 1);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session refuses when the launcher binary is absent and spawns nothing", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
    landlockAbiTestOverride: 5,
      launcherPath: join(fx.stateDir, "no-such-launcher"),
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session refuses an attach refusal and a usage error without spawning", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const input = { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath };
  const options = {
    attach: () => ({ client: daemon, refusal: makeRealmError("POLICY_DENIED") }),
    spawnConfined: rec.spawnConfined,
    buildRules: availableRules,
    landlockAbiTestOverride: 5,
    launcherPath: fx.launcherPath,
  };
  const refused = await runSshSession(["--workspace", fx.workspace, "--", "muse"], input, options);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /POLICY_DENIED/);
  const usage = await runSshSession(["--workspace", fx.workspace], input, options);
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /usage: realm ssh-session/);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session threads a probed ABI 4 into the real rules: no CONNECT leg, reduced profile audited", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const probedWith: string[] = [];
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      // No buildRules fake and no landlockAbi value: the session must probe through the
      // injected probe seam and build the real rules from the probed value.
      probeLandlockAbi: (launcherPath: string) => {
        probedWith.push(launcherPath);
        return 4;
      },
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(probedWith, [fx.launcherPath]);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  assert.deepEqual(rules.connect, []);
  assert.ok(rules.readWrite.includes(fx.workspace));
  assert.deepEqual(result.confinement, { landlockAbi: 4, connect: false, fdPassing: false });
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"landlockAbi":4/);
  assert.match(audit, /"landlockConnect":false/);
});

void test("ssh-session with a threaded ABI 5 keeps the CONNECT leg and audits it active", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: buildConfinementRules,
      landlockAbi: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  assert.deepEqual(rules.connect, [fx.socketPath]);
  assert.deepEqual(result.confinement, { landlockAbi: 5, connect: true, fdPassing: false });
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"landlockAbi":5/);
  assert.match(audit, /"landlockConnect":true/);
});

void test("ssh-session refuses when the ABI probe fails and spawns nothing", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      probeLandlockAbi: () => {
        throw makeRealmError("POLICY_DENIED");
      },
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /POLICY_DENIED/);
  assert.equal(rec.calls.length, 0);
  assert.equal(existsSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl")), false);
});

void test("ssh-session hands a persistent daemon socket to the spawn as fd 3, audits fdPassing true, and closes it after the agent exits", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const fdPath = join(fx.stateDir, "fd.sock");
  const server = createServer(() => undefined);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(fdPath, () => {
      resolve(undefined);
    });
  });
  const socket = createConnection(fdPath);
  await once(socket, "connect");
  try {
    const result = await runSshSession(
      ["--workspace", fx.workspace, "--", "muse"],
      { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
      {
        attach: () => ({ client: daemon, refusal: null }),
        spawnConfined: rec.spawnConfined,
        buildRules: availableRules,
        landlockAbiTestOverride: 5,
        launcherPath: fx.launcherPath,
        dialDaemonSocket: () => Promise.resolve(socket),
      },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(rec.calls.length, 1);
    const call = rec.calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.daemonSocket, socket);
    assert.equal(call.env["REALM_DAEMON_FD"], "3");
    assert.deepEqual(Object.keys(call.env).filter((key) => key.startsWith("REALM_")), ["REALM_DAEMON_FD"]);
    assert.equal(socket.destroyed, true, "the parent end is closed once the agent has exited");
    assert.deepEqual(result.confinement, { landlockAbi: 5, connect: true, fdPassing: true });
    const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
    assert.match(audit, /"fdPassing":true/);
  } finally {
    socket.destroy();
    server.close();
  }
});

void test("ssh-session still spawns when the persistent dial fails, without REALM_DAEMON_FD, and audits fdPassing false", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin", REALM_DAEMON_FD: "9" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
      dialDaemonSocket: () => Promise.reject(makeRealmError("REALM_NOT_ACTIVE")),
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.daemonSocket, undefined);
  assert.equal(call.env["REALM_DAEMON_FD"], undefined, "an inherited REALM_DAEMON_FD is scrubbed, never honoured");
  assert.deepEqual(result.confinement, { landlockAbi: 5, connect: true, fdPassing: false });
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"fdPassing":false/);
});
