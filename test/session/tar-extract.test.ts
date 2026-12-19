// Tar extractor tests (Realm 20, E14). The archives are built byte by byte here, so each hostile shape is exact.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError } from "../../src/core/errors.js";
import { extractTar } from "../../src/session/tar-extract.js";
import { dir, file, header, pax, symlinkEntry, tar } from "../support/tar-fixture.js";

function destination(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-tar-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function refused(archive: Buffer, dest: string, code: string): Promise<void> {
  await assert.rejects(extractTar(archive, dest), (error: unknown) => error instanceof RealmError && error.code === code);
}

void test("E14: files, directories and links extract with their content and modes, and parent directories appear on demand", async (t) => {
  const dest = destination(t);
  const count = await extractTar(
    tar(dir("src"), file("src/a.txt", "alpha\n"), file("bin/run.sh", "#!/bin/sh\n", 0o755), symlinkEntry("src/link", "a.txt"), dir("ro", 0o555), file("ro/x", "x")),
    dest,
  );
  assert.equal(count, 6);
  assert.equal(readFileSync(join(dest, "src/a.txt"), "utf8"), "alpha\n");
  assert.equal(statSync(join(dest, "bin/run.sh")).mode & 0o777, 0o755);
  assert.equal(readlinkSync(join(dest, "src/link")), "a.txt");
  // A read-only directory keeps the owner's rwx so the copy can always be removed.
  assert.equal(statSync(join(dest, "ro")).mode & 0o700, 0o700);
});

void test("E14: a setuid or setgid mode bit is not carried into the copy", async (t) => {
  const dest = destination(t);
  await extractTar(tar(file("tool", "x", 0o4755)), dest);
  assert.equal(statSync(join(dest, "tool")).mode & 0o7777, 0o755);
});

void test("E14: a pax extended path carries a long name, and a symlink to an absolute path is kept as text and never followed", async (t) => {
  const dest = destination(t);
  const longName = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}/file.txt`;
  await extractTar(tar(pax(longName), file("x".repeat(20), "long"), symlinkEntry("abs", "/etc/passwd")), dest);
  assert.equal(readFileSync(join(dest, longName), "utf8"), "long");
  assert.equal(readlinkSync(join(dest, "abs")), "/etc/passwd");
  assert.equal(lstatSync(join(dest, "abs")).isSymbolicLink(), true);
});

void test("E14: an absolute path, a .. segment and an empty path are refused with PATH_ESCAPE and nothing is written outside", async (t) => {
  const dest = destination(t);
  const outside = join(dest, "..", "escaped.txt");
  await refused(tar(file("/abs.txt", "x")), dest, "PATH_ESCAPE");
  await refused(tar(file("../escaped.txt", "x")), dest, "PATH_ESCAPE");
  await refused(tar(file("a/../../escaped.txt", "x")), dest, "PATH_ESCAPE");
  await refused(tar(file("a//b", "x")), dest, "PATH_ESCAPE");
  assert.throws(() => statSync(outside), /ENOENT/);
});

void test("E14: nothing is created below a link the extraction made, and a path named twice is refused", async (t) => {
  const dest = destination(t);
  await refused(tar(symlinkEntry("link", "/"), file("link/passwd", "x")), dest, "PATH_ESCAPE");
  const second = destination(t);
  await refused(tar(symlinkEntry("a", "/"), dir("a")), second, "PATH_ESCAPE");
  const third = destination(t);
  await refused(tar(file("same", "1"), file("same", "2")), third, "PATH_ESCAPE");
});

void test("E14: a hard link, a device or any other entry kind is refused, never skipped", async (t) => {
  for (const flag of ["1", "3", "4", "6"]) {
    const dest = destination(t);
    await refused(tar(header("thing", 0, flag, 0o644)), dest, "POLICY_DENIED");
  }
});

void test("E14: a bad checksum, a truncated body and a non-octal size are refused with SCHEMA_INVALID", async (t) => {
  const dest = destination(t);
  const good = file("a.txt", "hello");
  const corrupt = Buffer.from(good);
  corrupt[0] = corrupt[0] === 0x61 ? 0x62 : 0x61;
  await refused(tar(corrupt), dest, "SCHEMA_INVALID");
  const truncated = good.subarray(0, 512 + 2);
  await refused(Buffer.concat([truncated]), destination(t), "SCHEMA_INVALID");
  const badSize = Buffer.from(good);
  badSize.write("zzzzzzzzzzz\0", 124, "ascii");
  await refused(tar(badSize), destination(t), "SCHEMA_INVALID");
});

void test("E14: an empty archive extracts nothing", async (t) => {
  const dest = destination(t);
  assert.equal(await extractTar(tar(), dest), 0);
  assert.deepEqual(readdirSync(dest), []);
});
