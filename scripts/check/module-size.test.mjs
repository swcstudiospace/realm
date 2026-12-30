import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkCeilingIncreases, checkModuleSizes } from "./module-size.mjs";

const LIMIT = 1000;

function check(files, allowlist = {}) {
  return checkModuleSizes({ files, limit: LIMIT, allowlist }).map(({ file, count, reason }) => ({
    file,
    count,
    reason,
  }));
}

test("a file at or under the limit passes", () => {
  assert.deepEqual(check([{ file: "src/small.ts", count: 10 }, { file: "src/edge.ts", count: LIMIT }]), []);
});

test("a file over the limit that is not allowlisted fails with reason over-limit", () => {
  assert.deepEqual(check([{ file: "src/big.ts", count: LIMIT + 1 }]), [
    { file: "src/big.ts", count: LIMIT + 1, reason: "over-limit" },
  ]);
});

test("an allowlisted file at its ceiling passes", () => {
  assert.deepEqual(check([{ file: "src/legacy.ts", count: 1200 }], { "src/legacy.ts": 1200 }), []);
});

test("an allowlisted file over its ceiling fails with reason grew", () => {
  assert.deepEqual(check([{ file: "src/legacy.ts", count: 1201 }], { "src/legacy.ts": 1200 }), [
    { file: "src/legacy.ts", count: 1201, reason: "grew" },
  ]);
});

test("an allowlisted file at or under the limit fails with reason stale-allowlist", () => {
  assert.deepEqual(check([{ file: "src/split.ts", count: LIMIT }], { "src/split.ts": 1200 }), [
    { file: "src/split.ts", count: LIMIT, reason: "stale-allowlist" },
  ]);
  assert.deepEqual(check([{ file: "src/split.ts", count: 400 }], { "src/split.ts": 400 }), [
    { file: "src/split.ts", count: 400, reason: "stale-allowlist" },
  ]);
});

test("a raised or new ceiling fails without a current waiver, and lowering one passes", () => {
  const base = { "src/legacy.ts": 1200, "src/shrunk.ts": 1500 };
  const allowlist = { "src/legacy.ts": 1300, "src/shrunk.ts": 1400, "src/new.ts": 1100 };
  const check = (waivers) =>
    checkCeilingIncreases({ base, allowlist, waivers, today: "2026-06-15", limit: LIMIT }).map(({ file }) => file);
  const waiver = { ceiling: 1300, reason: "split tracked", expires: "2026-06-15" };

  assert.deepEqual(check({}), ["src/legacy.ts", "src/new.ts"]);
  assert.deepEqual(check({ "src/legacy.ts": waiver }), ["src/new.ts"]);
  for (const invalid of [{ expires: "2026-06-14" }, { expires: "soon" }, { expires: "2027-99-99" }, { expires: "2027-02-30" }, { reason: " " }, { ceiling: 1299 }]) {
    assert.deepEqual(check({ "src/legacy.ts": { ...waiver, ...invalid } }), ["src/legacy.ts", "src/new.ts"], JSON.stringify(invalid));
  }
});

test("empty input passes", () => {
  assert.deepEqual(check([]), []);
});

test("an allowlist entry whose file is absent from the list fails with reason stale-allowlist and count null", () => {
  assert.deepEqual(check([], { "src/renamed.ts": 1200 }), [{ file: "src/renamed.ts", count: null, reason: "stale-allowlist" }]);
});

test("a raised ceiling is reported when the tree has no waivers file", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "module-size-test-")));
  try {
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args) => execFileSync("git", args, { cwd: root, env, timeout: 30_000 });
    const script = join(root, "scripts/check/module-size.mjs");
    const allowlist = join(root, "scripts/check/module-size-allowlist.json");
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(join(root, "src"));
    copyFileSync(fileURLToPath(new URL("./module-size.mjs", import.meta.url)), script);
    writeFileSync(join(root, "src/legacy.ts"), "\n".repeat(1200));
    writeFileSync(allowlist, JSON.stringify({ "src/legacy.ts": 1200 }));
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "base");
    writeFileSync(allowlist, JSON.stringify({ "src/legacy.ts": 1300 }));

    const result = spawnSync(process.execPath, [script], { env: { ...env, MODULE_SIZE_BASE: "HEAD" }, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /src\/legacy\.ts: ceiling raised from 1200 to 1300 without a current waiver/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
