import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capturePreImage,
  readPreImage,
  readPreImageBytes,
  ROLLBACK_FILE_MAX_BYTES,
} from "../../src/rollback/store.js";

const SESSION = "sess-rollback-store";

function makeState(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-rollback-store-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

void test("capture stores the pre-image bytes under the call's correlation id", (t) => {
  const stateDir = makeState(t);
  const bytes = Buffer.from("original content");
  const record = capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-1",
    path: "doc.txt",
    preImage: bytes,
    existed: true,
    tooLarge: false,
  });
  assert.equal(record.status, "stored");
  assert.equal(record.bytes, bytes.length);
  assert.equal(record.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(readPreImageBytes(stateDir, SESSION, "call-1"), bytes);
});

void test("capture of a created file records no bytes: replay deletes it", (t) => {
  const stateDir = makeState(t);
  const record = capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-new",
    path: "new.txt",
    preImage: null,
    existed: false,
    tooLarge: false,
  });
  assert.equal(record.status, "created");
  assert.equal(readPreImageBytes(stateDir, SESSION, "call-new"), null);
});

void test("capture of an oversized file records tooLarge with no bytes", (t) => {
  const stateDir = makeState(t);
  const record = capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-big",
    path: "big.bin",
    preImage: null,
    existed: true,
    tooLarge: true,
  });
  assert.equal(record.status, "tooLarge");
  assert.equal(record.bytes, 0);
});

void test("a second capture for the same call keeps the first", (t) => {
  const stateDir = makeState(t);
  const first = capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-dup",
    path: "doc.txt",
    preImage: Buffer.from("first"),
    existed: true,
    tooLarge: false,
  });
  const second = capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-dup",
    path: "doc.txt",
    preImage: Buffer.from("second"),
    existed: true,
    tooLarge: false,
  });
  assert.equal(second.sha256, first.sha256);
  assert.deepEqual(readPreImageBytes(stateDir, SESSION, "call-dup"), Buffer.from("first"));
});

void test("eviction drops the oldest bytes first and keeps the metadata", (t) => {
  const stateDir = makeState(t);
  const quota = 20;
  capturePreImage(
    { stateDir, sessionId: SESSION, correlationId: "old", path: "a.txt", preImage: Buffer.alloc(12, "a"), existed: true, tooLarge: false },
    "2026-01-01T00:00:00.000Z",
    quota,
  );
  capturePreImage(
    { stateDir, sessionId: SESSION, correlationId: "new", path: "b.txt", preImage: Buffer.alloc(12, "b"), existed: true, tooLarge: false },
    "2026-01-01T00:00:01.000Z",
    quota,
  );
  const old = readPreImage(stateDir, SESSION, "old");
  assert.equal(old?.status, "evicted");
  assert.equal(readPreImageBytes(stateDir, SESSION, "old"), null);
  const fresh = readPreImage(stateDir, SESSION, "new");
  assert.equal(fresh?.status, "stored");
});

void test("a missing capture reads as undefined and its bytes as null", (t) => {
  const stateDir = makeState(t);
  assert.equal(readPreImage(stateDir, SESSION, "absent"), undefined);
  assert.equal(readPreImageBytes(stateDir, SESSION, "absent"), null);
});

void test("the per-file cap is 8 MiB", () => {
  assert.equal(ROLLBACK_FILE_MAX_BYTES, 8 * 1024 * 1024);
});

void test("store files are private: bytes files are 0600", (t) => {
  const stateDir = makeState(t);
  capturePreImage({
    stateDir,
    sessionId: SESSION,
    correlationId: "call-perm",
    path: "doc.txt",
    preImage: Buffer.from("secret"),
    existed: true,
    tooLarge: false,
  });
  const mode = statSync(join(stateDir, "rollback", SESSION, "call-perm.bytes")).mode & 0o777;
  assert.equal(mode, 0o600);
});
