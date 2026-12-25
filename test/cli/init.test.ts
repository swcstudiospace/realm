// realm init tests (ONB-01; P15-O1, D-1507). Every test drives the real runCli in a scratch directory with
// explicit modes. The environment names XDG_CONFIG_HOME and XDG_STATE_HOME inside that directory, so no test
// reads or writes the host's configuration. Test titles cite their requirement ID.

import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { CLI_COMMANDS } from "../../src/cli/argv.js";
import { runCli, type CliResult } from "../../src/cli/main.js";
import { autoInstallHosts, InitRefusal, parseInitArgs, runInit as runInitDirect, runInitWithHosts } from "../../src/cli/init.js";
import { ERROR_CATALOGUE } from "../../src/core/errors.js";
import { loadPolicyFileDetailed } from "../../src/core/policy.js";
import { makeHarness, refusal } from "../support/fake-tools.js";
import { HOST_RUNTIMES } from "../../src/host/runtimes.js";
import { loadRuntimeConfig, runtimeRootsOf } from "../../src/runtime/config.js";
import { resolveConfigPath } from "../../src/runtime/host-paths.js";
import { channelPathsOf } from "../../src/runtime/driver/channel.js";
import { secretDirOf } from "../../src/runtime/driver/secret-store.js";
import { realmSandboxName } from "../../src/runtime/openshell.js";
import { sessionIdOfWorkspace, type EnvironmentLike } from "../../src/session/paths.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"a".repeat(64)}`;
const SENTINEL = "SENTINEL-DO-NOT-PRINT-OR-OVERWRITE";

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly env: EnvironmentLike;
  readonly stateDir: string;
  readonly configPath: string;
  readonly policyPath: string;
}

const roots: string[] = [];

after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fresh scratch root at mode 0755 (so a test can prove a parent keeps its mode), a workspace directory, and an
// environment whose config and state homes both lie inside the root. The state directory is not created.
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "realm-init-"));
  roots.push(root);
  chmodSync(root, 0o755);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  // Empty bin dir: init's host auto-install detects CLIs via PATH, so the fixture must not see the host's real binaries.
  const bin = join(root, "empty-bin");
  mkdirSync(bin);
  const env: EnvironmentLike = {
    PATH: bin,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
  };
  const stateDir = join(root, "state");
  return {
    root,
    workspace,
    env,
    stateDir,
    configPath: join(root, "config", "realm", "config.json"),
    policyPath: join(stateDir, "policy.json"),
  };
}

function runInit(f: Fixture, words: readonly string[], cwd: string = f.root): Promise<CliResult> {
  return runCli(["init", ...words], { env: f.env, cwd });
}

function explicitArgs(f: Fixture): string[] {
  return ["--image", IMAGE, "--workspace", f.workspace, "--state-dir", f.stateDir];
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

// The channel control socket path a state directory yields, by the derivation the daemon uses (the sandbox name comes
// from the workspace's session id, and the secret root defaults under the state directory).
function channelControlPathOf(stateDir: string, workspace: string): string {
  const sandboxName = realmSandboxName(sessionIdOfWorkspace(realpathSync(workspace)));
  return channelPathsOf(secretDirOf(join(stateDir, "secrets"), sandboxName)).controlSocket;
}

// The bytes a state directory gains on that path. The sandbox name has a fixed length, so this is the same for any state directory.
function channelSocketExtraBytes(workspace: string): number {
  return Buffer.byteLength(channelControlPathOf("/s", workspace)) - Buffer.byteLength("/s");
}

// Follow the filesystem spy pattern used by test/support/fsync-spy.ts. Only the selected entry's owner differs;
// the CLI still observes real directories, permissions and file effects, without requiring a privileged chown.
function reportForeignOwner(t: TestContext, target: string): void {
  const real = fs.lstatSync;
  const mocked = t.mock.method(fs, "lstatSync", ((path: fs.PathLike): fs.Stats => {
    const stats = real(path);
    return path === target
      ? Object.assign(Object.create(stats) as fs.Stats, { uid: (process.getuid?.() ?? 0) + 1 })
      : stats;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

// Nothing a refused run could have created: neither file, the state directory, nor the config directory.
function assertNothingWritten(f: Fixture): void {
  assert.equal(existsSync(f.configPath), false, "config.json must not be written");
  assert.equal(existsSync(f.policyPath), false, "policy.json must not be written");
  assert.equal(existsSync(f.stateDir), false, "the state directory must not be created");
  assert.equal(existsSync(join(f.root, "config")), false, "the config directory must not be created");
}

void test("realm init writes config.json and policy.json with the exact templates at mode 0600 (ONB-01)", async () => {
  const f = fixture();
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, "");

  const summary = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.deepEqual(summary, {
    config: f.configPath,
    policy: f.policyPath,
    stateDir: f.stateDir,
    mode: "fail-closed",
  });

  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    image: IMAGE,
    stateDir: f.stateDir,
    workspaceRoot: f.workspace,
  });
  assert.deepEqual(JSON.parse(readFileSync(f.policyPath, "utf8")), {
    mode: "fail-closed",
    workspaceRoots: [f.workspace],
    shellEnabled: true,
    egressAllow: [
      { host: "registry.npmjs.org", port: 443 },
      { host: "github.com", port: 443 },
    ],
  });
  assert.equal(modeOf(f.configPath), 0o600);
  assert.equal(modeOf(f.policyPath), 0o600);
});

void test("the written files load through the daemon's own loaders (ONB-01)", async () => {
  const f = fixture();
  assert.equal((await runInit(f, explicitArgs(f))).exitCode, 0);
  assert.equal(resolveConfigPath(f.env), f.configPath, "init writes at the path the CLI resolves");

  const config = loadRuntimeConfig(JSON.parse(readFileSync(f.configPath, "utf8")) as unknown);
  assert.equal(config.image, IMAGE);
  assert.equal(config.stateDir, f.stateDir);
  assert.equal(config.workspaceRoot, f.workspace);

  const loaded = loadPolicyFileDetailed(f.policyPath);
  assert.equal(loaded.policy.mode, "fail-closed");
  assert.equal(loaded.modeSource, "explicit", "the mode is written explicitly, not left to the default");
  assert.deepEqual(loaded.policy.egressAllow, [
    { host: "registry.npmjs.org", port: 443 },
    { host: "github.com", port: 443 },
  ]);
});

void test("the init policy loads with the shell form of exec permitted, and the same policy with shellEnabled false refuses it (P103)", async (t) => {
  const f = fixture();
  assert.equal((await runInit(f, explicitArgs(f))).exitCode, 0);
  const loaded = loadPolicyFileDetailed(f.policyPath).policy;
  assert.equal(loaded.shellEnabled, true);

  const allowed = makeHarness(t, { policy: loaded });
  const done = await allowed.dispatcher.call({ exec: { shell: true, script: "echo hi" } });
  assert.equal(done.outcome, "done");
  assert.deepEqual(allowed.runs[0]?.argv.slice(-3), ["/bin/sh", "-c", "echo hi"]);

  const refused = makeHarness(t, { policy: { ...loaded, shellEnabled: false } });
  assert.deepEqual(
    await refused.dispatcher.call({ exec: { shell: true, script: "echo hi" } }),
    refusal("exec", "SHELL_NOT_ALLOWED", false),
  );
  assert.equal(refused.runs.length, 0);
  assert.match(ERROR_CATALOGUE["SHELL_NOT_ALLOWED"].reason, /shellEnabled.*"sh", "-c"/);
});

void test("the state directory is created at mode 0700 without changing existing ancestor modes (ONB-01)", async () => {
  const f = fixture();
  const parent = join(f.root, "parent");
  mkdirSync(parent);
  chmodSync(parent, 0o755);
  const stateDir = join(parent, "state");
  const result = await runInit(f, ["--image", IMAGE, "--workspace", f.workspace, "--state-dir", stateDir]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(modeOf(stateDir), 0o700);
  assert.equal(modeOf(parent), 0o755, "a parent directory keeps its own mode");
  assert.equal(modeOf(f.root), 0o755, "the scratch root keeps its own mode");
});

void test("init provisions the runtime loader's default private roots, without config overrides (ONB-01, ONB-03)", async () => {
  for (const mask of [0o022, 0o077]) {
    const f = fixture();
    chmodSync(f.workspace, 0o750);
    const previousMask = process.umask(mask);
    try {
      const result = await runInit(f, explicitArgs(f));
      assert.equal(result.exitCode, 0, result.stderr);
      const input = JSON.parse(readFileSync(f.configPath, "utf8")) as Record<string, unknown>;
      const runtime = runtimeRootsOf(loadRuntimeConfig(input));
      for (const path of [f.stateDir, runtime.secretRoot, runtime.sandboxStateRoot]) {
        assert.equal(lstatSync(path).isDirectory(), true, path);
        assert.equal(modeOf(path), 0o700, path);
      }
      assert.deepEqual(readdirSync(runtime.secretRoot), []);
      assert.deepEqual(readdirSync(runtime.sandboxStateRoot), []);
      assert.equal(Object.hasOwn(input, "secretRoot"), false, "the runtime loader remains the only default derivation");
      assert.equal(Object.hasOwn(input, "sandboxStateRoot"), false);
      assert.equal(modeOf(f.configPath), 0o600);
      assert.equal(modeOf(f.policyPath), 0o600);
      assert.equal(modeOf(f.workspace), 0o750, "workspace mode is never changed");
      assert.equal(modeOf(f.root), 0o755, "ancestor mode is never changed");
    } finally {
      process.umask(previousMask);
    }
  }
});

void test("safe existing private roots retain their identity and contents while a missing peer is created (ONB-01, ONB-03)", async () => {
  for (const existing of [["secrets"], ["sandboxes"], ["secrets", "sandboxes"]]) {
    const f = fixture();
    mkdirSync(f.stateDir, { mode: 0o700 });
    const identities = new Map<string, number>();
    for (const name of existing) {
      const path = join(f.stateDir, name);
      mkdirSync(path, { mode: 0o700 });
      writeFileSync(join(path, "retained"), SENTINEL);
      identities.set(path, lstatSync(path).ino);
    }
    const result = await runInit(f, explicitArgs(f));
    assert.equal(result.exitCode, 0, result.stderr);
    for (const name of ["secrets", "sandboxes"]) {
      const path = join(f.stateDir, name);
      assert.equal(modeOf(path), 0o700);
      if (identities.has(path)) {
        assert.equal(lstatSync(path).ino, identities.get(path));
        assert.equal(readFileSync(join(path, "retained"), "utf8"), SENTINEL);
      } else {
        assert.deepEqual(readdirSync(path), []);
      }
    }
  }
});

void test("unsafe existing private roots refuse before any template or missing peer is created (ONB-01, ONB-03)", async () => {
  for (const name of ["secrets", "sandboxes"]) {
    for (const kind of ["link", "dangling-link", "file", "mode", "special-mode"] as const) {
      const f = fixture();
      mkdirSync(f.stateDir, { mode: 0o700 });
      const path = join(f.stateDir, name);
      const target = join(f.root, "outside");
      if (kind === "link") {
        mkdirSync(target, { mode: 0o755 });
        writeFileSync(join(target, "retained"), SENTINEL);
        symlinkSync(target, path);
      } else if (kind === "dangling-link") {
        symlinkSync(target, path);
      } else if (kind === "file") {
        writeFileSync(path, SENTINEL);
      } else {
        mkdirSync(path);
        chmodSync(path, kind === "mode" ? 0o755 : 0o1700);
      }
      const before = lstatSync(path);
      const result = await runInit(f, explicitArgs(f));
      assert.equal(result.exitCode, 1, `${name}: ${kind}`);
      assert.equal(result.stdout, "SCHEMA_INVALID\n");
      assert.ok(result.stderr.includes(path), result.stderr);
      assert.equal(existsSync(f.configPath), false);
      assert.equal(existsSync(f.policyPath), false);
      assert.equal(existsSync(join(f.root, "config")), false);
      assert.deepEqual(readdirSync(f.stateDir), [name], "preflight must inspect both roots before creating either");
      assert.equal(lstatSync(path).ino, before.ino);
      assert.equal(lstatSync(path).mode, before.mode, "unsafe entries are refused, never repaired");
      if (kind === "link") {
        assert.equal(modeOf(target), 0o755);
        assert.equal(readFileSync(join(target, "retained"), "utf8"), SENTINEL);
      } else if (kind === "dangling-link") {
        assert.equal(existsSync(target), false);
      } else if (kind === "file") {
        assert.equal(readFileSync(path, "utf8"), SENTINEL);
      }
    }
  }
});

for (const name of ["state", "secrets", "sandboxes", "workspace"]) {
  void test(`init refuses a foreign-owned ${name} without changing it (ONB-01, ONB-03)`, async (t) => {
    const f = fixture();
    mkdirSync(f.stateDir, { mode: 0o700 });
    const path = name === "state" ? f.stateDir : name === "workspace" ? f.workspace : join(f.stateDir, name);
    if (name === "secrets" || name === "sandboxes") {
      mkdirSync(path, { mode: 0o700 });
    }
    const before = lstatSync(path);
    reportForeignOwner(t, path);
    const result = await runInit(f, explicitArgs(f));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.match(result.stderr, /not owned by this account/);
    assert.equal(lstatSync(path).ino, before.ino);
    assert.equal(lstatSync(path).mode, before.mode);
    assert.equal(existsSync(f.configPath), false);
    assert.equal(existsSync(f.policyPath), false);
    assert.equal(existsSync(join(f.root, "config")), false);
    assert.deepEqual(readdirSync(f.stateDir), name === "secrets" || name === "sandboxes" ? [name] : []);
  });
}

void test("a second init refuses without altering templates or private roots (ONB-01, ONB-03)", async () => {
  const f = fixture();
  assert.equal((await runInit(f, explicitArgs(f))).exitCode, 0);
  const config = readFileSync(f.configPath, "utf8");
  const policy = readFileSync(f.policyPath, "utf8");
  const secret = join(f.stateDir, "secrets", "retained");
  writeFileSync(secret, SENTINEL);
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /already exists/);
  assert.equal(readFileSync(f.configPath, "utf8"), config);
  assert.equal(readFileSync(f.policyPath, "utf8"), policy);
  assert.equal(readFileSync(secret, "utf8"), SENTINEL);
  assert.equal(modeOf(join(f.stateDir, "secrets")), 0o700);
  assert.equal(modeOf(join(f.stateDir, "sandboxes")), 0o700);
});

void test("without --state-dir the state directory comes from an absolute XDG_STATE_HOME (ONB-01)", async () => {
  const f = fixture();
  const defaultState = join(f.root, "xdg-state", "realm");
  const result = await runCli(["init", "--image", IMAGE, "--workspace", f.workspace], { env: f.env, cwd: f.root });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(modeOf(defaultState), 0o700);
  const config = JSON.parse(readFileSync(f.configPath, "utf8")) as { readonly stateDir: string };
  assert.equal(config.stateDir, defaultState);
});

void test("the workspace root defaults to the current directory (ONB-01)", async () => {
  const f = fixture();
  const result = await runCli(["init", "--image", IMAGE, "--state-dir", f.stateDir], {
    env: f.env,
    cwd: f.workspace,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const config = JSON.parse(readFileSync(f.configPath, "utf8")) as { readonly workspaceRoot: string };
  assert.equal(config.workspaceRoot, f.workspace);
});

void test("an existing config.json is refused, named, and left as it was (ONB-01)", async () => {
  const f = fixture();
  mkdirSync(join(f.root, "config", "realm"), { recursive: true });
  writeFileSync(f.configPath, SENTINEL);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /refusing to overwrite/);
  assert.ok(result.stderr.includes(f.configPath), "the refusal names the file");
  assert.equal(result.stderr.includes(SENTINEL), false, "the refusal never prints file contents");
  assert.equal(readFileSync(f.configPath, "utf8"), SENTINEL);
  assert.equal(existsSync(f.policyPath), false, "nothing else is written");
  assert.equal(existsSync(f.stateDir), false);
});

void test("an existing policy.json is refused, named, and left as it was (ONB-01)", async () => {
  const f = fixture();
  mkdirSync(f.stateDir, { mode: 0o700 });
  chmodSync(f.stateDir, 0o700);
  writeFileSync(f.policyPath, SENTINEL);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.ok(result.stderr.includes(f.policyPath), "the refusal names the file");
  assert.equal(result.stderr.includes(SENTINEL), false, "the refusal never prints file contents");
  assert.equal(readFileSync(f.policyPath, "utf8"), SENTINEL);
  assert.equal(existsSync(f.configPath), false, "config.json is not written when policy.json exists");
});

void test("a symlinked config.json target is refused before any write (ONB-01)", async () => {
  const f = fixture();
  const target = join(f.root, "target.json");
  writeFileSync(target, SENTINEL);
  mkdirSync(join(f.root, "config", "realm"), { recursive: true });
  symlinkSync(target, f.configPath);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /symbolic link/);
  assert.equal(readFileSync(target, "utf8"), SENTINEL, "the symlink target is untouched");
  assert.equal(lstatSync(f.configPath).isSymbolicLink(), true, "the symlink is left in place");
  assert.equal(existsSync(f.policyPath), false);
});

void test("a dangling symlink at config.json is refused and its target is not created (ONB-01)", async () => {
  const f = fixture();
  const target = join(f.root, "absent.json");
  mkdirSync(join(f.root, "config", "realm"), { recursive: true });
  symlinkSync(target, f.configPath);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /symbolic link/);
  assert.equal(existsSync(target), false, "a dangling link is not followed to create its target");
});

void test("a symlinked policy.json target is refused before any write (ONB-01)", async () => {
  const f = fixture();
  const target = join(f.root, "policy-target.json");
  writeFileSync(target, SENTINEL);
  mkdirSync(f.stateDir, { mode: 0o700 });
  chmodSync(f.stateDir, 0o700);
  symlinkSync(target, f.policyPath);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /symbolic link/);
  assert.equal(readFileSync(target, "utf8"), SENTINEL, "the symlink target is untouched");
  assert.equal(existsSync(f.configPath), false);
});

void test("a symlinked state directory is refused (ONB-01)", async () => {
  const f = fixture();
  const real = join(f.root, "real-state");
  mkdirSync(real, { mode: 0o700 });
  chmodSync(real, 0o700);
  symlinkSync(real, f.stateDir);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /state directory is a symbolic link/);
  assert.equal(existsSync(join(real, "policy.json")), false, "nothing is written through the link");
  assert.equal(existsSync(f.configPath), false);
});

void test("a state directory reached through a workspace alias is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const alias = join(f.root, "alias");
  symlinkSync(f.workspace, alias);
  const result = await runCli(
    ["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", join(alias, "state")],
    { env: f.env, cwd: f.root },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.equal(existsSync(join(f.workspace, "state")), false, "nothing is created inside the workspace");
  assert.equal(existsSync(f.configPath), false);
});

void test("a dangling symlink on the state path is refused and its target is not created (ONB-01)", async () => {
  const f = fixture();
  const target = join(f.root, "absent-state");
  const dangling = join(f.root, "dangling");
  symlinkSync(target, dangling);
  const result = await runCli(
    ["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", join(dangling, "state")],
    { env: f.env, cwd: f.root },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /symbolic link that cannot be resolved/);
  assert.equal(existsSync(target), false, "a dangling link is not followed to create its target");
  assert.equal(existsSync(f.configPath), false);
});

void test("an existing state directory that is not mode 0700 is refused, not changed (ONB-01)", async () => {
  const f = fixture();
  mkdirSync(f.stateDir);
  chmodSync(f.stateDir, 0o755);

  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /mode 755/);
  assert.equal(modeOf(f.stateDir), 0o755, "init does not change a directory it did not create");
  assert.equal(existsSync(f.policyPath), false);
});

void test("the digest comes from --image and is written into config.json (ONB-01)", async () => {
  const f = fixture();
  const digest = `sha256:${"0123456789abcdef".repeat(4)}`;
  const image = `localhost/realm-agentos@${digest}`;
  const result = await runCli(
    ["init", "--image", image, "--workspace", f.workspace, "--state-dir", f.stateDir],
    { env: f.env, cwd: f.root },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const config = JSON.parse(readFileSync(f.configPath, "utf8")) as { readonly image: string };
  assert.equal(config.image, image);
});

void test("no --image anywhere is a usage refusal and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const result = await runInit(f, ["--workspace", f.workspace, "--state-dir", f.stateDir]);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^realm init: usage: realm init --image/);
  assertNothingWritten(f);
});

void test("a malformed digest is refused and writes nothing (ONB-01)", async () => {
  const malformed = [
    "registry.example.com/realm/workload:latest",
    `registry.example.com/realm/workload@sha256:${"a".repeat(63)}`,
    `registry.example.com/realm/workload@sha256:${"a".repeat(65)}`,
    `registry.example.com/realm/workload@sha256:${"A".repeat(64)}`,
    `registry.example.com/realm/workload@sha256:${"g".repeat(64)}`,
    `@sha256:${"a".repeat(64)}`,
    "",
  ];
  for (const image of malformed) {
    const f = fixture();
    const result = await runCli(
      ["init", "--image", image, "--workspace", f.workspace, "--state-dir", f.stateDir],
      { env: f.env, cwd: f.root },
    );
    assert.equal(result.exitCode, 1, `refused: ${JSON.stringify(image)}`);
    assert.equal(result.stdout, "SCHEMA_INVALID\n");
    assert.match(result.stderr, /digest-pinned reference/);
    assertNothingWritten(f);
  }
});

void test("a relative --workspace is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const result = await runInit(f, ["--image", IMAGE, "--workspace", "relative/dir", "--state-dir", f.stateDir]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /--workspace must be an absolute path/);
  assertNothingWritten(f);
});

void test("a relative --state-dir is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const result = await runInit(f, ["--image", IMAGE, "--workspace", f.workspace, "--state-dir", "state"]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /--state-dir must be an absolute path/);
  assertNothingWritten(f);
});

void test("a workspace root that does not exist is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const missing = join(f.root, "missing");
  const result = await runInit(f, ["--image", IMAGE, "--workspace", missing, "--state-dir", f.stateDir]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /does not exist/);
  assertNothingWritten(f);
});

void test("a state directory inside the workspace is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const inside = join(f.workspace, "state");
  const result = await runCli(["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", inside], {
    env: f.env,
    cwd: f.root,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
  assert.equal(existsSync(inside), false);
  assert.equal(existsSync(f.configPath), false);
});

void test("a workspace inside the state directory is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const workspace = join(f.stateDir, "workspace");
  mkdirSync(f.stateDir, { mode: 0o700 });
  chmodSync(f.stateDir, 0o700);
  mkdirSync(workspace);
  const result = await runCli(["init", "--image", IMAGE, "--workspace", workspace, "--state-dir", f.stateDir], {
    env: f.env,
    cwd: f.root,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /inside the state directory/);
  assert.equal(existsSync(f.policyPath), false);
  assert.equal(existsSync(f.configPath), false);
});

void test("a state directory that puts the daemon channel socket over 107 bytes is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  assert.ok(Buffer.byteLength(f.root) < 40, "scratch root too long for the boundary test");
  const extra = channelSocketExtraBytes(f.workspace);
  const stateDir = join(f.root, "s".repeat(108 - extra - Buffer.byteLength(f.root) - 1));
  assert.equal(Buffer.byteLength(channelControlPathOf(stateDir, f.workspace)), 108);

  const result = await runCli(["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", stateDir], {
    env: f.env,
    cwd: f.root,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /107 bytes/);
  assert.match(result.stderr, /--state-dir/);
  assert.equal(existsSync(stateDir), false, "the state directory must not be created");
  assert.equal(existsSync(join(stateDir, "policy.json")), false, "policy.json must not be written");
  assert.equal(existsSync(f.configPath), false, "config.json must not be written");
});

void test("a state directory that puts the daemon channel socket at exactly 107 bytes is accepted (ONB-01)", async () => {
  const f = fixture();
  assert.ok(Buffer.byteLength(f.root) < 40, "scratch root too long for the boundary test");
  const extra = channelSocketExtraBytes(f.workspace);
  const stateDir = join(f.root, "s".repeat(107 - extra - Buffer.byteLength(f.root) - 1));
  assert.equal(Buffer.byteLength(channelControlPathOf(stateDir, f.workspace)), 107);

  const result = await runCli(["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", stateDir], {
    env: f.env,
    cwd: f.root,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(modeOf(stateDir), 0o700);
});

void test("a workspace that is a symbolic link is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const link = join(f.root, "workspace-link");
  symlinkSync(f.workspace, link);
  const result = await runInit(f, ["--image", IMAGE, "--workspace", link, "--state-dir", f.stateDir]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /--workspace must be an existing directory/);
  assertNothingWritten(f);
});

void test("a config.json inside the workspace is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const env: EnvironmentLike = { ...f.env, XDG_CONFIG_HOME: join(f.workspace, "config") };
  const result = await runCli(["init", ...explicitArgs(f)], { env, cwd: f.root });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /config\.json must not be inside the workspace root/);
  assert.equal(existsSync(f.stateDir), false, "the state directory must not be created");
  assert.equal(existsSync(join(f.workspace, "config")), false, "the config directory must not be created");
});

void test("an existing config directory keeps its mode, and only the two templates are written (ONB-01)", async () => {
  const f = fixture();
  const dir = join(f.root, "config", "realm");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(modeOf(dir), 0o755, "an existing config directory is not chmodded");
  assert.deepEqual(readdirSync(dir).sort(), ["config.json"]);
  assert.equal(modeOf(f.configPath), 0o600);
  assert.equal(modeOf(f.policyPath), 0o600);
});

void test("a missing config home is refused and writes nothing (ONB-01)", async () => {
  const f = fixture();
  const env: EnvironmentLike = { PATH: "/usr/bin" };
  const result = await runCli(["init", "--image", IMAGE, "--workspace", f.workspace, "--state-dir", f.stateDir], {
    env,
    cwd: f.root,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /XDG_CONFIG_HOME or HOME/);
  assert.equal(existsSync(f.stateDir), false);
});

void test("unknown, repeated, or valueless flags are usage errors and write nothing (ONB-01)", async () => {
  const f = fixture();
  const invocations: string[][] = [
    [],
    ["--image"],
    ["--image", IMAGE, "--image", IMAGE],
    ["--bogus", "x", "--image", IMAGE],
    ["--image", IMAGE, "--workspace"],
  ];
  for (const words of invocations) {
    const result = await runInit(f, words);
    assert.equal(result.exitCode, 2, JSON.stringify(words));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^realm init: usage:/);
    assertNothingWritten(f);
  }
});

void test("init is a catalogued command and appears in the usage (ONB-01)", async () => {
  assert.ok((CLI_COMMANDS as readonly string[]).includes("init"));
  const result = await runCli(["frobnicate"], { env: fixture().env });
  assert.equal(result.exitCode, 2);
  assert.ok(result.stderr.split(/[^A-Za-z]+/).includes("init"));
});

void test("a flag in a value position is a usage error, not a value (ONB-01)", async () => {
  const f = fixture();
  const invocations: string[][] = [
    ["--image", "--workspace", f.workspace],
    ["--workspace", "--image", IMAGE],
    ["--image", IMAGE, "--state-dir", "--workspace", f.workspace],
    ["--image", IMAGE, "--workspace", "--state-dir", f.stateDir],
  ];
  for (const words of invocations) {
    const result = await runInit(f, words);
    assert.equal(result.exitCode, 2, JSON.stringify(words));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^realm init: usage:/);
    assertNothingWritten(f);
  }
});

void test("a directory that cannot be created is refused, naming it and the error (ONB-01)", async () => {
  const f = fixture();
  const blocker = join(f.root, "blocker");
  writeFileSync(blocker, SENTINEL);
  const result = await runInit(f, [
    "--image",
    IMAGE,
    "--workspace",
    f.workspace,
    "--state-dir",
    join(blocker, "state"),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "WRITE_NOT_ATOMIC\n");
  assert.ok(result.stderr.includes(blocker), result.stderr);
  assert.match(result.stderr, /EEXIST|ENOTDIR/);
  assert.equal(readFileSync(blocker, "utf8"), SENTINEL, "the file in the way is untouched");
  assertNothingWritten(f);
});

// Drives runInit directly: the afterLink seam is not reachable through runCli.
void test("a failure after a name is linked leaves no published or temp file (ONB-01)", () => {
  for (const failing of ["policy", "config"] as const) {
    const f = fixture();
    const failAt = failing === "policy" ? f.policyPath : f.configPath;
    const args = { image: IMAGE, workspace: f.workspace, stateDir: f.stateDir };
    const afterLink = (path: string): void => {
      if (path === failAt) {
        throw new Error("injected after link");
      }
    };
    assert.throws(
      () => runInitDirect(args, { env: f.env, cwd: f.root, afterLink }),
      (error: unknown) => error instanceof InitRefusal && error.code === "WRITE_NOT_ATOMIC",
      failing,
    );
    assert.equal(existsSync(f.policyPath), false, `${failing}: policy.json is removed`);
    assert.equal(existsSync(f.configPath), false, `${failing}: config.json is removed`);
    assert.deepEqual(readdirSync(f.stateDir).sort(), ["sandboxes", "secrets"], `${failing}: no template or temp remains`);
    for (const name of ["secrets", "sandboxes"]) {
      const path = join(f.stateDir, name);
      assert.deepEqual(readdirSync(path), [], `${failing}: private roots remain empty`);
      assert.equal(modeOf(path), 0o700);
    }
    assert.deepEqual(
      readdirSync(join(f.root, "config", "realm")),
      [],
      `${failing}: the config directory holds no temp file`,
    );
  }
});

void test("a CLI publication failure after preflight rolls back templates and reports retained directories (ONB-01)", async (t) => {
  const f = fixture();
  const real = fs.linkSync;
  const mocked = t.mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike): void => {
    if (target === f.configPath) {
      throw Object.assign(new Error("injected publication failure"), { code: "EIO" });
    }
    real(existing, target);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "WRITE_NOT_ATOMIC\n");
  assert.ok(result.stderr.includes(f.configPath), result.stderr);
  assert.match(result.stderr, /EIO/);
  assert.match(result.stderr, /directories created by this run remain/);
  assert.equal(existsSync(f.policyPath), false, "the first publication is rolled back");
  assert.equal(existsSync(f.configPath), false);
  assert.deepEqual(readdirSync(dirname(f.configPath)), [], "no temporary template remains");
  assert.deepEqual(readdirSync(f.stateDir).sort(), ["sandboxes", "secrets"]);
  for (const path of [f.stateDir, join(f.stateDir, "secrets"), join(f.stateDir, "sandboxes")]) {
    assert.equal(modeOf(path), 0o700);
    assert.ok(result.stderr.includes(path), "retained directories are named rather than silently left behind");
  }
});

void test("a racing config publisher is not clobbered and the first template is rolled back (ONB-01)", () => {
  const f = fixture();
  assert.throws(
    () => runInitDirect(
      { image: IMAGE, workspace: f.workspace, stateDir: f.stateDir },
      {
        env: f.env,
        cwd: f.root,
        afterLink: (path) => {
          if (path === f.policyPath) {
            writeFileSync(f.configPath, SENTINEL, { flag: "wx", mode: 0o600 });
          }
        },
      },
    ),
    (error: unknown) => error instanceof InitRefusal && error.code === "SCHEMA_INVALID",
  );
  assert.equal(readFileSync(f.configPath, "utf8"), SENTINEL);
  assert.equal(existsSync(f.policyPath), false);
  assert.deepEqual(readdirSync(dirname(f.configPath)), ["config.json"]);
  assert.deepEqual(readdirSync(f.stateDir).sort(), ["sandboxes", "secrets"]);
});

void test("a file at stateDir is refused without creating private roots or templates (ONB-01)", async () => {
  const f = fixture();
  writeFileSync(f.stateDir, SENTINEL);
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /not a directory/);
  assert.equal(readFileSync(f.stateDir, "utf8"), SENTINEL);
  assert.equal(existsSync(f.configPath), false);
  assert.equal(existsSync(join(f.root, "config")), false);
});

void test("a symlinked state ancestor is refused without changing its target (ONB-01, ONB-03)", async () => {
  const f = fixture();
  const target = join(f.root, "outside");
  const alias = join(f.root, "alias");
  mkdirSync(target);
  chmodSync(target, 0o755);
  symlinkSync(target, alias);
  const result = await runInit(f, [
    "--image", IMAGE, "--workspace", f.workspace, "--state-dir", join(alias, "state"),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.match(result.stderr, /symbolic link/);
  assert.equal(modeOf(target), 0o755);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(f.configPath), false);
  assert.equal(existsSync(join(f.root, "config")), false);
});

void test("a trailing separator cannot hide a symlinked state directory (ONB-01)", async () => {
  const f = fixture();
  const target = join(f.root, "outside");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, f.stateDir);
  const result = await runInit(f, [
    "--image", IMAGE, "--workspace", f.workspace, "--state-dir", `${f.stateDir}/`,
  ]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /symbolic link/);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(f.configPath), false);
});

void test("a root that becomes unsafe after preflight is refused at creation, not chmodded (ONB-01, ONB-03)", async (t) => {
  const f = fixture();
  const sandboxRoot = join(f.stateDir, "sandboxes");
  const real = fs.mkdirSync;
  const mocked = t.mock.method(fs, "mkdirSync", ((path: fs.PathLike, options?: fs.MakeDirectoryOptions): string | undefined => {
    const made = real(path, options);
    if (path === f.stateDir) {
      writeFileSync(sandboxRoot, SENTINEL);
    }
    return made;
  }) as typeof fs.mkdirSync);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "SCHEMA_INVALID\n");
  assert.ok(result.stderr.includes(sandboxRoot), result.stderr);
  assert.match(result.stderr, /not a directory/);
  assert.match(result.stderr, /directories created by this run remain/);
  assert.equal(readFileSync(sandboxRoot, "utf8"), SENTINEL);
  assert.equal(existsSync(f.policyPath), false);
  assert.equal(existsSync(f.configPath), false);
  assert.equal(existsSync(join(f.root, "config")), false);
  assert.equal(modeOf(join(f.stateDir, "secrets")), 0o700);
});

void test("failure to create a private root is a CLI write failure with no published templates (ONB-01, ONB-03)", async (t) => {
  const f = fixture();
  const sandboxRoot = join(f.stateDir, "sandboxes");
  const real = fs.mkdirSync;
  const mocked = t.mock.method(fs, "mkdirSync", ((path: fs.PathLike, options?: fs.MakeDirectoryOptions): string | undefined => {
    if (path === sandboxRoot) {
      throw Object.assign(new Error("injected mkdir refusal"), { code: "EACCES" });
    }
    return real(path, options);
  }) as typeof fs.mkdirSync);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const result = await runInit(f, explicitArgs(f));
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "WRITE_NOT_ATOMIC\n");
  assert.ok(result.stderr.includes(sandboxRoot), result.stderr);
  assert.match(result.stderr, /EACCES/);
  assert.match(result.stderr, /directories created by this run remain/);
  assert.equal(existsSync(f.policyPath), false);
  assert.equal(existsSync(f.configPath), false);
  assert.equal(existsSync(join(f.root, "config")), false);
  assert.deepEqual(readdirSync(f.stateDir), ["secrets"]);
  assert.equal(modeOf(join(f.stateDir, "secrets")), 0o700);
});

void test("a failed rollback explicitly names the published policy that could not be removed (ONB-01)", (t) => {
  const f = fixture();
  const real = fs.unlinkSync;
  const mocked = t.mock.method(fs, "unlinkSync", (path: fs.PathLike): void => {
    if (path === f.policyPath) {
      throw Object.assign(new Error("injected cleanup refusal"), { code: "EACCES" });
    }
    real(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(
    () => runInitDirect(
      { image: IMAGE, workspace: f.workspace, stateDir: f.stateDir },
      {
        env: f.env,
        cwd: f.root,
        afterLink: (path) => {
          if (path === f.configPath) {
            throw new Error("injected failure after second publication");
          }
        },
      },
    ),
    (error: unknown) => error instanceof InitRefusal
      && error.code === "CLEANUP_FAILED"
      && error.detail.includes(f.policyPath)
      && error.detail.includes("remove it before retrying"),
  );
  assert.equal(existsSync(f.configPath), false);
  assert.equal(existsSync(f.policyPath), true, "the reported failed cleanup is observable");
  assert.deepEqual(readdirSync(dirname(f.configPath)), []);
  assert.deepEqual(readdirSync(f.stateDir).sort(), ["policy.json", "sandboxes", "secrets"]);
});
// init's host auto-install (ONB-01): runInitWithHosts drives the real adapters against a fixture HOME. A host is
// detected when one of its homes exists; the undetected ones are silent. Fixture HOME is <root>/home.
function fixtureHome(f: Fixture): string {
  return join(f.root, "home");
}

// --hosts needs `realm` on PATH: the fixture's otherwise empty bin directory gets an executable of that name.
function hostsArgs(f: Fixture): { readonly image: string; readonly workspace: string; readonly stateDir: string; readonly hosts: true } {
  writeFileSync(join(f.root, "empty-bin", "realm"), "#!/bin/sh\n", { mode: 0o755 });
  return { image: IMAGE, workspace: f.workspace, stateDir: f.stateDir, hosts: true };
}

void test("init auto-installs the detected CLI hosts and skips the undetected ones (ONB-01)", async () => {
  const f = fixture();
  const home = fixtureHome(f);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".codex"));
  const { summary, notes } = await runInitWithHosts(
    hostsArgs(f),
    { env: f.env, cwd: f.root },
  );
  assert.deepEqual(summary, { config: f.configPath, policy: f.policyPath, stateDir: f.stateDir, mode: "fail-closed" });
  assert.deepEqual(notes, ["realm init host claude: installed", "realm init host codex: installed"]);
  const claude = readFileSync(join(home, ".claude.json"), "utf8");
  assert.match(claude, /"mcpServers"/);
  assert.match(claude, /"realm"/);
  assert.match(claude, /"claude"/);
  assert.match(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.realm\]/);
});

void test("init still succeeds with no detected CLI hosts (ONB-01)", async () => {
  const f = fixture();
  const home = fixtureHome(f);
  mkdirSync(home, { recursive: true });
  const { summary, notes } = await runInitWithHosts(
    hostsArgs(f),
    { env: f.env, cwd: f.root },
  );
  assert.equal(summary.stateDir, f.stateDir);
  assert.deepEqual(notes, []);
  assert.equal(existsSync(join(home, ".claude.json")), false, "no host entry is written for an undetected host");
});

void test("one host's install failure is a note and leaves the others installed (ONB-01)", async () => {
  const f = fixture();
  const home = fixtureHome(f);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".codex"));
  const { summary, notes } = await runInitWithHosts(
    hostsArgs(f),
    {
      env: f.env,
      cwd: f.root,
      hostRuntimes: { ...HOST_RUNTIMES, codex: { ...HOST_RUNTIMES.codex, recipe: null } },
    },
  );
  assert.equal(summary.stateDir, f.stateDir, "the init summary is unaffected by a host failure");
  assert.deepEqual(notes, ["realm init host claude: installed", "realm init host codex: failed (POLICY_DENIED)"]);
  assert.match(readFileSync(join(home, ".claude.json"), "utf8"), /"realm"/, "the healthy host still installs");
});

void test("a second host pass is a silent no-op: the installer receipt makes it idempotent (ONB-01)", async () => {
  const f = fixture();
  const home = fixtureHome(f);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".codex"));
  const { summary } = await runInitWithHosts(
    hostsArgs(f),
    { env: f.env, cwd: f.root },
  );
  const second = await autoInstallHosts({ env: f.env, stateDir: summary.stateDir });
  assert.deepEqual(second, [], "an already-installed host changes nothing and says nothing");
  assert.match(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.realm\]/);
});

void test("init writes no host entry without --hosts, and --hosts writes nothing while realm is not on PATH (ONB-01)", async () => {
  const f = fixture();
  const home = fixtureHome(f);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".claude"));
  const args = parseInitArgs([...explicitArgs(f), "--hosts"]);
  assert.ok(args, "the valueless flag parses");
  assert.equal(args.hosts, true);
  await assert.rejects(
    runInitWithHosts(args, { env: { ...f.env, PATH: "" }, cwd: f.root }),
    (error: unknown) => error instanceof InitRefusal && error.code === "POLICY_DENIED",
  );
  assertNothingWritten(f);
  const { summary, notes } = await runInitWithHosts({ ...args, hosts: false }, { env: f.env, cwd: f.root });
  assert.equal(summary.stateDir, f.stateDir);
  assert.deepEqual(notes, []);
  assert.equal(existsSync(join(home, ".claude.json")), false, "no host entry is written without --hosts");
  const usageCases: string[][] = [
    ["--hosts", "--hosts"],
    ["--hosts", "extra"],
  ];
  for (const tail of usageCases) {
    const other = fixture();
    const result = await runInit(other, [...explicitArgs(other), ...tail]);
    assert.equal(result.exitCode, 2, JSON.stringify(tail));
    assert.match(result.stderr, /^realm init: usage:/);
    assertNothingWritten(other);
  }
});
