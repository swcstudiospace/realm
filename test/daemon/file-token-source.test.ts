// The file-token host resolver of the broker: a pinned, fail-closed read of one token file. Real temporary files, no
// fake: the mode, the symbolic link, the size and the owner are what the filesystem reports.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { createFileTokenResolver, isTokenFileUnusable } from "../../src/daemon/file-token-source.js";

const TOKEN = "npm_" + "FILETOKENSECRET" + "0123456789abcdef";

function directory(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-file-token-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function tokenFile(dir: string, name: string, content: string, mode: number): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

async function refusalOf(promise: Promise<unknown>, ...secrets: readonly string[]): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a refusal is a RealmError");
    const text = `${error.message}${error.stack ?? ""}${JSON.stringify(error)}`;
    for (const secret of secrets) {
      assert.equal(text.includes(secret), false, "no path, mode or content reaches a refusal");
    }
    return error.code;
  }
  return assert.fail("expected a refusal");
}

void test("a 0600 or 0400 regular file owned by the daemon's user yields its token under the configured user name, one trailing newline removed", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  for (const [name, content, mode] of [
    ["plain", TOKEN, 0o600],
    ["newline", `${TOKEN}\n`, 0o600],
    ["crlf", `${TOKEN}\r\n`, 0o400],
  ] as const) {
    const path = tokenFile(dir, name, content, mode);
    assert.deepEqual(await resolve({ tokenFile: path, username: "ci-user" }), { username: "ci-user", password: TOKEN }, name);
  }
});

void test("the token is read afresh for every request, never cached", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  const path = tokenFile(dir, "rotating", "first-token\n", 0o600);
  assert.equal((await resolve({ tokenFile: path, username: "token" })).password, "first-token");
  writeFileSync(path, "second-token\n");
  assert.equal((await resolve({ tokenFile: path, username: "token" })).password, "second-token");
  rmSync(path);
  assert.equal(await refusalOf(resolve({ tokenFile: path, username: "token" }), path), "POLICY_DENIED");
});

void test("any mode other than 0600 or 0400 is refused POLICY_DENIED, and no refusal carries the path or the content", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  for (const mode of [0o644, 0o640, 0o660, 0o604, 0o700, 0o200, 0o000, 0o666]) {
    const path = tokenFile(dir, `mode-${mode.toString(8)}`, TOKEN, mode);
    assert.equal(await refusalOf(resolve({ tokenFile: path, username: "token" }), path, TOKEN), "POLICY_DENIED", mode.toString(8));
  }
});

void test("a symbolic link to a valid token file is refused, as is a directory, an absent file and a link through a directory name that is a file", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  const real = tokenFile(dir, "real", TOKEN, 0o600);
  const link = join(dir, "link");
  symlinkSync(real, link);
  assert.equal(await refusalOf(resolve({ tokenFile: link, username: "token" }), link, TOKEN), "POLICY_DENIED");
  const sub = join(dir, "sub");
  mkdirSync(sub, { mode: 0o700 });
  assert.equal(await refusalOf(resolve({ tokenFile: sub, username: "token" })), "POLICY_DENIED");
  assert.equal(await refusalOf(resolve({ tokenFile: join(dir, "absent"), username: "token" })), "POLICY_DENIED");
  assert.equal(await refusalOf(resolve({ tokenFile: join(real, "inside"), username: "token" })), "POLICY_DENIED");
});

void test("a file over 4096 bytes is refused and a token of exactly 4096 characters is accepted", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  const big = tokenFile(dir, "big", "a".repeat(4097), 0o600);
  assert.equal(await refusalOf(resolve({ tokenFile: big, username: "token" })), "POLICY_DENIED");
  const bigWithNewline = tokenFile(dir, "big-newline", `${"a".repeat(4096)}\n`, 0o600);
  assert.equal(await refusalOf(resolve({ tokenFile: bigWithNewline, username: "token" })), "POLICY_DENIED", "4097 bytes");
  const edge = tokenFile(dir, "edge", "a".repeat(4096), 0o600);
  assert.equal((await resolve({ tokenFile: edge, username: "token" })).password.length, 4096);
});

void test("a file owned by another user is refused", async (t) => {
  const dir = directory(t);
  const own = tokenFile(dir, "own", TOKEN, 0o600);
  const uid = process.getuid?.();
  assert.ok(uid !== undefined, "a POSIX host");
  const resolveAsOther = createFileTokenResolver({ uid: uid + 1 });
  assert.equal(await refusalOf(resolveAsOther({ tokenFile: own, username: "token" }), own, TOKEN), "POLICY_DENIED");
  assert.equal((await createFileTokenResolver({ uid })({ tokenFile: own, username: "token" })).password, TOKEN);
});

void test("an empty file, a lone newline, a multi-line file and a file with control characters are refused", async (t) => {
  const dir = directory(t);
  const resolve = createFileTokenResolver();
  const cases: readonly (readonly [string, string])[] = [
    ["empty", ""],
    ["newline", "\n"],
    ["two-lines", `${TOKEN}\nsecond\n`],
    ["control", `${TOKEN}\u0007`],
    ["nul", `${TOKEN}\0`],
    ["blank-prefix", `\n${TOKEN}`],
  ];
  for (const [name, content] of cases) {
    const path = tokenFile(dir, name, content, 0o600);
    assert.equal(await refusalOf(resolve({ tokenFile: path, username: "token" }), TOKEN), "POLICY_DENIED", name);
  }
});

void test("isTokenFileUnusable reports a refusable token file by stat alone, without reading it", (t) => {
  const dir = directory(t);
  const good = tokenFile(dir, "good", TOKEN, 0o600);
  assert.equal(isTokenFileUnusable(good), false);
  assert.equal(isTokenFileUnusable(tokenFile(dir, "readable", TOKEN, 0o644)), true);
  assert.equal(isTokenFileUnusable(join(dir, "absent")), true);
  const link = join(dir, "link");
  symlinkSync(good, link);
  assert.equal(isTokenFileUnusable(link), true);
  assert.equal(isTokenFileUnusable(tokenFile(dir, "huge", "a".repeat(5000), 0o600)), true);
  const uid = process.getuid?.();
  assert.ok(uid !== undefined, "a POSIX host");
  assert.equal(isTokenFileUnusable(good, { uid: uid + 1 }), true);
});
