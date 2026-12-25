// The two spawns of the git credential broker, run against the node binary instead of git, gh or openshell: the spawn
// functions take their argv from the caller, so a node one-liner stands in for the host command and for the relay child.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { runHostCommand, spawnGitBrokerRelay } from "../../src/daemon/git-broker-host.js";

const ENV = { PATH: process.env["PATH"] ?? "" };

void test("runHostCommand feeds stdin, returns stdout and the exit code, and reports a failing command's code", async () => {
  const echoed = await runHostCommand(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], "protocol=https\nhost=github.com\n\n", ENV);
  assert.deepEqual(echoed, { exitCode: 0, stdout: "protocol=https\nhost=github.com\n\n" });
  const failed = await runHostCommand(process.execPath, ["-e", "process.exit(3)"], "", ENV);
  assert.equal(failed.exitCode, 3);
});

void test("runHostCommand gives the child exactly the environment it is passed", async () => {
  const printed = await runHostCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"], "", { ...ENV, ONLY_THIS: "1" });
  const names = JSON.parse(printed.stdout) as string[];
  assert.ok(names.includes("ONLY_THIS") && names.includes("PATH"));
  assert.equal(names.includes("GH_TOKEN"), false);
});

void test("runHostCommand rejects POLICY_DENIED, with the child killed, when stdout passes the cap", async () => {
  const flood = "setInterval(() => process.stdout.write('x'.repeat(8192)), 1)";
  const error: unknown = await runHostCommand(process.execPath, ["-e", flood], "", ENV).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof RealmError);
  assert.equal(error.code, "POLICY_DENIED");
});

// True while the process exists and is not a zombie awaiting its reaper.
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    // No /proc entry: the process is gone.
    return false;
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(what);
}

void test("runHostCommand kills the child and everything it forked when its signal aborts, rejecting TOOL_TIMEOUT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-host-abort-"));
  try {
    const pidFile = join(dir, "grandchild.pid");
    const script =
      "const g = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
      "require('fs').writeFileSync(process.argv[1], String(g.pid)); setInterval(() => {}, 1000)";
    const controller = new AbortController();
    const outcome = runHostCommand(process.execPath, ["-e", script, pidFile], "", ENV, controller.signal).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    let grandchild = 0;
    await until(() => {
      try {
        grandchild = Number(readFileSync(pidFile, "utf8"));
      } catch {
        // The child has not written its grandchild's pid yet.
        return false;
      }
      return grandchild > 0;
    }, "the child started its grandchild");
    assert.ok(alive(grandchild));
    controller.abort();
    const error = await outcome;
    assert.ok(error instanceof RealmError);
    assert.equal(error.code, "TOOL_TIMEOUT");
    await until(() => !alive(grandchild), "the grandchild was killed with the process group");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("runHostCommand with a signal already aborted spawns nothing and rejects TOOL_TIMEOUT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "realm-host-abort-"));
  try {
    const marker = join(dir, "ran");
    const controller = new AbortController();
    controller.abort();
    const error: unknown = await runHostCommand(
      process.execPath,
      ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
      "",
      ENV,
      controller.signal,
    ).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    assert.ok(error instanceof RealmError);
    assert.equal(error.code, "TOOL_TIMEOUT");
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    assert.throws(() => readFileSync(marker), "the command never ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("runHostCommand rejects when the command cannot start", async () => {
  const error: unknown = await runHostCommand("/nonexistent/realm-test-binary", [], "", ENV).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof RealmError, "a spawn failure is a typed refusal (F-10)");
  assert.equal(error.code, "POLICY_DENIED");
});

// A child that answers every stdin line with {"echo": <line>} on stdout, and exits when stdin ends.
const ECHO_RELAY = "require('readline').createInterface({input: process.stdin}).on('line', (l) => process.stdout.write(JSON.stringify({echo: l}) + '\\n'))";

void test("spawnGitBrokerRelay carries lines both ways, reports the exit once, and kill ends the child", async () => {
  const spawnRelay = spawnGitBrokerRelay(ENV);
  const child = spawnRelay([process.execPath, "-e", ECHO_RELAY]);
  const lines: string[] = [];
  const answered = new Promise<void>((resolve) => {
    child.onLine((line) => {
      lines.push(line);
      resolve();
    });
  });
  let exits = 0;
  const exited = new Promise<void>((resolve) => {
    child.onExit(() => {
      exits += 1;
      resolve();
    });
  });
  child.write("hello\n");
  await answered;
  assert.deepEqual(lines, ['{"echo":"hello"}']);
  child.kill();
  await exited;
  assert.equal(exits, 1);
  // A listener added after the exit is told at once.
  let late = false;
  child.onExit(() => {
    late = true;
  });
  assert.equal(late, true);
});

void test("spawnGitBrokerRelay kills a child whose stdout line grows past the cap without a newline", async () => {
  const child = spawnGitBrokerRelay(ENV)([process.execPath, "-e", "process.stdout.write('y'.repeat(100000)); setInterval(() => {}, 1000)"]);
  child.onLine(() => undefined);
  await new Promise<void>((resolve) => {
    child.onExit(resolve);
  });
});

void test("runHostCommand runs outside the daemon's working directory", async () => {
  const printed = await runHostCommand(process.execPath, ["-e", "process.stdout.write(process.cwd())"], "", ENV);
  assert.equal(printed.stdout, process.platform === "win32" ? "C:\\" : "/");
});
