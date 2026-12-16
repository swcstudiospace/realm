// The two spawns of the git credential broker, run against the node binary instead of git, gh or openshell: the spawn
// functions take their argv from the caller, so a node one-liner stands in for the host command and for the relay child.

import { test } from "node:test";
import assert from "node:assert/strict";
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

void test("runHostCommand rejects when the command cannot start", async () => {
  await assert.rejects(runHostCommand("/nonexistent/realm-test-binary", [], "", ENV));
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
