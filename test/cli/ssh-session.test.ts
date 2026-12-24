// realm ssh-session (Phase 88): the forced-command entry refuses before spawning on every
// failed check, and spawns exactly once, confined and env-scrubbed, when they all pass.
// Hermetic: temp directories, a scripted FakeDaemon attach and a recording spawn fake; no
// daemon, no socket, no agent binary runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSshSession, type SpawnConfinedRequest } from "../../src/cli/ssh-session.js";
import { defaultSpawnConfined } from "../../src/cli/ssh-spawn.js";
import { brokerSocketPathFor, type StartBrokerOptions } from "../../src/cli/ssh-broker.js";
import { makeRealmError } from "../../src/core/errors.js";
import { buildConfinementRules, renderConfinementRulesFile, type ConfinementInput, type ConfinementRules } from "../../src/host/confinement/landlock-rules.js";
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
  landlockAbi: 9,
  connect: true,
})) as never;

// The resolution seam for hermetic tests whose agent names no real executable: a bare
// name resolves under /fake-bin, an absolute path passes through. The real resolver
// is exercised by the PATH-fixture tests below.
const fakeResolveAgent = (agent: string): string => (agent.startsWith("/") ? agent : `/fake-bin/${agent}`);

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
      resolveAgent: fakeResolveAgent,
    landlockAbiTestOverride: 9,
    landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/fake-bin/muse", "--disable-sandbox"]);
  assert.equal(call.cwd, fx.workspace);
  assert.equal(call.launcherPath, fx.launcherPath);
  assert.deepEqual(Object.keys(call.env).filter((key) => key.startsWith("REALM_")), []);
  assert.equal(call.env["PATH"], "/usr/bin:/bin");
  assert.equal(daemon.closeCalls, 1);
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"tool":"status"/);
  assert.match(audit, /"host":"muse-ssh"/);
  assert.match(audit, /"landlockAbi":9/);
  assert.match(audit, /"landlockConnect":true/);
  assert.deepEqual(result.confinement, { landlockAbi: 9, connect: true });
});

void test("ssh-session puts the confined probe-skip flag ahead of the caller's args", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse", "--model", "probe-model"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/fake-bin/muse", "--disable-sandbox", "--model", "probe-model"]);
});

void test("ssh-session does not duplicate the probe-skip flag the caller already passed", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse", "--disable-sandbox"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/fake-bin/muse", "--disable-sandbox"]);
  assert.equal([...call.agent].filter((word) => word === "--disable-sandbox").length, 1);
});

void test("ssh-session does not insert the probe-skip flag through an env hop", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "/usr/bin/env", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/usr/bin/env", "muse"]);
});

void test("ssh-session does not insert the probe-skip flag for a non-Muse agent", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "codex", "--model", "probe-model"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/fake-bin/codex", "--model", "probe-model"]);
});

void test("ssh-session inserts the probe-skip flag for a muse-bin build binary", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "/fake-bin/muse-bin-1.5.0-R11039.1"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual([...call.agent], ["/fake-bin/muse-bin-1.5.0-R11039.1", "--disable-sandbox"]);
});

void test("ssh-session does not insert the probe-skip flag for a muse-bin lookalike", async () => {
  for (const lookalike of ["/fake-bin/muse-binfoo", "/fake-bin/muse-bin-evil"]) {
    const fx = fixture();
    const daemon = new FakeDaemon({ root: fx.workspace });
    const rec = recorder();
    const result = await runSshSession(
      ["--workspace", fx.workspace, "--", lookalike],
      { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
      {
        attach: () => ({ client: daemon, refusal: null }),
        spawnConfined: rec.spawnConfined,
        buildRules: availableRules,
        resolveAgent: fakeResolveAgent,
        landlockAbiTestOverride: 5,
        launcherPath: fx.launcherPath,
      },
    );
    assert.equal(result.exitCode, 0, lookalike);
    assert.deepEqual([...(rec.calls[0]?.agent ?? [])], [lookalike], lookalike);
  }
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
    landlockAbiTestOverride: 9,
    landlockConnectUnixTestOverride: true,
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
    landlockAbiTestOverride: 9,
    landlockConnectUnixTestOverride: true,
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
      resolveAgent: fakeResolveAgent,
    landlockAbiTestOverride: 9,
    landlockConnectUnixTestOverride: true,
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
    landlockAbiTestOverride: 9,
    landlockConnectUnixTestOverride: true,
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
  writeFileSync(defaultPolicyPath(fx.stateDir), JSON.stringify({ allowUnrestrictedUnixSockets: true }) + "\n");
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      // No buildRules fake and no landlockAbi value: the session must probe through the
      // injected probe seam and build the real rules from the probed value.
      resolveAgent: fakeResolveAgent,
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
  // The controlling terminal is writable; the shared /tmp is not.
  assert.ok(rules.readWrite.includes("/dev/tty"));
  assert.equal(rules.readWrite.includes("/tmp"), false);
  assert.deepEqual(result.confinement, { landlockAbi: 4, connect: false });
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"landlockAbi":4/);
  assert.match(audit, /"landlockConnect":false/);
  assert.match(audit, /"hostBoundary":false/);
});

void test("ssh-session with a threaded ABI 9 keeps the CONNECT leg and audits it active", async () => {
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
      resolveAgent: fakeResolveAgent,
      landlockAbi: 9,
      landlockConnectUnix: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  assert.deepEqual(rules.connect, [brokerSocketPathFor(fx.sessionId, undefined, { HOME: fx.home, PATH: "/usr/bin" })]);
  assert.deepEqual(result.confinement, { landlockAbi: 9, connect: true });
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"landlockAbi":9/);
  assert.match(audit, /"landlockConnect":true/);
  assert.match(audit, /"broker":true/);
  assert.doesNotMatch(audit, /hostBoundary/);
});

void test("ssh-session without the CONNECT right refuses unless the policy accepts a non-boundary session", async () => {
  // Kernel 7.0 (ABI 8) lacks the right on the ABI alone; at ABI 9 the probe's answer decides.
  for (const landlockAbi of [4, 8, 9]) {
    for (const allow of [undefined, false, true]) {
      const label = `ABI ${String(landlockAbi)}, allowUnrestrictedUnixSockets ${String(allow)}`;
      const fx = fixture();
      if (allow !== undefined) {
        writeFileSync(defaultPolicyPath(fx.stateDir), JSON.stringify({ allowUnrestrictedUnixSockets: allow }) + "\n");
      }
      const daemon = new FakeDaemon({ root: fx.workspace });
      const rec = recorder();
      const probedWith: string[] = [];
      const result = await runSshSession(
        ["--workspace", fx.workspace, "--", "muse"],
        { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
        {
          attach: () => ({ client: daemon, refusal: null }),
          spawnConfined: rec.spawnConfined,
          buildRules: buildConfinementRules,
          resolveAgent: fakeResolveAgent,
          landlockAbi,
          probeLandlockConnectUnix: (launcherPath: string) => {
            probedWith.push(launcherPath);
            return false;
          },
          launcherPath: fx.launcherPath,
        },
      );
      assert.deepEqual(probedWith, landlockAbi === 9 ? [fx.launcherPath] : [], label);
      const auditPath = join(fx.stateDir, "audit", fx.sessionId + ".jsonl");
      if (allow !== true) {
        assert.equal(result.exitCode, 1, label);
        assert.match(result.stderr, /^POLICY_DENIED: .*allowUnrestrictedUnixSockets/, label);
        assert.equal(rec.calls.length, 0, label);
        assert.equal(existsSync(auditPath), false, label);
        continue;
      }
      assert.equal(result.exitCode, 0, label);
      const call = rec.calls[0];
      assert.ok(call !== undefined);
      assert.deepEqual((call.rules as ConfinementRules).connect, []);
      assert.deepEqual(result.confinement, { landlockAbi, connect: false });
      const audit = readFileSync(auditPath, "utf8");
      assert.match(audit, new RegExp(`"landlockAbi":${String(landlockAbi)}`));
      assert.match(audit, /"landlockConnect":false/);
      assert.match(audit, /"hostBoundary":false/);
      assert.match(audit, /"broker":true/);
    }
  }
});

void test("ssh-session threads the agent command's directory and the home state dir into the real rules", async () => {
  const fx = fixture();
  // Startup sources under the fixture home: the personal rules file and one SKILL.md per
  // populated root, plus a sibling secret that must never be granted and a skill dir with
  // no SKILL.md that must never be enumerated.
  mkdirSync(join(fx.home, ".claude", "skills", "demo"), { recursive: true });
  mkdirSync(join(fx.home, ".agents", "skills", "demo"), { recursive: true });
  mkdirSync(join(fx.home, ".codex", "skills", "empty"), { recursive: true });
  writeFileSync(join(fx.home, ".claude", "CLAUDE.md"), "rules\n");
  writeFileSync(join(fx.home, ".claude", "skills", "demo", "SKILL.md"), "claude skill\n");
  writeFileSync(join(fx.home, ".agents", "skills", "demo", "SKILL.md"), "agents skill\n");
  writeFileSync(join(fx.home, ".claude", "skills", "demo", "secret.txt"), "sibling secret\n");
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const rulesInputs: ConfinementInput[] = [];
  const agentPath = join(fx.home, ".local", "bin", "muse-launcher");
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", agentPath],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: (input: ConfinementInput) => {
        rulesInputs.push(input);
        return buildConfinementRules(input);
      },
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  const binDir = join(fx.home, ".local", "bin");
  // Write-deny model: one RO / subtree carries every read — the grant the SPE-48298
  // session lacked (the launcher's own directory, executable via RO) included — and the
  // bin dir is never writable. The session passes the model flag to the builder.
  const builtInput = rulesInputs[0];
  assert.ok(builtInput !== undefined);
  assert.equal(builtInput.writeDenyRootRead, true);
  assert.deepEqual(rules.readOnly, ["/"]);
  assert.equal(rules.readWrite.includes(binDir), false);
  // Agent Definition LIST anchors are covered by RO / and drop at build time.
  assert.deepEqual(rules.listOnly, []);
  // The agent's state dir under home is the one deliberate writable grant outside the root.
  assert.equal(rules.readWrite.includes(join(fx.home, ".local", "share", "muse")), true);
  // Startup sources are still enumerated host-side from the closed home roots and passed
  // as validated builder input (the sibling secret and the SKILL.md-less skill dir are
  // never enumerated); their FILE_RO grants then drop as covered by RO /.
  assert.deepEqual(builtInput.startupReadFiles, [
    join(fx.home, ".agents", "skills", "demo", "SKILL.md"),
    join(fx.home, ".claude", "CLAUDE.md"),
    join(fx.home, ".claude", "skills", "demo", "SKILL.md"),
  ]);
  assert.equal(
    (builtInput.startupReadFiles ?? []).includes(join(fx.home, ".claude", "skills", "demo", "secret.txt")),
    false,
  );
  assert.deepEqual(rules.fileReadOnly, []);
});

void test("ssh-session resolves a bare agent through PATH (wrapper hop) and grants its bin dir and the marker dir", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  // The reference-host shape: PATH finds a wrapper script whose exec line invokes the
  // real launcher in another directory. The confined spawn must exec the launcher and
  // the rules must grant the launcher's directory — the wrapper's dir is never granted.
  const realBin = join(fx.home, ".local", "bin");
  mkdirSync(realBin, { recursive: true });
  const launcher = join(realBin, "muse-launcher");
  writeFileSync(launcher, "#!/bin/sh\nexit 0\n");
  chmodSync(launcher, 0o755);
  const wrapperBin = join(fx.home, "wrapper-bin");
  mkdirSync(wrapperBin, { recursive: true });
  writeFileSync(join(wrapperBin, "muse"), `#!/usr/bin/env bash\nexec ${launcher} "$@"\n`);
  chmodSync(join(wrapperBin, "muse"), 0o755);
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: wrapperBin }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: buildConfinementRules,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  assert.deepEqual([...call.agent], [launcher, "--disable-sandbox"]);
  // Write-deny: RO / grants EXECUTE on the real launcher's directory (the SPE-48298
  // requirement); no per-directory read line names either bin dir, and neither is writable.
  assert.deepEqual(rules.readOnly, ["/"]);
  assert.equal(rules.readWrite.includes(realBin), false);
  assert.equal(rules.readWrite.includes(wrapperBin), false);
  // The live marker directory is writable (exactly that dir, never the stateDir).
  const markerDir = join(fx.stateDir, "hosts", "muse-ssh-active");
  assert.equal(rules.readWrite.includes(markerDir), true);
  assert.equal(rules.readWrite.includes(fx.stateDir), false);
  assert.equal(rules.refer.includes(fx.stateDir), true);
  assert.equal(rules.readWrite.includes(join(fx.home, ".local", "share", "muse")), true);
});

void test("ssh-session derives the realm install read dirs and pre-creates the active marker dir", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const rulesInputs: ConfinementInput[] = [];
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: (input: ConfinementInput) => {
        rulesInputs.push(input);
        return buildConfinementRules(input);
      },
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(rulesInputs.length, 1);
  const derived = rulesInputs[0]?.installReadDirs ?? [];
  // The built layout derives the dist tree and its sibling node_modules from this
  // module's realpath: two directories under one install root, never a fixture path.
  assert.equal(derived.length, 2);
  const [distDir, nmDir] = derived as [string, string];
  assert.equal(distDir.endsWith("/dist"), true);
  assert.equal(nmDir.endsWith("/node_modules"), true);
  assert.equal(distDir.startsWith(nmDir.replace(/\/node_modules$/, "/")), true);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  const rules = call.rules as ConfinementRules;
  // The install trees are still derived host-side and passed as validated builder input;
  // under the write-deny model their read-only lines drop as covered by RO / (which is
  // what lets the confined MCP child load them), leaving the single RO / grant.
  assert.equal(rulesInputs[0]?.writeDenyRootRead, true);
  assert.deepEqual(rules.readOnly, ["/"]);
  // The fixture stateDir held no hosts tree: the session created it host-side
  // (the launcher fails closed on a missing RW path) before building its rules.
  assert.equal(existsSync(join(fx.stateDir, "hosts", "muse-ssh-active")), true);
});

void test("ssh-session refuses a symlinked hosts component and spawns nothing", async () => {
  const fx = fixture();
  const target = join(fx.stateDir, "elsewhere");
  mkdirSync(target);
  symlinkSync(target, join(fx.stateDir, "hosts"));
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin:/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: buildConfinementRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 5,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session refuses an unresolvable bare agent and spawns nothing", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const emptyBin = join(fx.home, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: emptyBin }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: buildConfinementRules,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.equal(rec.calls.length, 0);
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

void test("ssh-session grants CONNECT to the broker path when the broker starts, audits broker:true and closes it after the agent", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const events: string[] = [];
  const brokerStarts: StartBrokerOptions[] = [];
  const rulesInputs: ConfinementInput[] = [];
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin", REALM_STATE_DIR: "/evil" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: (request: SpawnConfinedRequest) => {
        events.push("spawn");
        return rec.spawnConfined(request);
      },
      buildRules: ((input: ConfinementInput) => {
        rulesInputs.push(input);
        return { available: true, rules: { root: "ws" }, landlockAbi: 9, connect: true };
      }) as never,
      resolveAgent: fakeResolveAgent,
      startBroker: (options: StartBrokerOptions) => {
        brokerStarts.push(options);
        return Promise.resolve({
          socketPath: brokerSocketPathFor(fx.sessionId),
          close: () => {
            events.push("close");
            return Promise.resolve();
          },
        });
      },
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(rec.calls.length, 1);
  assert.deepEqual(brokerStarts, [{ sessionId: fx.sessionId, upstreamSocketPath: fx.socketPath, env: { HOME: fx.home, PATH: "/usr/bin", REALM_STATE_DIR: "/evil" } }]);
  assert.deepEqual(
    rulesInputs.map((input: ConfinementInput) => input.controlSocket),
    [brokerSocketPathFor(fx.sessionId)],
  );
  // The probed CONNECT right is threaded into the rules input beside the ABI.
  assert.deepEqual(
    rulesInputs.map((input: ConfinementInput) => input.landlockConnectUnix),
    [true],
  );
  assert.deepEqual(events, ["spawn", "close"]);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.deepEqual(Object.keys(call.env).filter((key: string) => key.startsWith("REALM_")), []);
  const audit = readFileSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl"), "utf8");
  assert.match(audit, /"landlockConnect":true/);
  assert.match(audit, /"broker":true/);
});

void test("ssh-session fails closed without spawning when the broker fails to start", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const rulesInputs: ConfinementInput[] = [];
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: rec.spawnConfined,
      buildRules: ((input: ConfinementInput) => {
        rulesInputs.push(input);
        return { available: true, rules: { root: "ws" }, landlockAbi: 9, connect: true };
      }) as never,
      startBroker: () => Promise.reject(makeRealmError("SCHEMA_INVALID")),
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.equal(rec.calls.length, 0, "the agent is never spawned");
  assert.equal(rulesInputs.length, 0, "no confinement rules naming a broker CONNECT grant are built");
  assert.equal(existsSync(join(fx.stateDir, "audit", fx.sessionId + ".jsonl")), false, "no admission line is written on refusal");
});

void test("ssh-session pin form discovers the workspace from an empty .realm-muse-pin above the cwd", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const attached: string[] = [];
  writeFileSync(join(fx.workspace, ".realm-muse-pin"), "");
  const cwd = join(fx.workspace, "sub", "deep");
  mkdirSync(cwd, { recursive: true });
  const result = await runSshSession(
    ["--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath, cwd },
    {
      attach: (root: string) => {
        attached.push(root);
        return { client: daemon, refusal: null };
      },
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(attached, [fx.workspace]);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.cwd, fx.workspace);
  assert.deepEqual([...call.agent], ["/fake-bin/muse", "--disable-sandbox"]);
});

void test("ssh-session pin form accepts a single-line absolute path in the pin file", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const attached: string[] = [];
  const pinDir = join(fx.home, "elsewhere", "sub");
  mkdirSync(pinDir, { recursive: true });
  writeFileSync(join(pinDir, ".realm-muse-pin"), fx.workspace + "\n");
  const result = await runSshSession(
    ["--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath, cwd: pinDir },
    {
      attach: (root: string) => {
        attached.push(root);
        return { client: daemon, refusal: null };
      },
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      resolveAgent: fakeResolveAgent,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(attached, [fx.workspace]);
  assert.equal(rec.calls.length, 1);
  const call = rec.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.cwd, fx.workspace);
});

void test("ssh-session pin form with no pin found refuses without attaching or spawning", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const attached: string[] = [];
  const cwd = join(fx.workspace, "plain", "deep");
  mkdirSync(cwd, { recursive: true });
  const result = await runSshSession(
    ["--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath, cwd },
    {
      attach: (root: string) => {
        attached.push(root);
        return { client: daemon, refusal: null };
      },
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.deepEqual(attached, []);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session pin form refuses a symlink pin instead of falling through to a higher pin", async () => {
  const fx = fixture();
  const daemon = new FakeDaemon({ root: fx.workspace });
  const rec = recorder();
  const attached: string[] = [];
  writeFileSync(join(fx.workspace, ".realm-muse-pin"), "");
  const sub = join(fx.workspace, "sub");
  const cwd = join(sub, "deep");
  mkdirSync(cwd, { recursive: true });
  const target = join(fx.home, "pin-target");
  writeFileSync(target, "");
  symlinkSync(target, join(sub, ".realm-muse-pin"));
  const result = await runSshSession(
    ["--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath, cwd },
    {
      attach: (root: string) => {
        attached.push(root);
        return { client: daemon, refusal: null };
      },
      spawnConfined: rec.spawnConfined,
      buildRules: availableRules,
      landlockAbiTestOverride: 9,
      landlockConnectUnixTestOverride: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /SCHEMA_INVALID/);
  assert.deepEqual(attached, []);
  assert.equal(rec.calls.length, 0);
});

void test("ssh-session gives the agent a private temp dir and config home, leaving the account's settings alone", async () => {
  const fx = fixture();
  const museDir = join(fx.home, ".config", "muse");
  mkdirSync(museDir, { recursive: true });
  mkdirSync(join(fx.home, ".config", "git"));
  writeFileSync(join(museDir, "auth.json"), "{}\n");
  const account = JSON.stringify({ schema_version: 1, mcpServers: { realm: { command: "realm", args: ["mcp", "--host", "muse-code"] }, other: { command: "x" } } });
  writeFileSync(join(museDir, "settings.json"), account);
  const daemon = new FakeDaemon({ root: fx.workspace });
  let tmpDir = "";
  let configHome = "";
  const result = await runSshSession(
    ["--workspace", fx.workspace, "--", "muse"],
    { env: { HOME: fx.home, PATH: "/usr/bin" }, stateDir: fx.stateDir, socketPath: fx.socketPath },
    {
      attach: () => ({ client: daemon, refusal: null }),
      spawnConfined: (request: SpawnConfinedRequest) => {
        tmpDir = request.env["TMPDIR"] ?? "";
        configHome = request.env["XDG_CONFIG_HOME"] ?? "";
        const rules = request.rules as ConfinementRules;
        assert.ok(rules.readWrite.includes(tmpDir));
        assert.equal(rules.readWrite.some((path) => path === configHome || path === "/tmp"), false);
        const settings = JSON.parse(readFileSync(join(configHome, "muse", "settings.json"), "utf8")) as {
          mcpServers: { realm: { args: string[] }; other: unknown };
        };
        assert.deepEqual(settings.mcpServers.realm.args.slice(1), ["mcp", "--host", "muse-ssh"]);
        assert.deepEqual(settings.mcpServers.other, { command: "x" });
        assert.equal(readFileSync(join(configHome, "muse", "auth.json"), "utf8"), "{}\n");
        assert.ok(existsSync(join(configHome, "git")));
        return Promise.resolve(0);
      },
      resolveAgent: fakeResolveAgent,
      landlockAbi: 9,
      landlockConnectUnix: true,
      launcherPath: fx.launcherPath,
    },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(readFileSync(join(museDir, "settings.json"), "utf8"), account);
  assert.notEqual(tmpDir, "");
  assert.equal(existsSync(tmpDir), false);
  assert.equal(existsSync(configHome), false);
});

void test("the confined spawn hands the launcher its rules on descriptor 3", async () => {
  const fx = fixture();
  const received = join(fx.home, "received.txt");
  writeFileSync(fx.launcherPath, `#!/bin/sh\n[ "$1 $2" = "--rules-fd 3" ] || exit 9\ncat <&3 > '${received}'\n`);
  const built = buildConfinementRules({
    root: fx.workspace,
    stateDir: fx.stateDir,
    controlSocket: fx.socketPath,
    home: fx.home,
    tmpDir: "/tmp/realm-ssh-tmp-test",
    landlockAbi: 4,
  });
  assert.ok(built.available);
  const code = await defaultSpawnConfined({ launcherPath: fx.launcherPath, rules: built.rules, agent: ["/bin/true"], env: { PATH: "/usr/bin:/bin" }, cwd: fx.workspace });
  assert.equal(code, 0);
  assert.equal(readFileSync(received, "utf8"), renderConfinementRulesFile(built.rules));
});
