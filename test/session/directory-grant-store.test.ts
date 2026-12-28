// The directory-grant store (Realm for AI Surfaces): one strict file per session under
// <stateDir>/grants, written atomically at daemon-only modes. A malformed file is
// SCHEMA_INVALID — the caller fails closed and widens nothing — never a guess.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirectoryGrant } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { DirectoryGrantStore, neverGrantablePaths, pinnedEffectiveGrants, withRealPaths } from "../../src/session/directory-grant-store.js";
import { grantsDirOf, grantsFileOf } from "../../src/session/paths.js";

const SESSION = "p0123456789ab";

function record(partial: Partial<DirectoryGrant> = {}): DirectoryGrant {
  return {
    id: "dg-0123456789ab",
    sessionId: SESSION,
    path: "/work/other",
    dev: 100,
    ino: 200,
    scope: "read-only",
    lifetime: { kind: "session" },
    grantorUid: 1000,
    reason: "cross-repo work",
    createdAt: 1_700_000_000_000,
    state: "active",
    ...partial,
  };
}

function scratch(t: TestContext): { readonly stateDir: string; readonly store: DirectoryGrantStore } {
  const base = mkdtempSync(join(tmpdir(), "realm-grants-store-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  return { stateDir, store: new DirectoryGrantStore(stateDir) };
}

void test("a saved session round-trips exactly, at mode 0600 in a 0700 directory", (t) => {
  const { stateDir, store } = scratch(t);
  const records = [record(), record({ id: "dg-fedcba987654", path: "/work/third", scope: "read-write", lifetime: { kind: "ttl", expiresAt: 1_700_000_600_000 } }), record({ id: "dg-000000000001", path: "/work/fourth", lifetime: { kind: "session", expiresAt: 1_700_000_600_000 } })];
  store.save(SESSION, records);
  assert.deepEqual(store.load(SESSION), records);
  assert.equal(statSync(grantsFileOf(stateDir, SESSION)).mode & 0o777, 0o600);
  assert.equal(statSync(grantsDirOf(stateDir)).mode & 0o777, 0o700);
  assert.deepEqual(store.sessions(), [SESSION]);
});

void test("a session with no file loads as no grants, and an unknown session id is refused", (t) => {
  const { store } = scratch(t);
  assert.deepEqual(store.load(SESSION), []);
  assert.deepEqual(store.sessions(), []);
  assert.throws(
    () => store.load("../escape"),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("a malformed store file is SCHEMA_INVALID, so the caller widens nothing", (t) => {
  const { stateDir, store } = scratch(t);
  store.save(SESSION, [record()]);
  const file = grantsFileOf(stateDir, SESSION);
  const good = readFileSync(file, "utf8");
  const cases: readonly string[] = [
    "not json",
    JSON.stringify({ version: 2, sessionId: SESSION, records: [] }),
    JSON.stringify({ version: 1, sessionId: "pffffffffffff", records: [] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), bogus: 1 }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), id: "bg-0123456789ab" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), scope: "write" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), lifetime: { kind: "forever" } }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), state: "revoked" }] }),
    JSON.stringify({ version: 1, sessionId: SESSION, records: [{ ...record(), path: "relative" }] }),
  ];
  for (const text of cases) {
    writeFileSync(file, text);
    assert.throws(
      () => store.load(SESSION),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      text.slice(0, 60),
    );
  }
  writeFileSync(file, good);
  assert.deepEqual(store.load(SESSION), [record()]);
});

void test("a revoked record round-trips with its revocation facts", (t) => {
  const { store } = scratch(t);
  const revoked = record({ state: "revoked", revokedAt: 1_700_000_100_000, revokedByUid: 1000 });
  store.save(SESSION, [revoked]);
  assert.deepEqual(store.load(SESSION), [revoked]);
});

void test("a protected path behind a symlink is protected by its real path, absent members included", (t) => {
  const base = realpathSync(scratch(t).stateDir);
  const real = join(base, "real");
  mkdirSync(join(real, "state", "sub"), { recursive: true });
  symlinkSync(real, join(base, "alias"));
  symlinkSync("real/later", join(base, "dangling"));
  symlinkSync("loop", join(base, "loop"));
  const paths = neverGrantablePaths(join(base, "alias", "state"), [join(base, "dangling", "x")], join(base, "alias", "home"));
  for (const expected of ["state", "state/hosts/muse-ssh-active", "later/x", "home/.config/muse", "home/.local/bin"]) {
    assert.ok(paths.includes(join(real, expected)), expected);
  }
  assert.deepEqual(withRealPaths([join(base, "loop", "x")]), [join(base, "loop", "x")], "a link loop ends");
  const inside = join(real, "state", "sub");
  const { dev, ino } = statSync(inside);
  const lifetime = { kind: "standing" } as const;
  assert.deepEqual(pinnedEffectiveGrants([record({ path: inside, dev, ino, lifetime })], "/work/ws", 0, paths).grants, []);
  assert.equal(pinnedEffectiveGrants([record({ path: inside, dev, ino, lifetime })], "/work/ws", 0).grants.length, 1);
});

void test("the directories where host service sockets listen are never grantable", (t) => {
  const paths = neverGrantablePaths(scratch(t).stateDir);
  assert.ok(paths.includes("/run/user") && paths.includes("/run/podman"));
});
