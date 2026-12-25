// SessionStore.quarantine (F6-F8): the move is fd-pinned, re-quarantining never
// overwrites an earlier trace, quarantine is listable, and stale traces are pruned.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session/store.js";
import { RealmError } from "../../src/core/errors.js";

// mock.method cannot redefine the frozen ESM namespace: mock the CJS exports object instead and
// let syncBuiltinESMExports carry the mock into the live bindings the store imported by name.
const fsExports = createRequire(import.meta.url)("node:fs") as typeof fs;

void test("quarantine: re-quarantining one session keeps both traces, lists the id, and prune removes stale ones", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-one.json");

  writeFileSync(record, "first\n");
  store.quarantine("session-one");
  assert.equal(existsSync(record), false);

  writeFileSync(record, "second\n");
  store.quarantine("session-one");

  const quarantineDir = join(sessions, "quarantine");
  const names = readdirSync(quarantineDir).sort();
  assert.equal(names.length, 2, "both traces survive; the second quarantine overwrote nothing");
  assert.deepEqual(
    names.map((name) => readFileSync(join(quarantineDir, name), "utf8")).sort(),
    ["first\n", "second\n"],
  );
  assert.deepEqual(store.listQuarantined(), ["session-one"]);

  const old = new Date(Date.now() - 60_000);
  for (const name of names) {
    utimesSync(join(quarantineDir, name), old, old);
  }
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 2);
  assert.deepEqual(store.listQuarantined(), []);
});

void test("quarantine: retention runs from quarantine time, not the record's original mtime", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-old-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-old.json");
  writeFileSync(record, "old\n");
  const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  utimesSync(record, old, old);
  store.quarantine("session-old");
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 0, "a freshly quarantined long-lived record is retained");
  assert.deepEqual(store.listQuarantined(), ["session-old"]);
});

void test("quarantine: a session id ending in -<digits> is listed whole, and its re-quarantine still dedupes", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-digits-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-123.json");
  writeFileSync(record, "first\n");
  store.quarantine("session-123");
  assert.deepEqual(store.listQuarantined(), ["session-123"]);
  writeFileSync(record, "second\n");
  store.quarantine("session-123");
  assert.deepEqual(store.listQuarantined(), ["session-123"]);
});

void test("quarantine: session-1 coexisting with session stays listed after its re-quarantine (F-34)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-digits2-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "session.json"), "base\n");
  store.quarantine("session");
  writeFileSync(join(sessions, "session-1.json"), "first\n");
  store.quarantine("session-1");
  writeFileSync(join(sessions, "session-1.json"), "second\n");
  store.quarantine("session-1");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")).sort(), ["session-1.json", "session-1~1.json", "session.json"]);
  assert.deepEqual(store.listQuarantined(), ["session", "session-1"]);
});

void test("quarantine: session and session-1 first traces are both listed (F-48)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f48-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "session.json"), "base\n");
  store.quarantine("session");
  writeFileSync(join(sessions, "session-1.json"), "first\n");
  store.quarantine("session-1");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")).sort(), ["session-1.json", "session.json"]);
  assert.deepEqual(store.listQuarantined(), ["session", "session-1"]);
});

void test("quarantine: a failed source unlink drops the dest copy (F-47)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f47-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-f47.json");
  writeFileSync(record, "trace\n");
  const old = new Date(Date.now() - 3_600_000);
  old.setMilliseconds(0); // whole-second stamp: the Date -> timespec float round-trip can land 1ms under a fractional value
  utimesSync(record, old, old);
  // F-4: the source removal is unlinkIfIdentity's rename-and-reprove, so the
  // injected failure lands on its rename of the source name.
  const real = fs.renameSync;
  let failed = false;
  const mocked = t.mock.method(fsExports, "renameSync", (from: fs.PathLike, to: fs.PathLike): void => {
    if (!failed && String(from).endsWith("session-f47.json")) {
      failed = true;
      throw Object.assign(new Error("injected unlink refusal"), { code: "EACCES" });
    }
    real(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => { store.quarantine("session-f47"); });
  assert.equal(existsSync(record), true, "the live record remains");
  assert.equal(fs.statSync(record).mtimeMs, old.getTime(), "the failed hard-link stamp does not bump the live record's mtime (F-69)");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), [], "no duplicate dest trace survives");
  assert.deepEqual(store.listQuarantined(), []);
  store.quarantine("session-f47");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), ["session-f47.json"], "the retry reuses the first trace name");
});

void test("pruneQuarantine: a lost pin race returns 0 instead of throwing PATH_ESCAPE (F-8)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f49-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  const quarantineDir = join(sessions, "quarantine");
  mkdirSync(quarantineDir, { recursive: true });
  writeFileSync(join(quarantineDir, "stale.json"), "stale\n");
  const real = fs.openSync;
  const mocked = t.mock.method(fsExports, "openSync", ((path: fs.PathLike, flags?: fs.OpenMode, mode?: number): number => {
    if (String(path) === quarantineDir) {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return real(path, flags ?? "r", mode);
  }) as typeof fs.openSync);
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(store.pruneQuarantine(), 0);
});

void test("quarantine: a transient hard-link dest stamp failure is retried after source unlink and does not corrupt a live record (F-7/F-69)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f69-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-f69.json");
  writeFileSync(record, "trace\n");
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(record, old, old);
  const real = fs.futimesSync;
  let failed = false;
  const mocked = t.mock.method(fsExports, "futimesSync", (fd: number, atime: Date | number | string, mtime: Date | number | string): void => {
    if (!failed) {
      failed = true;
      throw Object.assign(new Error("injected stamp refusal"), { code: "EACCES" });
    }
    real(fd, atime, mtime);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  store.quarantine("session-f69");
  assert.equal(existsSync(record), false, "the live record was moved only after the dest was durable");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), ["session-f69.json"], "the retried stamp keeps the single dest trace");
  assert.notEqual(fs.statSync(join(sessions, "quarantine", "session-f69.json")).mtimeMs, old.getTime(), "the dest is stamped at quarantine time, not the record's old mtime");
});

void test("pruneQuarantine F-8: a deadline-truncated prune reports truncation via onTruncated", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f8-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const quarantineDir = join(stateDir, "sessions", "quarantine");
  mkdirSync(quarantineDir, { recursive: true });
  writeFileSync(join(quarantineDir, "stale.json"), "stale\n");
  let truncated = false;
  const removed = store.pruneQuarantine(Date.now(), 1_000, { isPastDeadline: () => true, onTruncated: () => { truncated = true; } });
  assert.equal(removed, 0);
  assert.equal(truncated, true, "a truncated prune is distinguishable from a complete one");
});

void test("pruneQuarantine F-6: an entry-bound truncation inside the caller deadline reports via onTruncated", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f5-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const quarantineDir = join(stateDir, "sessions", "quarantine");
  mkdirSync(quarantineDir, { recursive: true });
  writeFileSync(join(quarantineDir, "a.json"), "stale\n");
  writeFileSync(join(quarantineDir, "b.json"), "stale\n");
  let truncated = false;
  store.pruneQuarantine(Date.now(), 1_000, { maxEntries: 1, isPastDeadline: () => false, onTruncated: () => { truncated = true; } });
  assert.equal(truncated, true, "entry-bound truncation leaves stale traces and must report, not pass as complete");
});

void test("pruneQuarantine: a deadline passing after the last entry is a completed scan, not a truncation (F-4)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f4-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const quarantineDir = join(stateDir, "sessions", "quarantine");
  mkdirSync(quarantineDir, { recursive: true });
  writeFileSync(join(quarantineDir, "fresh.json"), "fresh\n");
  let calls = 0;
  let truncated = false;
  const removed = store.pruneQuarantine(Date.now(), 60_000, {
    isPastDeadline: () => { calls += 1; return calls > 1; },
    onTruncated: () => { truncated = true; },
  });
  assert.equal(removed, 0);
  assert.equal(truncated, false, "the scan reached EOF before the deadline check that would have fired");
});

void test("quarantine: a hash-read failure after a swapped source link drops the dest link by its linked identity (F-5)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f5-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-f5.json");
  writeFileSync(record, "trace\n");
  const real = fs.linkSync;
  let swapped = false;
  const mocked = t.mock.method(fsExports, "linkSync", (from: fs.PathLike, to: fs.PathLike): void => {
    if (!swapped && String(to).endsWith("session-f5.json")) {
      swapped = true;
      // Grow the pinned original past the hash limit, then swap the source
      // name for a replacement inode so destVia names the replacement.
      fs.appendFileSync(record, "x".repeat(1_100_000));
      const replacement = join(sessions, "session-f5-replacement.tmp");
      writeFileSync(replacement, "replacement\n", { mode: 0o644 });
      rmSync(record);
      fs.renameSync(replacement, record);
    }
    real(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(
    () => { store.quarantine("session-f5"); },
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(readFileSync(record, "utf8"), "replacement\n", "the live replacement record remains");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), [], "no dest link to the replacement is stranded in quarantine");
});

void test("quarantine F-2: a persistent stamp failure restores the live record and throws CLEANUP_FAILED", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f2-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-f2.json");
  writeFileSync(record, "trace\n");
  const mocked = t.mock.method(fsExports, "futimesSync", (): void => {
    throw Object.assign(new Error("injected persistent stamp refusal"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(
    () => { store.quarantine("session-f2"); },
    (error: unknown) => error instanceof RealmError && error.code === "CLEANUP_FAILED",
  );
  mocked.mock.restore();
  syncBuiltinESMExports();
  assert.equal(readFileSync(record, "utf8"), "trace\n", "the live record is restored, not left as an unstamped quarantine trace");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), [], "no unstamped trace remains to be pruned as long-expired");
});

void test("pruneQuarantine: a stranded .prune-* trace is retained while fresh and removed past retention", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-prune-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const quarantineDir = join(stateDir, "sessions", "quarantine");
  mkdirSync(quarantineDir, { recursive: true });
  const stranded = join(quarantineDir, ".prune-01234567-89ab-cdef-0123-456789abcdef");
  writeFileSync(stranded, "stranded\n");
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 0, "a freshly stranded .prune-* trace is retained");
  const old = new Date(Date.now() - 60_000);
  utimesSync(stranded, old, old);
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 1, "a stale stranded .prune-* trace is removed instead of leaking forever");
  assert.deepEqual(readdirSync(quarantineDir), []);
});

void test("pruneQuarantine F-4: a stranded .prune-* trace in the sessions directory is retained while fresh and removed past retention", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-sessions-prune-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const stranded = join(sessions, ".prune-01234567-89ab-cdef-0123-456789abcdef");
  writeFileSync(stranded, "stranded\n");
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 0, "a freshly stranded sessions .prune-* trace is retained");
  const old = new Date(Date.now() - 60_000);
  utimesSync(stranded, old, old);
  assert.equal(store.pruneQuarantine(Date.now(), 1_000), 1, "a stale stranded sessions .prune-* trace is removed instead of leaking invisibly");
  assert.equal(existsSync(stranded), false);
});

void test("quarantine: a source grown past the limit during the post-link hash read drops the dest link (F-3)", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-quarantine-f3-")));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const store = new SessionStore(stateDir);
  const sessions = join(stateDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, "session-f3.json");
  writeFileSync(record, "trace\n");
  // Grow the live record between the size check and the hash read that follows
  // linkSync, so readAllOpened hits SCHEMA_INVALID after the dest link exists.
  const real = fs.linkSync;
  let grew = false;
  const mocked = t.mock.method(fsExports, "linkSync", (from: fs.PathLike, to: fs.PathLike): void => {
    if (!grew && String(to).endsWith("session-f3.json")) {
      grew = true;
      fs.appendFileSync(record, "x".repeat(1_100_000));
    }
    real(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(
    () => { store.quarantine("session-f3"); },
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  assert.equal(existsSync(record), true, "the live record remains");
  assert.deepEqual(readdirSync(join(sessions, "quarantine")), [], "no duplicate dest link leaks into quarantine");
});
