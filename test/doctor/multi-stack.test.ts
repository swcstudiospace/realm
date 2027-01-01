// multi-stack (SPE-47115): running Realm stacks are grouped through /proc by the store/socket
// identities their descriptors name. Distinct-owner stacks warn, two stacks under one account
// fail, and a detail names counts only. The process tree here is a fixture (pid directories with
// a NUL cmdline and fd symlinks whose targets need not exist); the runChecks cases inject a fake
// probe, omp-plugin style, so no real process is read for this item.

import { after, test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readdir } from "node:fs/promises";
import { RealmError } from "../../src/core/errors.js";
import { withTimeout } from "../../src/core/timeout.js";
import { runChecks as runDoctor, type CheckResult, type DoctorOptions } from "../../src/doctor/checks.js";
import { multiStackCheck, type MultiStackProbe, type MultiStackReading } from "../../src/doctor/multi-stack-check.js";

interface Fixture {
  readonly root: string;
  readonly procDir: string;
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-multi-stack-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const procDir = join(root, "proc");
  mkdirSync(procDir);
  return { root, procDir };
}

// One process directory: a NUL-separated cmdline from argv, and one fd symlink per target.
function addProcess(procDir: string, pid: string, argv: readonly string[], targets: readonly string[]): void {
  const pidDir = join(procDir, pid);
  const fdDir = join(pidDir, "fd");
  mkdirSync(fdDir, { recursive: true });
  writeFileSync(join(pidDir, "cmdline"), `${argv.join("\0")}\0`);
  targets.forEach((target, index) => {
    symlinkSync(target, join(fdDir, String(index + 3)));
  });
}

// A statOwner seam answering from a pid-to-uid table; unlisted pids answer with `fallback`.
function statOwnerOf(uids: ReadonlyMap<string, number>, fallback: number): (path: string) => { readonly uid: number } {
  return (path: string) => ({ uid: uids.get(basename(path)) ?? fallback });
}

const GATEWAY_ARGV: readonly string[] = ["/usr/lib/openshell/openshell-gateway"];
const DRIVER_ARGV: readonly string[] = ["/usr/bin/node", "/opt/realm/dist/src/runtime/driver/main.js"];
const DAEMON_ARGV: readonly string[] = ["/usr/bin/node", "/opt/realm/dist/src/daemon/main.js"];

void test("multi-stack: an empty process directory passes saying no Realm stack was found", async (t) => {
  const { procDir } = fixture(t);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.id, "multi-stack");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.equal(result.detail, "no Realm stack found");
});

void test("multi-stack: one account's gateway, driver and daemon sharing keys are one stack and pass", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "state", "gateway", "openshell.db");
  const driverSock = join(root, "state", "run", "driver.sock");
  const controlSock = join(root, "state", "run", "control.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, [store, driverSock]);
  addProcess(procDir, "103", DAEMON_ARGV, [driverSock, controlSock]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: two stacks of distinct owners warn, naming counts only, never a path", async (t) => {
  const { root, procDir } = fixture(t);
  const own = process.getuid?.() ?? 1000;
  addProcess(procDir, "101", GATEWAY_ARGV, [join(root, "a", "openshell.db")]);
  // The foreign stack's descriptors are unreadable (no fd entries), so it falls back to a
  // per-process key and still counts as its own stack.
  addProcess(procDir, "202", GATEWAY_ARGV, []);
  const result = await multiStackCheck({ procDir, statOwner: statOwnerOf(new Map([["202", own + 99999]]), own) });
  assert.equal(result.status, "warn");
  assert.equal(result.detail, "2 Realm stacks found across 2 accounts");
  assert.match(result.fix ?? "", /owner/);
  assert.match(result.fix ?? "", /signals no process/);
  assert.ok(!result.detail.includes(root), "the detail names no path");
  assert.ok(!(result.fix ?? "").includes(root), "the fix names no path");
});

void test("multi-stack: a stack beside a scratch gateway under one account fails", async (t) => {
  const { root, procDir } = fixture(t);
  const storeA = join(root, "a", "openshell.db");
  const driverSockA = join(root, "a", "driver.sock");
  const controlSockA = join(root, "a", "control.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [storeA]);
  addProcess(procDir, "102", DRIVER_ARGV, [storeA, driverSockA]);
  addProcess(procDir, "103", DAEMON_ARGV, [driverSockA, controlSockA]);
  addProcess(procDir, "201", GATEWAY_ARGV, [join(root, "scratch", "openshell.db")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
  assert.match(result.fix ?? "", /only one Realm stack per account/);
  assert.match(result.fix ?? "", /signals no process/);
});

void test("multi-stack: two gateways of different owners sharing one store group as one stack and pass", async (t) => {
  const { root, procDir } = fixture(t);
  const own = process.getuid?.() ?? 1000;
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "202", GATEWAY_ARGV, [store]);
  const result = await multiStackCheck({ procDir, statOwner: statOwnerOf(new Map([["202", own + 99999]]), own) });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: an unreadable process directory fails with a catalogue code instead of throwing", async (t) => {
  const { root, procDir } = fixture(t);
  const asFile = join(root, "not-a-directory");
  writeFileSync(asFile, "not a directory");
  for (const bad of [join(procDir, "does-not-exist"), asFile]) {
    const result = await multiStackCheck({ procDir: bad });
    assert.equal(result.status, "fail");
    assert.match(result.detail, /could not be read \(PATH_ESCAPE\)/);
    assert.ok(!result.detail.includes(root), "the detail names no path");
    assert.match(result.fix ?? "", /signals no process/);
    assert.ok(!(result.fix ?? "").includes(root), "the fix names no path");
  }
});

void test("multi-stack: non-stack processes, non-pid entries and an unreadable cmdline are skipped", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "shared", "openshell.db");
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "202", ["/usr/bin/some-other-daemon"], [store]);
  addProcess(procDir, "notapid", GATEWAY_ARGV, [store]);
  addProcess(procDir, "303", GATEWAY_ARGV, [store]);
  const result = await multiStackCheck({
    procDir,
    readFile: (path: string) => {
      if (path.endsWith("303/cmdline")) {
        return Promise.reject(new Error("EIO"));
      }
      return import("node:fs/promises").then((fs) => fs.readFile(path, "utf8"));
    },
  });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: an owner stat that throws skips that pid instead of failing the check", async (t) => {
  const { root, procDir } = fixture(t);
  addProcess(procDir, "101", GATEWAY_ARGV, [join(root, "one", "openshell.db")]);
  addProcess(procDir, "202", GATEWAY_ARGV, [join(root, "two", "openshell.db")]);
  const result = await multiStackCheck({
    procDir,
    statOwner: (path: string) => {
      if (path.endsWith("202")) {
        throw new Error("EIO");
      }
      return { uid: process.getuid?.() ?? 0 };
    },
  });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

// ---- runChecks level (omp-plugin style): a fake probe, the other items under standard fakes ----

const EMPTY_PATH_DIR = realpathSync(mkdtempSync(join(tmpdir(), "realm-multi-stack-empty-path-")));
after(() => {
  rmSync(EMPTY_PATH_DIR, { recursive: true, force: true });
});
const DOCTOR_ENV = { PATH: EMPTY_PATH_DIR, HOME: "/root" };

async function multiStackResult(
  t: TestContext,
  probeMultiStack: MultiStackProbe,
  extra: Partial<DoctorOptions> = {},
): Promise<CheckResult> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-doctor-multi-stack-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o700);
  const results = await runDoctor({
    policyPath: join(base, "policy.json"),
    stateDir,
    env: DOCTOR_ENV,
    runCommand: () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
    connectSocket: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
    probeMultiStack,
    ...extra,
  });
  const found = results.find((result) => result.id === "multi-stack");
  assert.ok(found, "expected a result for multi-stack");
  assert.equal(results.at(-10)?.id, "multi-stack", "multi-stack is tenth to last, before muse-ssh");
  assert.equal(results.at(-11)?.id, "gateway-store", "gateway-store stays directly before multi-stack");
  return found;
}

function readingOf(stacks: MultiStackReading["stacks"]): MultiStackProbe {
  return () => Promise.resolve({ stacks });
}

void test("multi-stack: runChecks reports a distinct-owner reading, as a warn", async (t) => {
  const result = await multiStackResult(
    t,
    readingOf([
      { ownerUid: 1000, keys: ["store:/one/openshell.db"] },
      { ownerUid: 2000, keys: ["pid:2000:202"] },
    ]),
  );
  assert.equal(result.status, "warn");
  assert.equal(result.detail, "2 Realm stacks found across 2 accounts");
  assert.match(result.fix ?? "", /signals no process/);
});

void test("multi-stack: runChecks fails a same-account reading, and a rejecting probe fails with its code", async (t) => {
  const same = await multiStackResult(
    t,
    readingOf([
      { ownerUid: 1000, keys: ["store:/one/openshell.db"] },
      { ownerUid: 1000, keys: ["store:/scratch/openshell.db"] },
    ]),
  );
  assert.equal(same.status, "fail");
  assert.match(same.fix ?? "", /only one Realm stack per account/);
  const rejected = await multiStackResult(t, () => Promise.reject(new RealmError("SCHEMA_INVALID")));
  assert.equal(rejected.status, "fail");
  assert.match(rejected.detail, /could not be read \(SCHEMA_INVALID\)/);
});

void test("multi-stack: a hung probe is bounded by probeTimeoutMs and fails TOOL_TIMEOUT through runChecks", async (t) => {
  const hung: MultiStackProbe = () => new Promise<MultiStackReading>(() => {});
  const result = await multiStackResult(t, hung, { probeTimeoutMs: 20 });
  assert.equal(result.status, "fail");
  assert.match(result.detail, /could not be read \(TOOL_TIMEOUT\)/);
});

void test("multi-stack: runChecks passes zero-stack and one-stack readings", async (t) => {
  const none = await multiStackResult(t, readingOf([]));
  assert.equal(none.status, "pass");
  assert.equal(none.detail, "no Realm stack found");
  assert.equal(none.fix, null);
  const one = await multiStackResult(t, readingOf([{ ownerUid: 1000, keys: ["store:/one/openshell.db"] }]));
  assert.equal(one.status, "pass");
  assert.equal(one.detail, "1 Realm stack found");
  assert.equal(one.fix, null);
});

void test("multi-stack: a real /proc shape (socket descriptors read as socket:[inode], resolved through net/unix) groups one stack and passes", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state");
  const store = join(state, "gateway", "openshell.db");
  const driverSock = join(state, "gateway", "driver.sock");
  const controlSock = join(state, "run", "control.sock");
  // As the kernel reports them: the gateway holds its store file; the driver and the daemon hold
  // only sockets, whose descriptor links name an inode, never the bound path.
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "103", DAEMON_ARGV, ["socket:[42514]", "socket:[47690]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${driverSock}`,
      `0000000000000000: 00000003 00000000 00000000 0001 03 42514 ${driverSock}`,
      `0000000000000000: 00000002 00000000 00010000 0001 01 47690 ${controlSock}`,
      "",
    ].join("\n"),
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: a bound path with a newline followed by ' Num junk' does not resolve to the truncated driver.sock key (F-2)", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state");
  const store = join(state, "gateway", "openshell.db");
  const driverSock = join(state, "gateway", "driver.sock");
  // The rogue socket is bound inside a directory named 'driver.sock' + newline +
  // ' Num junk'; in the table its path spans two lines. Splitting at the " Num"
  // continuation would resolve its inode to the truncated driverSock path and
  // group the rogue driver into the legitimate stack.
  const rogueSock = `${driverSock}\n Num junk/rogue.sock`;
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "202", DRIVER_ARGV, ["socket:[42599]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${driverSock}`,
      `0000000000000000: 00000002 00000000 00010000 0001 01 42599 ${rogueSock}`,
      "",
    ].join("\n"),
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a scratch stack beside a real-shaped stack under one account still fails", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state");
  const store = join(state, "gateway", "openshell.db");
  const driverSock = join(state, "gateway", "driver.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "201", GATEWAY_ARGV, [join(root, "scratch", "openshell.db")]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${driverSock}\n`,
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a bound socket path containing a space is resolved whole from net/unix and groups one stack", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state dir");
  const store = join(state, "gateway", "openshell.db");
  const driverSock = join(state, "gateway", "driver.sock");
  const controlSock = join(state, "run", "control.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "103", DAEMON_ARGV, ["socket:[42514]", "socket:[47690]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${driverSock}`,
      `0000000000000000: 00000003 00000000 00000000 0001 03 42514 ${driverSock}`,
      `0000000000000000: 00000002 00000000 00010000 0001 01 47690 ${controlSock}`,
      "",
    ].join("\n"),
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: an abstract socket named like the driver socket names no stack identity", async (t) => {
  const { procDir } = fixture(t);
  // Both drivers hold the same abstract-socket inode (@/x/driver.sock). Abstract sockets
  // are skipped, so each falls back to its own per-process key: two stacks, one account.
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42599]"]);
  addProcess(procDir, "202", DRIVER_ARGV, ["socket:[42599]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    "0000000000000000: 00000002 00000000 00010000 0001 01 42599 @/x/driver.sock\n",
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: two daemons holding different renamed sockets in one run directory stay distinct stacks", async (t) => {
  const { root, procDir } = fixture(t);
  const run = join(root, "state", "run");
  addProcess(procDir, "103", DAEMON_ARGV, [join(run, "alpha.sock")]);
  addProcess(procDir, "203", DAEMON_ARGV, [join(run, "beta.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a renamed socket resolved through net/unix does not bridge to the store beside it (F-3)", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state");
  const store = join(state, "gateway", "openshell.db");
  const renamed = join(state, "gateway", "driver-renamed.sock");
  // The driver holds only the renamed socket (a `socket:` key, never shared with the
  // gateway); the directory bridge to the gateway's store is the only grouping path.
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${renamed}\n`,
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a renamed socket resolved through net/unix exact-groups its driver and daemon but does not directory-bridge to the gateway store (F-3)", async (t) => {
  const { root, procDir } = fixture(t);
  const state = join(root, "state");
  const store = join(state, "gateway", "openshell.db");
  const renamed = join(state, "gateway", "driver-renamed.sock");
  // Driver and daemon exact-group on the shared `socket:` key, but a live
  // renamed socket contributes no socket directory (socketDirsOf), so the
  // gateway's store shares no key and no directory bridge with them: two
  // stacks, exactly as for a single renamed holder in the preceding test.
  addProcess(procDir, "101", GATEWAY_ARGV, [store]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "103", DAEMON_ARGV, ["socket:[42512]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${renamed}\n`,
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a store plus its exact-grouped renamed socket is complete and does not directory-bridge to a canonical socket group (F-3)", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "state", "gateway");
  const renamed = join(dir, "driver-renamed.sock");
  // Combined gateway+driver holds the store and the renamed socket; its daemon
  // exact-groups on the renamed socket, so the group is already complete.
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dir, "openshell.db"), renamed]);
  addProcess(procDir, "103", DAEMON_ARGV, [renamed]);
  // A second stack's canonical-socket holder reuses the same directory.
  addProcess(procDir, "202", DRIVER_ARGV, [join(dir, "driver.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: an unrelated socket beside another stack's store does not bridge them", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "203", DAEMON_ARGV, [join(gatewayDir, "podman.sock")]);
  addProcess(procDir, "204", DAEMON_ARGV, [join(root, "other", "control.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "3 Realm stacks found, 3 of them share one account");
});

void test("multi-stack: driver2/realms/controlled sockets beside a store do not bridge stacks (F-35)", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "201", DAEMON_ARGV, [join(gatewayDir, "driver2.sock")]);
  addProcess(procDir, "202", DAEMON_ARGV, [join(gatewayDir, "realms.sock")]);
  addProcess(procDir, "203", DAEMON_ARGV, [join(gatewayDir, "controlled.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "4 Realm stacks found, 4 of them share one account");
});

void test("multi-stack F-10: two holders of distinct deleted sockets at the same inode cannot be statted into one stack (unscoped fallback)", async (t) => {
  const { procDir } = fixture(t);
  // Both descriptors are the kernel's deleted-socket shape; the fd stat fails
  // (the symlink targets do not exist), so identity is unscoped per pid and
  // the holders must not merge into one stack.
  addProcess(procDir, "101", DAEMON_ARGV, ["socket:[42599] (deleted)"]);
  addProcess(procDir, "201", DAEMON_ARGV, ["socket:[42599] (deleted)"]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a deleted descriptor target names no stack identity and falls back per-process", async (t) => {
  const { root, procDir } = fixture(t);
  const store = join(root, "state", "gateway", "openshell.db");
  addProcess(procDir, "101", GATEWAY_ARGV, [`${store} (deleted)`]);
  addProcess(procDir, "102", DRIVER_ARGV, [store]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a deleted-store holder bridges by directory to a live socket holder in its directory", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  const store = join(gatewayDir, "openshell.db");
  addProcess(procDir, "101", GATEWAY_ARGV, [`${store} (deleted)`]);
  addProcess(procDir, "102", DRIVER_ARGV, [join(gatewayDir, "driver.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: a deleted generic realm.sock holder bridges by directory to its store holder (F-3)", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "state", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dir, "openshell.db")]);
  addProcess(procDir, "103", DAEMON_ARGV, [`${join(dir, "realm.sock")} (deleted)`]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: a deleted renamed socket beside a store does not bridge by directory (F-4)", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "state", "gateway");
  // The deleted renamed holder keys as socket-deleted, like its live `socket:`
  // equivalent, so socketDirsOf gives it no directory: it must not merge into
  // the store beside it and hide a second stack.
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, [`${join(dir, "driver-renamed.sock")} (deleted)`]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack F-3: a bridged gateway+socket group does not absorb a second store-only gateway via the socket group's own second directory", async (t) => {
  const { root, procDir } = fixture(t);
  const dA = join(root, "a", "gateway");
  const dB = join(root, "b", "gateway");
  // Stack A: gateway holds only its store in D_A.
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dA, "openshell.db")]);
  // Stack B: driver+daemon socket-only group, driver.sock in D_A, control.sock in D_B.
  addProcess(procDir, "202", DRIVER_ARGV, [join(dA, "driver.sock")]);
  addProcess(procDir, "203", DAEMON_ARGV, [join(dA, "driver.sock"), join(dB, "control.sock")]);
  // Stack B's gateway holds only its store in D_B.
  addProcess(procDir, "201", GATEWAY_ARGV, [join(dB, "openshell.db")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a daemon holding only its control socket in the gateway directory bridges to the bridged gateway+driver group (F-4)", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, [join(gatewayDir, "driver.sock")]);
  addProcess(procDir, "103", DAEMON_ARGV, [join(gatewayDir, "control.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack F-2: a bridged group already holding a control holder via exact keys does not absorb a second control-only daemon", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  const runDir = join(root, "state", "run");
  // Gateway holds only its store in D; driver+daemon exact-group on
  // driver.sock in D, daemon also holding control.sock elsewhere, so they
  // cross-bridge into a complete bridged group with its daemon present.
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, [join(gatewayDir, "driver.sock")]);
  addProcess(procDir, "103", DAEMON_ARGV, [join(gatewayDir, "driver.sock"), join(runDir, "control.sock")]);
  // A second daemon holding only control.sock in D must stay its own stack.
  addProcess(procDir, "203", DAEMON_ARGV, [join(gatewayDir, "control.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: two complete stacks sharing only a socket directory stay distinct (F-1)", async (t) => {
  const { root, procDir } = fixture(t);
  const d1 = join(root, "state1", "gateway");
  const d2 = join(root, "state2", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(d1, "openshell.db"), join(d1, "driver.sock")]);
  addProcess(procDir, "201", GATEWAY_ARGV, [join(d2, "openshell.db"), join(d1, "control.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack F-4: a socket-only group holding a socket beside the store bridges by that directory", async (t) => {
  const { root, procDir } = fixture(t);
  const d1 = join(root, "state", "gateway");
  const d2 = join(root, "state2", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(d1, "openshell.db")]);
  addProcess(procDir, "102", GATEWAY_ARGV, [join(d1, "openshell.db")]);
  addProcess(procDir, "201", DAEMON_ARGV, [join(d2, "control.sock")]);
  addProcess(procDir, "202", DAEMON_ARGV, [join(d2, "control.sock"), join(d1, "driver.sock")]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack F-3: a bound path with consecutive newlines (empty continuation) resolves whole", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "state\n\ngateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(join(procDir, "net", "unix"), `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${join(dir, "driver.sock")}\n`);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack F-8: a short-address fake record fragment in a newline path is a continuation, not a record", async (t) => {
  const { root, procDir } = fixture(t);
  const dir = join(root, "state\ngateway");
  const otherSock = join(root, "other", "driver.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(dir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${join(dir, "driver.sock")}\nabc: 1 2 3 4 5 6 7 ${otherSock}\n`,
  );
  // The abc fragment is joined to the preceding record, so the resolved path
  // ends in .../other/driver.sock and its dirname is not the gateway's store
  // directory: no exact key and no directory bridge group the two processes.
  // Had the fragment been taken as a fake record, inode 42512 would have
  // resolved to the clean dir/driver.sock and wrongly passed as one stack.
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack F-1: a deleted driver-socket holder bridges by directory to the live store holder beside it", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  mkdirSync(gatewayDir, { recursive: true });
  // The suffixed file exists so the fd stat yields a deleted identity (dev:ino).
  writeFileSync(`${join(gatewayDir, "driver.sock")} (deleted)`, "x");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, [`${join(gatewayDir, "driver.sock")} (deleted)`]);
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "pass");
  assert.equal(result.detail, "1 Realm stack found");
});

void test("multi-stack: a second net/unix record claiming a client socket's inode merges nothing", async (t) => {
  const { root, procDir } = fixture(t);
  const a = join(root, "a", "gateway");
  const driverSock = join(a, "driver.sock");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(a, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  addProcess(procDir, "203", DAEMON_ARGV, ["socket:[42514]", "socket:[47690]"]);
  mkdirSync(join(procDir, "net"), { recursive: true });
  writeFileSync(
    join(procDir, "net", "unix"),
    [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${driverSock}`,
      // The second daemon's client socket, which the kernel lists with no path, then the forged record.
      "0000000000000000: 00000003 00000000 00000000 0001 03 42514",
      `0000000000000000: 00000003 00000000 00000000 0001 03 42514 ${driverSock}`,
      `0000000000000000: 00000002 00000000 00010000 0001 01 47690 ${join(root, "b", "run", "control.sock")}`,
      "",
    ].join("\n"),
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test("multi-stack: a process in another net namespace is not resolved through the host's socket table", async (t) => {
  const { root, procDir } = fixture(t);
  const gatewayDir = join(root, "state", "gateway");
  addProcess(procDir, "101", GATEWAY_ARGV, [join(gatewayDir, "openshell.db")]);
  addProcess(procDir, "102", DRIVER_ARGV, ["socket:[42512]"]);
  for (const [pid, namespace] of [["self", "net:[4026531840]"], ["102", "net:[4026532999]"]] as const) {
    mkdirSync(join(procDir, pid, "ns"), { recursive: true });
    symlinkSync(namespace, join(procDir, pid, "ns", "net"));
  }
  mkdirSync(join(procDir, "net"));
  writeFileSync(
    join(procDir, "net", "unix"),
    `0000000000000000: 00000002 00000000 00010000 0001 01 42512 ${join(gatewayDir, "driver.sock")}\n`,
  );
  const result = await multiStackCheck({ procDir });
  assert.equal(result.status, "fail");
  assert.equal(result.detail, "2 Realm stacks found, 2 of them share one account");
});

void test(
  "multi-stack: one running stack in the state-root layout is one stack on the real /proc",
  { skip: process.platform === "linux" ? false : "needs the Linux /proc" },
  async (t) => {
    const { root } = fixture(t);
    const state = join(root, "state");
    const store = join(state, "gateway", "openshell.db");
    const driverSock = join(state, "gateway", "driver.sock");
    const controlSock = join(state, "run", "control.sock");
    mkdirSync(join(state, "gateway"), { recursive: true });
    mkdirSync(join(state, "run"));
    // Each child prints once it holds its descriptors, then stays alive until killed.
    const start = async (script: string, source: string, argv0?: string): Promise<string> => {
      const path = join(root, script);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, source);
      const child = spawn(process.execPath, [path], {
        stdio: ["ignore", "pipe", "inherit"],
        ...(argv0 === undefined ? {} : { argv0 }),
      });
      const exited = once(child, "exit");
      t.after(async () => {
        child.kill("SIGKILL");
        await exited;
      });
      await withTimeout(once(child.stdout, "data"), 10_000, "TOOL_TIMEOUT");
      return String(child.pid);
    };
    const ready = 'process.stdout.write("ready"); setInterval(() => {}, 1000);';
    const pids = [
      await start("gateway.js", `require("node:fs").openSync(${JSON.stringify(store)}, "w"); ${ready}`, "openshell-gateway"),
      await start("runtime/driver/main.js", `require("node:net").createServer().listen(${JSON.stringify(driverSock)}, () => { ${ready} });`),
      await start(
        "daemon/main.js",
        `const net = require("node:net"); net.createServer().listen(${JSON.stringify(controlSock)}, () => { net.connect(${JSON.stringify(driverSock)}, () => { ${ready} }); });`,
      ),
    ];
    const result = await multiStackCheck({
      readDir: (path: string) => (path === "/proc" ? Promise.resolve(pids) : readdir(path)),
    });
    assert.equal(result.detail, "1 Realm stack found");
    assert.equal(result.status, "pass");
  },
);
