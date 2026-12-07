// gateway-store: two openshell-gateway processes opening the same openshell.db store reconcile each
// other's sandbox rows away, so the check groups gateway processes by the store their descriptors
// name. The process tree here is a fixture: pid directories holding a cmdline file and fd symlinks
// whose targets name fake stores (the targets need not exist; only the link text is read).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayStoreCheck } from "../../src/doctor/gateway-store-check.js";

interface Fixture {
  readonly root: string;
  readonly procDir: string;
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-gateway-store-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const procDir = join(root, "proc");
  mkdirSync(procDir);
  return { root, procDir };
}

// One process directory: a NUL-separated cmdline starting with argv0, and one fd symlink per target.
function addProcess(procDir: string, pid: string, argv0: string, targets: readonly string[]): void {
  const pidDir = join(procDir, pid);
  const fdDir = join(pidDir, "fd");
  mkdirSync(fdDir, { recursive: true });
  writeFileSync(join(pidDir, "cmdline"), `${argv0}\0--flag\0`);
  targets.forEach((target, index) => {
    symlinkSync(target, join(fdDir, String(index + 3)));
  });
}

const GATEWAY = "/usr/lib/openshell/openshell-gateway";

void test("gateway-store: two gateway processes sharing one store fail, naming counts and the isolation fix, never a path", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY, [store]);
  addProcess(procDir, "202", "openshell-gateway", [store]);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.id, "gateway-store");
  assert.equal(result.status, "fail");
  assert.match(result.detail, /2 gateway processes found, 2 of them share 1 gateway store/);
  assert.ok(!result.detail.includes(root), "the detail names no path");
  assert.match(result.fix ?? "", /OPENSHELL_DB_URL/);
  assert.match(result.fix ?? "", /Realm-owned sqlite file under the state directory/);
  assert.match(result.fix ?? "", /disable the stock openshell-gateway user unit/);
  assert.ok(!(result.fix ?? "").includes(root), "the fix names no path");
});

void test("gateway-store: two gateway processes with distinct stores pass", async (t) => {
  const { root, procDir } = fixture(t);
  addProcess(procDir, "101", GATEWAY, [join(root, "one", "openshell.db")]);
  addProcess(procDir, "202", GATEWAY, [join(root, "two", "openshell.db")]);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /2 gateway processes found, no gateway store is shared/);
});

void test("gateway-store: a single gateway passes, and its own database, wal and shm descriptors are one store", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "only");
  addProcess(procDir, "101", GATEWAY, [join(dir, "openshell.db"), join(dir, "openshell.db-wal"), join(dir, "openshell.db-shm")]);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /1 gateway process found, no gateway store is shared/);
});

void test("gateway-store: an empty process directory passes saying no gateway process was found", async (t) => {
  const { procDir } = fixture(t);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.equal(result.detail, "no gateway process found");
});

void test("gateway-store: non-gateway processes and non-pid entries holding the same store are ignored", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY, [store]);
  addProcess(procDir, "202", "/usr/bin/openshell", [store]);
  addProcess(procDir, "303", "/usr/bin/some-other-daemon", [store]);
  addProcess(procDir, "notapid", GATEWAY, [store]);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /1 gateway process found, no gateway store is shared/);
});

void test("gateway-store: an unreadable process directory fails with a catalogue code instead of throwing", async (t) => {
  const { root, procDir } = fixture(t);
  const asFile = join(root, "not-a-directory");
  writeFileSync(asFile, "not a directory");
  for (const bad of [join(procDir, "does-not-exist"), asFile]) {
    const result = await gatewayStoreCheck({ procDir: bad });
    assert.equal(result.status, "fail");
    assert.match(result.detail, /cannot be read \(PATH_ESCAPE\)/);
    assert.ok(!result.detail.includes(root), "the detail names no path");
    assert.notEqual(result.fix, null);
  }
});

void test("gateway-store: wal and shm descriptors canonicalize to the store beside them, so two gateways holding only sidecars still share", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "shared");
  addProcess(procDir, "101", GATEWAY, [join(dir, "openshell.db-wal")]);
  addProcess(procDir, "202", GATEWAY, [join(dir, "openshell.db-shm")]);
  const result = await gatewayStoreCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.match(result.detail, /2 of them share 1 gateway store/);
});

void test("gateway-store: gateways owned by another account do not count", async (t) => {
  const own = process.getuid?.();
  if (own === undefined) {
    return;
  }
  const { root, procDir } = fixture(t);
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY, [store]);
  addProcess(procDir, "202", GATEWAY, [store]);
  const result = await gatewayStoreCheck({ procDir, uid: own + 99999 });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "no gateway process found");
});

void test("gateway-store: an owner stat that throws skips that pid instead of failing the check", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY, [store]);
  addProcess(procDir, "202", GATEWAY, [store]);
  const result = await gatewayStoreCheck({
    procDir,
    statOwner: (path) => {
      if (path.endsWith("202")) {
        throw new Error("EIO");
      }
      return { uid: process.getuid?.() ?? 0 };
    },
  });
  assert.equal(result.status, "pass");
  assert.match(result.detail, /1 gateway process found, no gateway store is shared/);
});
