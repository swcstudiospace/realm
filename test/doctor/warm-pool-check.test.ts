// The warm-pool doctor item (Realm 20, E7): off, empty, filled, and carrying slots it should not. It warns and never fails, and
// reads only counts, never a path or a slot id.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warmPoolDirOf } from "../../src/session/paths.js";
import { MAX_CONCURRENT_SESSIONS } from "../../src/runtime/hardening.js";
import { warmPoolCheck, type WarmPoolProbe } from "../../src/doctor/warm-pool-check.js";

type WarmPoolReading = ReturnType<WarmPoolProbe>;
import { runChecks } from "../../src/doctor/checks.js";

const NOW = 5_000_000;

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-warm-doctor-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function reading(overrides: Partial<WarmPoolReading>): () => WarmPoolReading {
  return () => ({ size: 0, maxAgeMs: 300_000, valid: 0, malformed: 0, expired: 0, ...overrides });
}

function check(overrides: Partial<WarmPoolReading>): ReturnType<typeof warmPoolCheck> {
  return warmPoolCheck({ stateDir: "/unused", probe: reading(overrides) });
}

void test("E7: an off pool with no slot file passes", () => {
  const result = check({});
  assert.equal(result.id, "warm-pool");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /off/);
});

void test("E7: an off pool that still has slot files warns, naming the count and the cap", () => {
  const result = check({ valid: 2, malformed: 1 });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /3 slot file/);
  assert.match(result.detail, new RegExp(`${String(MAX_CONCURRENT_SESSIONS)}-sandbox cap`));
  assert.ok(result.fix !== null);
});

void test("E7: an on pool with no slot yet warns that the daemon fills it in the background", () => {
  const result = check({ size: 3 });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /holds no slot yet/);
});

void test("E7: a filled pool passes, and the wanted count is bounded by the cap", () => {
  const filled = check({ size: 3, valid: 3 });
  assert.equal(filled.status, "pass");
  assert.match(filled.detail, /3 of 3 wanted/);
  const capped = check({ size: 99, valid: 2 });
  assert.match(capped.detail, new RegExp(`2 of ${String(MAX_CONCURRENT_SESSIONS)} wanted`));
});

void test("E7: expired or unreadable slots warn with their counts; the item never fails", () => {
  for (const overrides of [{ size: 2, valid: 2, expired: 1 }, { size: 2, valid: 1, malformed: 1 }]) {
    const result = check(overrides);
    assert.equal(result.status, "warn");
    assert.ok(result.fix !== null);
    assert.notEqual(result.status, "fail");
  }
});

void test("E7: a probe that throws is a warn that the pool was not evaluated", () => {
  const result = warmPoolCheck({
    stateDir: "/unused",
    probe: () => {
      throw new Error("unreadable");
    },
  });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /was not evaluated/);
});

void test("E7: the item reads the policy's warmPool key and the slot files under the state directory, and names no path or slot id", (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir), { recursive: true });
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ warmPool: { size: 2, maxAgeMs: 10_000 } }));
  const slots = warmPoolDirOf(stateDir);
  mkdirSync(slots, { recursive: true });
  const slot = (id: string, readyAtMs: number): void => {
    writeFileSync(join(slots, `${id}.json`), JSON.stringify({ schema: 1, slotId: id, createdAtMs: readyAtMs, readyAtMs, image: "img" }));
  };
  slot("w00000000000a", NOW - 1_000);
  slot("w00000000000b", NOW - 2_000);
  const filled = warmPoolCheck({ stateDir, policyPath, now: () => NOW });
  assert.equal(filled.status, "pass");
  assert.match(filled.detail, /2 of 2 wanted/);
  assert.ok(!filled.detail.includes("w00000000000a"));
  assert.ok(!filled.detail.includes(stateDir));

  slot("w00000000000c", NOW - 20_000);
  writeFileSync(join(slots, "w00000000000d.json"), "garbage");
  const warned = warmPoolCheck({ stateDir, policyPath, now: () => NOW });
  assert.equal(warned.status, "warn");
  assert.match(warned.detail, /3 readable slot\(s\)/);
  assert.match(warned.detail, /1 older than/);
  assert.match(warned.detail, /1 unreadable/);
});

void test("E7: runChecks ends with warm-pool after session-leases and dev-tools, reads the policy from the explicit path, and passes with the pool off", async (t) => {
  const dir = scratch(t);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const emptyPath = join(dir, "empty-path");
  mkdirSync(emptyPath);
  const results = await runChecks({
    policyPath: join(dir, "policy.json"),
    stateDir,
    env: { PATH: emptyPath, HOME: join(dir, "no-such-home") },
    runCommand: () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
    connectSocket: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
  });
  assert.equal(results.at(-1)?.id, "warm-pool");
  assert.equal(results.at(-2)?.id, "hashicorp-suite");
  assert.equal(results.at(-3)?.id, "isolation");
  assert.equal(results.at(-4)?.id, "session-leases");
  assert.equal(results.at(-5)?.id, "dev-tools");
  assert.equal(results.at(-1)?.status, "pass");
});
