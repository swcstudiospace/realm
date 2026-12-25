// The native launcher's probe decision and ruleset construction. The kernel-generation cases
// link the launcher against test/support/fake-landlock-kernel.c, a model of the mainline
// Landlock syscalls at a chosen ABI, because one host runs only one kernel; the no_new_privs
// case runs the real launcher on the real kernel.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER_SOURCE = fileURLToPath(
  new URL("../../../src/host/confinement/landlock-launch/landlock-launch.c", import.meta.url),
);
const FAKE_KERNEL_SOURCE = fileURLToPath(new URL("../../../test/support/fake-landlock-kernel.c", import.meta.url));

// LANDLOCK_ACCESS_FS_RESOLVE_UNIX (ABI 9).
const RESOLVE_UNIX = 0x10000n;
// LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL (ABI 6).
const SCOPE_ABSTRACT_AND_SIGNAL = 0x3n;

function workDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-ll-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Compiles into dir, or skips the test (returning undefined) on a host with no C compiler.
function compile(t: TestContext, dir: string, args: readonly string[]): string | undefined {
  const output = join(dir, "landlock-launch");
  const result = spawnSync("cc", ["-Wall", "-Wextra", "-Werror", ...args, "-o", output], { encoding: "utf8" });
  if (result.error !== undefined) {
    t.skip("no C compiler on this host");
    return undefined;
  }
  assert.equal(result.status, 0, result.stderr);
  return output;
}

function compileAgainstFakeKernel(t: TestContext, dir: string): string | undefined {
  return compile(t, dir, ["-Dsyscall=realm_fake_syscall", LAUNCHER_SOURCE, FAKE_KERNEL_SOURCE]);
}

function runOnAbi(launcher: string, abi: number, args: readonly string[]) {
  return spawnSync(launcher, args, { encoding: "utf8", env: { REALM_FAKE_LANDLOCK_ABI: String(abi) } });
}

// The handled set and the path rules the fake kernel accepted.
function acceptedRuleset(stderr: string) {
  const ruleset = /^ruleset fs=(\S+) net=(\S+) scoped=(\S+)$/m.exec(stderr);
  assert.ok(ruleset !== null, stderr);
  const rules = [...stderr.matchAll(/^rule access=(\S+) path=(.*)$/gm)].map((match) => ({
    access: BigInt(match[1] ?? ""),
    path: match[2] ?? "",
  }));
  return {
    handledFs: BigInt(ruleset[1] ?? ""),
    handledNet: BigInt(ruleset[2] ?? ""),
    scoped: BigInt(ruleset[3] ?? ""),
    unixGrants: rules.filter((rule) => (rule.access & RESOLVE_UNIX) !== 0n),
  };
}

async function listenOnSocket(t: TestContext, path: string): Promise<void> {
  const server = createServer();
  server.listen(path);
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
}

void test("landlock-launch probe: the CONNECT right is the ABI 9 filesystem right, never network bit 0x4", (t) => {
  const launcher = compileAgainstFakeKernel(t, workDir(t));
  if (launcher === undefined) {
    return;
  }
  // ABI 8 is kernel 7.0, 9 is 7.1, 10 is 7.2, where network bit 0x4 became UDP bind.
  for (const [abi, answer] of [[4, "0"], [8, "0"], [9, "1"], [10, "1"]] as const) {
    const probe = runOnAbi(launcher, abi, ["--probe-connect-unix"]);
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout, `${answer}\n`, `ABI ${String(abi)}`);
  }
});

void test("landlock-launch: CONNECT opens exactly the listed socket, with no network right", async (t) => {
  const dir = workDir(t);
  const launcher = compileAgainstFakeKernel(t, dir);
  if (launcher === undefined) {
    return;
  }
  const socket = join(dir, "broker.sock");
  await listenOnSocket(t, socket);
  const rulesFile = join(dir, "rules");
  writeFileSync(rulesFile, `RW ${dir}\nRO /usr\nCONNECT ${socket}\n`);
  for (const abi of [9, 10]) {
    const run = runOnAbi(launcher, abi, [rulesFile, "/bin/sh", "-c", "echo launched"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "launched\n");
    const accepted = acceptedRuleset(run.stderr);
    assert.equal(accepted.handledNet, 0n);
    assert.equal(accepted.handledFs & RESOLVE_UNIX, RESOLVE_UNIX);
    assert.equal(accepted.scoped, SCOPE_ABSTRACT_AND_SIGNAL);
    assert.deepEqual(accepted.unixGrants, [{ access: RESOLVE_UNIX, path: socket }]);
  }
});

void test("landlock-launch scopes signals and abstract sockets from ABI 6, with or without CONNECT", (t) => {
  const dir = workDir(t);
  const launcher = compileAgainstFakeKernel(t, dir);
  if (launcher === undefined) {
    return;
  }
  const rulesFile = join(dir, "rules");
  writeFileSync(rulesFile, `RW ${dir}\n`);
  for (const [abi, scoped] of [[5, 0n], [6, SCOPE_ABSTRACT_AND_SIGNAL], [8, SCOPE_ABSTRACT_AND_SIGNAL], [10, SCOPE_ABSTRACT_AND_SIGNAL]] as const) {
    const run = runOnAbi(launcher, abi, [rulesFile, "/bin/sh", "-c", ":"]);
    assert.equal(run.status, 0, run.stderr);
    const accepted = acceptedRuleset(run.stderr);
    assert.equal(accepted.scoped, scoped, `ABI ${String(abi)}`);
    // Without CONNECT, unix sockets stay unrestricted by path.
    assert.equal(accepted.handledFs & RESOLVE_UNIX, 0n);
    assert.equal(accepted.handledNet, 0n);
  }
});

void test("landlock-launch refuses CONNECT below ABI 9 or on anything but a socket, without exec", async (t) => {
  const dir = workDir(t);
  const launcher = compileAgainstFakeKernel(t, dir);
  if (launcher === undefined) {
    return;
  }
  const socket = join(dir, "broker.sock");
  await listenOnSocket(t, socket);
  const directory = join(dir, "sockets");
  mkdirSync(directory);
  const rulesFile = join(dir, "rules");
  for (const [abi, path] of [[8, socket], [9, directory]] as const) {
    writeFileSync(rulesFile, `CONNECT ${path}\n`);
    const run = runOnAbi(launcher, abi, [rulesFile, "/bin/sh", "-c", "echo launched"]);
    assert.equal(run.status, 97, run.stderr);
    assert.equal(run.stdout, "");
  }
});

void test("landlock-launch starts the command with no_new_privs, so an unprivileged caller can be confined", (t) => {
  // Inherited and irreversible: a test process that already has it would pass whatever the
  // launcher does (some agent harnesses set it; CI runners do not).
  if (!/^NoNewPrivs:\t0$/m.test(readFileSync("/proc/self/status", "utf8"))) {
    t.skip("NoNewPrivs is already set on the test process");
    return;
  }
  const dir = workDir(t);
  const launcher = compile(t, dir, [LAUNCHER_SOURCE]);
  if (launcher === undefined) {
    return;
  }
  if (spawnSync(launcher, ["--probe-abi"]).status !== 0) {
    t.skip("Landlock is unavailable on this kernel");
    return;
  }
  const rulesFile = join(dir, "rules");
  writeFileSync(rulesFile, ["/usr", "/bin", "/lib", "/lib64", "/etc", "/proc"].map((path) => `RO ${path}\n`).join(""));
  const run = spawnSync(launcher, [rulesFile, "/bin/cat", "/proc/self/status"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^NoNewPrivs:\t1$/m);
});
