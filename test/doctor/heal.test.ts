import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requiredCapability } from "../../src/capability/admit.js";
import { runCli } from "../../src/cli/main.js";
import { validate } from "../../src/contract/validate.js";
import { runChecks as runDoctorChecks, type CheckResult, type DoctorOptions } from "../../src/doctor/checks.js";
import { runHeal, type HealFinding } from "../../src/doctor/heal.js";
import { MCP_TOOL_DESCRIPTORS } from "../../src/mcp/server.js";
import { RealmError } from "../../src/core/errors.js";
import type { RuntimeConfig } from "../../src/runtime/config.js";

function base(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-heal-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function places(root: string): { readonly home: string; readonly workspace: string; readonly stateDir: string } {
  const home = join(root, "home");
  mkdirSync(home);
  const workspace = join(home, "work", "project");
  mkdirSync(workspace, { recursive: true });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o700);
  return { home, workspace, stateDir };
}

function check(id: CheckResult["id"], status: CheckResult["status"]): CheckResult {
  return { id, status, detail: "test", fix: status === "pass" ? null : "manual step" };
}

const noFindings = (): Promise<readonly HealFinding[]> => Promise.resolve([]);

// The real doctor, narrowed to the one item under test, with every command and socket refused
// so no process runs and no socket opens (the checks.test.ts wrapper's posture).
function traversableOnly(options: DoctorOptions): Promise<readonly CheckResult[]> {
  return runDoctorChecks({
    ...options,
    runCommand: () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
    connectSocket: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
  }).then((results) => results.filter((result) => result.id === "workspace-traversable"));
}

void test("heal creates a missing run directory through the pinned 0700 subset and then is idempotent", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  const runChecks = (): Promise<readonly CheckResult[]> =>
    Promise.resolve([check("state-dir", existsSync(join(stateDir, "run")) ? "pass" : "fail")]);
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks,
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, true);
  assert.equal(report.attempts, 1);
  assert.deepEqual(report.remaining, []);
  assert.equal(statSync(join(stateDir, "run")).mode & 0o777, 0o700);

  const again = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks,
    preDiagnose: noFindings,
  });
  assert.equal(again.healthy, true);
  assert.equal(again.attempts, 0);
  assert.deepEqual(again.actions, []);
});

void test("heal on a healthy daemon with no agentos probe is healthy and ensures nothing", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  mkdirSync(join(stateDir, "run"));
  chmodSync(join(stateDir, "run"), 0o700);
  let ensured = 0;
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    preDiagnose: noFindings,
    runChecks: (options) =>
      runDoctorChecks({
        ...options,
        runCommand: () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
        connectSocket: () => Promise.resolve(),
      }).then((results) => results.filter((result) => result.id === "control-channel" || result.id === "agentos")),
    ensureDaemon: () => {
      ensured += 1;
      return Promise.resolve();
    },
  });
  assert.equal(report.healthy, true);
  assert.equal(report.attempts, 0);
  assert.equal(ensured, 0);
});

void test("heal loosens only a workspace the policy and the configured root admit", async (t) => {
  const root = base(t);
  const { home, workspace, stateDir } = places(root);
  const sibling = join(home, "work", "other");
  mkdirSync(sibling);
  chmodSync(sibling, 0o770);
  chmodSync(workspace, 0o770);
  const policyPath = join(root, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ workspaceRoots: [workspace] }));
  const runtimeConfig: RuntimeConfig = {
    image: `realm-test@sha256:${"a".repeat(64)}`,
    stateDir,
    workspaceRoot: join(home, "work"),
    secretRoot: join(root, "secrets"),
    sandboxStateRoot: join(root, "sandboxes"),
  };
  const heal = (target: string) =>
    runHeal({ stateDir, policyPath, runtimeConfig, env: { HOME: home }, workspace: target, runChecks: traversableOnly, preDiagnose: noFindings });

  const refused = await heal(sibling);
  assert.equal(refused.healthy, false);
  assert.equal(refused.actions[0]?.outcome, "refused");
  assert.equal(refused.actions[0].detail, "POLICY_DENIED");
  assert.equal(statSync(sibling).mode & 0o777, 0o770);

  const admitted = await heal(workspace);
  assert.equal(admitted.healthy, true);
  assert.equal(statSync(workspace).mode & 0o777, 0o771);
});

void test("heal reports a symlink refusal instead of improvising around it", async (t) => {
  const root = base(t);
  const { home, workspace, stateDir } = places(root);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(stateDir, "run"));
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("state-dir", "fail")]),
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["state-dir"]);
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0]?.outcome, "refused");
  assert.match(report.actions[0].detail ?? "", /symlink/);
});

void test("heal provisions the configured private roots at 0700 and never the workspace", async (t) => {
  const root = base(t);
  const { home, workspace, stateDir } = places(root);
  const secretRoot = join(root, "secrets");
  const sandboxStateRoot = join(root, "sandboxes");
  const runtimeConfig: RuntimeConfig = {
    image: `realm-test@sha256:${"a".repeat(64)}`,
    stateDir,
    workspaceRoot: workspace,
    secretRoot,
    sandboxStateRoot,
  };
  const report = await runHeal({
    stateDir,
    policyPath: join(root, "policy.json"),
    env: { HOME: home },
    runtimeConfig,
    workspace,
    runChecks: () =>
      Promise.resolve([check("runtime-roots", existsSync(secretRoot) && existsSync(sandboxStateRoot) ? "pass" : "fail")]),
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, true);
  assert.equal(statSync(secretRoot).mode & 0o777, 0o700);
  assert.equal(statSync(sandboxStateRoot).mode & 0o777, 0o700);
});

void test("heal stops at the three-attempt cap when a repair keeps applying but the check keeps failing", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  let applied = 0;
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("state-dir", "fail")]),
    applyFixes: () => {
      applied += 1;
      return [{ kind: "set-mode", path: stateDir, previousMode: 0o755, mode: 0o700 }];
    },
    preDiagnose: noFindings,
  });
  assert.equal(report.attempts, 3);
  assert.equal(applied, 3);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["state-dir"]);
});

void test("a stopped-daemon warn with no ensure seam gates health", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  for (const id of ["control-channel", "agentos"] as const) {
    const report = await runHeal({
      stateDir,
      env: { HOME: home },
      workspace,
      runChecks: () => Promise.resolve([check(id, "warn")]),
      preDiagnose: noFindings,
    });
    assert.equal(report.healthy, false);
    assert.deepEqual(report.remaining, [id]);
    assert.equal(report.actions[0]?.outcome, "unsupported");
  }
});

void test("heal leaves an unsupported check in the remaining report with its manual step", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("podman", "fail")]),
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["podman"]);
  assert.equal(report.actions[0]?.outcome, "unsupported");
  assert.equal(report.actions[0].detail, "manual step");
  assert.equal(report.attempts, 1);
});

void test("an unbound workspace is reported as guard-not-containment, never as healed", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("state-dir", "pass")]),
  });
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["workspace-binding"]);
  assert.equal(report.preDiagnosis[0]?.id, "workspace-binding");
  assert.match(report.notices.join(" "), /guard not containment for this surface/);
});

void test("heal attaches an unbound workspace through the injected seam", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  let bound = false;
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("state-dir", "pass")]),
    preDiagnose: (): Promise<readonly HealFinding[]> =>
      Promise.resolve([
        { id: "workspace-binding", status: bound ? "pass" : "fail", detail: bound ? "bound" : "no session record" },
      ]),
    attachWorkspace: (): Promise<void> => {
      bound = true;
      return Promise.resolve();
    },
  });
  assert.equal(report.healthy, true);
  assert.equal(report.actions[0]?.action, "attach-workspace");
  assert.equal(report.actions[0].outcome, "applied");
});

void test("heal restarts a crash-loop session through the injected seam, once per round", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  let restarts = 0;
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: () => Promise.resolve([check("agentos", restarts > 0 ? "pass" : "fail")]),
    preDiagnose: (): Promise<readonly HealFinding[]> =>
      Promise.resolve([
        { id: "attach-refusal", status: restarts > 0 ? "pass" : "fail", detail: "AGENTOS_CRASH_LOOP" },
      ]),
    restartSession: (): Promise<void> => {
      restarts += 1;
      return Promise.resolve();
    },
  });
  assert.equal(report.healthy, true);
  assert.equal(restarts, 1);
});

void test("heal is wired as a destructive tool on every surface", async () => {
  assert.equal(requiredCapability({ heal: {} }), "realm.heal");
  assert.equal(validate("tools", { heal: { dryRun: true } }).ok, true);
  assert.equal(validate("tools", { heal: { dryRun: "yes" } }).ok, false);
  const descriptor = MCP_TOOL_DESCRIPTORS.find((tool) => tool.name === "heal");
  assert.ok(descriptor !== undefined);
  assert.equal(descriptor.annotations.destructiveHint, true);
  const usage = await runCli(["heal", "--bogus"], { env: {} });
  assert.equal(usage.exitCode, 2);
});

void test("heal dry-run reports one planning round, not duplicate would-apply actions", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  let applied = 0;
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    dryRun: true,
    runChecks: () => Promise.resolve([check("state-dir", "fail")]),
    applyFixes: () => {
      applied += 1;
      return [{ kind: "set-mode", path: stateDir, previousMode: 0o755, mode: 0o700 }];
    },
    preDiagnose: noFindings,
  });
  assert.equal(report.attempts, 1);
  assert.equal(applied, 1);
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0]?.outcome, "would-apply");
  assert.equal(report.healthy, false);
});

void test("heal dry-run reports one planning round for provision-roots", async (t) => {
  const root = base(t);
  const { home, workspace, stateDir } = places(root);
  const secretRoot = join(root, "secrets");
  const runtimeConfig: RuntimeConfig = {
    image: `realm-test@sha256:${"a".repeat(64)}`,
    stateDir,
    workspaceRoot: workspace,
    secretRoot,
    sandboxStateRoot: join(root, "sandboxes"),
  };
  let provisioned = 0;
  const report = await runHeal({
    stateDir,
    policyPath: join(root, "policy.json"),
    env: { HOME: home },
    runtimeConfig,
    workspace,
    dryRun: true,
    runChecks: () => Promise.resolve([check("runtime-roots", "fail")]),
    provisionRoots: () => {
      provisioned += 1;
      return [{ kind: "create-directory", path: secretRoot, mode: 0o700 }];
    },
    preDiagnose: noFindings,
  });
  assert.equal(report.attempts, 1);
  assert.equal(provisioned, 1);
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0]?.outcome, "would-apply");
});

void test("heal refuses a split policyPath/runtimeConfig configuration", async (t) => {
  const root = base(t);
  const { home, workspace, stateDir } = places(root);
  const runtimeConfig: RuntimeConfig = {
    image: `realm-test@sha256:${"a".repeat(64)}`,
    stateDir,
    workspaceRoot: workspace,
    secretRoot: join(root, "secrets"),
    sandboxStateRoot: join(root, "sandboxes"),
  };
  const isSchemaInvalid = (error: unknown): boolean => error instanceof RealmError && error.code === "SCHEMA_INVALID";
  await assert.rejects(
    runHeal({ stateDir, policyPath: join(root, "policy.json"), env: { HOME: home }, workspace }),
    isSchemaInvalid,
  );
  await assert.rejects(
    runHeal({ stateDir, env: { HOME: home }, runtimeConfig, workspace }),
    isSchemaInvalid,
  );
});

void test("heal sets other-execute on a 0770 bound root (0771), never below it, and the re-diagnosis passes", async (t) => {
  const { home, workspace, stateDir } = places(base(t));
  chmodSync(workspace, 0o770);
  const child = join(workspace, "child");
  mkdirSync(child);
  chmodSync(child, 0o700);
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace,
    runChecks: traversableOnly,
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, true);
  assert.equal(report.attempts, 1);
  assert.deepEqual(report.remaining, []);
  assert.equal(statSync(workspace).mode & 0o777, 0o771);
  assert.equal(statSync(child).mode & 0o777, 0o700, "the repair is never recursive");
  assert.equal(report.actions.length, 1);
  const applied = report.actions[0];
  assert.ok(applied !== undefined);
  assert.equal(applied.check, "workspace-traversable");
  assert.equal(applied.action, "set-workspace-other-execute");
  assert.equal(applied.outcome, "applied");
});

void test("heal refuses a symlinked bound root and leaves its target's mode unchanged", async (t) => {
  const root = base(t);
  const { home, stateDir } = places(root);
  const target = join(root, "real-workspace");
  mkdirSync(target);
  chmodSync(target, 0o770);
  const link = join(root, "linked-workspace");
  symlinkSync(target, link);
  const report = await runHeal({
    stateDir,
    env: { HOME: home },
    workspace: link,
    runChecks: traversableOnly,
    preDiagnose: noFindings,
  });
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["workspace-traversable"]);
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0]?.outcome, "refused");
  assert.match(report.actions[0].detail ?? "", /symlink/);
  assert.equal(statSync(target).mode & 0o777, 0o770);
});
