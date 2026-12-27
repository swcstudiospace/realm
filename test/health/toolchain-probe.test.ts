// The toolchain probe of the drift sentinel (Realm 20 E11, FF-H-10): the sandbox is asked which versions its toolchains report, through
// the runner the daemon already uses, and a probe that cannot be made is "unavailable" rather than a version or a drift. The runner is a
// double that records the argv it is given and answers with scripted output.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDriftObserver } from "../../src/health/drift-observer.js";
import { createToolchainProber } from "../../src/health/toolchain-probe.js";
import type { OpenShellRunner, OpenShellRunOptions, OpenShellRunOutcome } from "../../src/runtime/openshell.js";
import { IMAGE_DIGEST, SESSION } from "../support/health-fixtures.js";

const NAMES = ["python", "typescript"];

interface Call {
  readonly argv: readonly string[];
  readonly options: OpenShellRunOptions;
}

function runnerOf(answer: () => Promise<OpenShellRunOutcome>): { readonly runner: OpenShellRunner; readonly calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    runner: (argv, options) => {
      calls.push({ argv, options });
      return answer();
    },
  };
}

const ok = (stdout: string): (() => Promise<OpenShellRunOutcome>) => () => Promise.resolve({ exitCode: 0, stdout });

void test("the probe runs one fixed script in the session's sandbox and reads one version per declared name", async () => {
  const { runner, calls } = runnerOf(ok("typescript=5.9.3\npython=3.11.2\n"));
  const versions = await createToolchainProber({ runner, names: NAMES })(SESSION);
  assert.deepEqual(versions, { typescript: "5.9.3", python: "3.11.2" });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call !== undefined);
  const argv = call.argv;
  assert.deepEqual(argv.slice(0, 5), ["openshell", "sandbox", "exec", "--name", `realm-${SESSION}`]);
  const script = argv.at(-1) ?? "";
  assert.ok(script.includes("/opt/typescript/bin/tsc --version") && script.includes("/usr/bin/python3 --version"), "the same version commands the image gate runs");
  assert.ok(!script.includes("php"), "only the declared names are probed");
  assert.equal(call.options.captureOutput, true);
  assert.ok(call.options.timeoutMs > 0, "the run is bounded");
});

void test("a toolchain that printed nothing reports missing; any answer that is not one line per declared name is no answer", async () => {
  const missing = await createToolchainProber({ runner: runnerOf(ok("python=3.11.2\ntypescript=\n")).runner, names: NAMES })(SESSION);
  assert.deepEqual(missing, { python: "3.11.2", typescript: "missing" });
  for (const stdout of ["", "python=3.11.2\n", "python=1\npython=2\ntypescript=3\n", "python=1\ntypescript=2\nphp=8\n", "python=1\nnoise\ntypescript=2\n"]) {
    assert.equal(await createToolchainProber({ runner: runnerOf(ok(stdout)).runner, names: NAMES })(SESSION), undefined, JSON.stringify(stdout));
  }
});

void test("a probe that failed, rejected, or has no command for a declared name is no answer, and runs nothing it cannot build", async () => {
  const failed = runnerOf(() => Promise.resolve({ exitCode: 3, stdout: "python=3.11.2\ntypescript=5.9.3\n" }));
  assert.equal(await createToolchainProber({ runner: failed.runner, names: NAMES })(SESSION), undefined);
  const rejecting = runnerOf(() => Promise.reject(new Error("spawn failed")));
  assert.equal(await createToolchainProber({ runner: rejecting.runner, names: NAMES })(SESSION), undefined, "a dead runner is unavailable, not drift");
  const unknown = runnerOf(ok("python=3.11.2\ngo=1.22\n"));
  assert.equal(await createToolchainProber({ runner: unknown.runner, names: ["python", "go"] })(SESSION), undefined);
  assert.equal(unknown.calls.length, 0, "a name with no version command is never run");
});

void test("the drift observer reports a probe's versions, and a probe that fails or hangs as unavailable", async () => {
  const libpod: Parameters<typeof createDriftObserver>[0]["libpod"] = {
    info: () => Promise.resolve({ rootless: true, version: "5.7.1" }),
    inspectContainer: () => Promise.resolve({ Id: "c1", ImageDigest: IMAGE_DIGEST, Config: { Labels: {} }, HostConfig: { Privileged: false } }),
  };
  const base = {
    libpod,
    containerIdOf: () => "c1",
    image: `registry.example.com/realm/workload@${IMAGE_DIGEST}`,
    secretRoot: "/var/lib/realm/secrets",
    sandboxStateRoot: "/var/lib/realm/sandboxes",
    readOciConfig: () => "",
    readProcStatus: () => "",
    stateDir: "/var/lib/realm/state",
    callTimeoutMs: 30,
  };
  const target = { sessionId: SESSION, workspaceRoot: "/srv/work" };
  const probed = await createDriftObserver({ ...base, probeToolchains: () => Promise.resolve({ python: "3.11.2" }) }).observe(target);
  assert.deepEqual(probed.toolchainsProbed, { status: "probed", versions: { python: "3.11.2" } });
  const rejected = await createDriftObserver({ ...base, probeToolchains: () => Promise.reject(new Error("sandbox gone")) }).observe(target);
  assert.deepEqual(rejected.toolchainsProbed, { status: "unavailable" });
  const empty = await createDriftObserver({ ...base, probeToolchains: () => Promise.resolve(undefined) }).observe(target);
  assert.deepEqual(empty.toolchainsProbed, { status: "unavailable" });
  const hung = await createDriftObserver({ ...base, probeToolchains: () => new Promise<undefined>(() => undefined) }).observe(target);
  assert.deepEqual(hung.toolchainsProbed, { status: "unavailable" }, "a sandbox that never answers is bounded");
  const unwired = await createDriftObserver(base).observe(target);
  assert.equal("toolchainsProbed" in unwired, false, "without a prober the label is what is compared");
});
