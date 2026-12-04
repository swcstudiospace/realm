import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// This repo's checkout root (test/kit/conformance.test.ts -> ../../).
const CONFORMANCE = join(REPO_ROOT, "kit", "verification", "conformance.mjs");

function run(repo: string, extra: readonly string[] = []): { code: number; output: string } {
  try {
    const output = execFileSync("node", [CONFORMANCE, "--repo", repo, ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, output };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

function copyKit(dst: string): void {
  cpSync(join(REPO_ROOT, "kit", "verification"), join(dst, "kit", "verification"), { recursive: true });
}

function baseFixture(t: TestContext, floors: unknown): string {
  const base = mkdtempSync(join(tmpdir(), "realm-kit-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  copyKit(base);
  mkdirSync(join(base, "scripts", "check"), { recursive: true });
  writeFileSync(join(base, "scripts", "check", "coverage-floors.json"), JSON.stringify(floors, null, 2));
  mkdirSync(join(base, ".github", "workflows"), { recursive: true });
  writeFileSync(join(base, ".github", "workflows", "mutation.yml"), "name: Mutation\non: schedule\n  - cron: \"0 6 * * 1\"\njobs:\n  run:\n    runs-on: ubuntu-24.04\n    steps: []\n");
  mkdirSync(join(base, "docs", "verification-evidence"), { recursive: true });
  writeFileSync(
    join(base, "docs", "verification-evidence", "receipt-1.json"),
    JSON.stringify({ version: "1", kind: "hermetic", environment: { os: "linux" }, timings: { startedAt: "2026-12-04T00:00:00Z", endedAt: "2026-12-04T00:00:01Z" }, verdict: "pass", provenance: { runId: "run-1" } }, null, 2),
  );
  writeFileSync(join(base, "kit-adoption.json"), JSON.stringify({ kitVersion: "1.0.0" }, null, 2));
  return base;
}

void test("R8: conformance passes on this repo (self-adoption)", () => {
  const result = run(REPO_ROOT);
  assert.equal(result.code, 0, `conformance should pass on this repo, got: ${result.output}`);
});

void test("R8: conformance fails on a repo with floors present-but-unenforced", (t) => {
  const base = baseFixture(t, { gateNode: "22.x", reportOnly: true, floors: { "src/app": { lines: 90, branches: 90, functions: 90 } } });
  const result = run(base);
  assert.equal(result.code, 1, "reportOnly floors must fail conformance");
  assert.match(result.output, /not enforced/, "the finding names the unenforced floors");
});

void test("R8: conformance passes on a minimal adopting fixture repo", (t) => {
  const base = baseFixture(t, { gateNode: "22.x", reportOnly: false, floors: { "src/app": { lines: 90, branches: 90, functions: 90 } } });
  const result = run(base);
  assert.equal(result.code, 0, `a real adoption passes, got: ${result.output}`);
});

void test("R8: a kit bump without re-adoption fails conformance (the bump procedure)", (t) => {
  const base = baseFixture(t, { gateNode: "22.x", reportOnly: false, floors: { "src/app": { lines: 90, branches: 90, functions: 90 } } });
  writeFileSync(join(base, "kit-adoption.json"), JSON.stringify({ kitVersion: "0.9.0" }, null, 2));
  const result = run(base);
  assert.equal(result.code, 1, "a stale record version fails until re-adopted");
  assert.match(result.output, /re-adopt/, "the finding names the remedy");
});

