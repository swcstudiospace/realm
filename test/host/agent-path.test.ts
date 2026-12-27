// resolveAgentPath (muse-ssh follow-up): a bare agent name resolves through PATH to an
// absolute executable, following the one wrapper hop (a shell wrapper whose exec line
// invokes the real binary in another directory). Hermetic: PATH fixture directories
// with scripted executable files; nothing is spawned.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentPath } from "../../src/host/agent-path.js";
import { SchemaInvalidError } from "../../src/contract/validate.js";

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), "realm-agent-path-"));
}

function executable(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

void test("agent-path: a bare name resolves through PATH to the absolute executable", () => {
  const base = fixtureDir();
  const bin = join(base, "bin");
  const muse = executable(bin, "muse", "#!/bin/sh\nexit 0\n");
  assert.equal(resolveAgentPath("muse", [bin]), muse);
  assert.equal(resolveAgentPath(muse, []), muse);
});

void test("agent-path: the one wrapper hop resolves a PATH wrapper to the real binary it execs", () => {
  const base = fixtureDir();
  const realBin = join(base, "real", "bin");
  const launcher = executable(realBin, "muse-launcher", "#!/bin/sh\nexit 0\n");
  const wrapperBin = join(base, "wrapper", "bin");
  executable(wrapperBin, "muse", `#!/usr/bin/env bash\nexec ${launcher} "$@"\n`);
  // Bare name on PATH: the wrapper is found first, the hop lands on the launcher.
  assert.equal(resolveAgentPath("muse", [wrapperBin]), launcher);
  // Absolute wrapper path hops the same way.
  assert.equal(resolveAgentPath(join(wrapperBin, "muse"), []), launcher);
});

void test("agent-path: a script without an executable exec target resolves to itself", () => {
  const base = fixtureDir();
  const bin = join(base, "bin");
  const plain = executable(bin, "muse", "#!/bin/sh\nsome-agent-task\n");
  assert.equal(resolveAgentPath("muse", [bin]), plain);
  const dangling = executable(bin, "dangling", "#!/bin/sh\nexec /nonexistent/muse-launcher \"$@\"\n");
  assert.equal(resolveAgentPath(join(bin, "dangling"), []), dangling);
});

void test("agent-path: PATH order wins and non-executable entries are skipped", () => {
  const base = fixtureDir();
  const first = join(base, "first");
  const second = join(base, "second");
  mkdirSync(first, { recursive: true });
  writeFileSync(join(first, "muse"), "#!/bin/sh\n");
  chmodSync(join(first, "muse"), 0o644);
  const winner = executable(second, "muse", "#!/bin/sh\nexit 0\n");
  assert.equal(resolveAgentPath("muse", [first, second]), winner);
  // Empty and relative PATH entries are skipped, never resolved against the cwd.
  assert.equal(resolveAgentPath("muse", ["", "relative", second]), winner);
});

void test("agent-path: exec with an argument-taking flag and a later literal hop are followed", () => {
  const base = fixtureDir();
  const realBin = join(base, "real", "bin");
  const launcher = executable(realBin, "muse-launcher", "#!/bin/sh\nexit 0\n");
  const wrapperBin = join(base, "wrapper", "bin");
  // `exec -a NAME` takes an argument: the hop target is the word after it.
  executable(wrapperBin, "muse", `#!/usr/bin/env bash\nexec -a muse ${launcher} "$@"\n`);
  assert.equal(resolveAgentPath("muse", [wrapperBin]), launcher);
  // A first exec line with a non-literal or non-executable target is skipped, not final.
  executable(wrapperBin, "skipped", `#!/usr/bin/env bash\nexec $APPLEBIN/muse "$@"\nexec /nonexistent/muse-launcher "$@"\nexec ${launcher} "$@"\n`);
  assert.equal(resolveAgentPath(join(wrapperBin, "skipped"), []), launcher);
});

void test("agent-path: an exec line that passes more than the caller's arguments keeps the wrapper", () => {
  const base = fixtureDir();
  const interpreter = executable(join(base, "real"), "interpreter", "#!/bin/sh\nexit 0\n");
  const bin = join(base, "bin");
  const tails = ['MUSE_HOME=/x muse "$@"', '-m muse "$@"', '/opt/muse/real.sh "$@"', '"$@" --flag'];
  for (const [index, tail] of tails.entries()) {
    const wrapper = executable(bin, `muse-${String(index)}`, `#!/bin/sh\nexec ${interpreter} ${tail}\n`);
    assert.equal(resolveAgentPath(wrapper, []), wrapper, tail);
  }
});

void test("agent-path: an unresolvable agent refuses fail-closed", () => {
  const base = fixtureDir();
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  assert.throws(() => resolveAgentPath("muse", [bin]), SchemaInvalidError);
  assert.throws(() => resolveAgentPath("muse", []), SchemaInvalidError);
  assert.throws(() => resolveAgentPath(join(bin, "muse"), []), SchemaInvalidError);
  assert.throws(() => resolveAgentPath("./muse", [bin]), SchemaInvalidError);
  assert.throws(() => resolveAgentPath("", [bin]), SchemaInvalidError);
});
