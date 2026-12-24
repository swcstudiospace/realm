import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driftCheck } from "../../src/doctor/drift-check.js";
import { writeDriftReport } from "../../src/health/drift-store.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { AT, driftReport, IMAGE_DIGEST, INTERVAL_MS } from "../support/health-fixtures.js";

const driftDirOf = (stateDir: string): string => join(stateDir, "drift");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function dir(prefix: string): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(made);
  return made;
}

const NOW = Date.parse(AT) + 1_000;

void test("no report at all passes: the sentinel has recorded nothing to disagree with", () => {
  const result = driftCheck({ stateDir: dir("realm-drift-check-"), now: () => NOW });
  assert.equal(result.id, "env-drift");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
});

void test("clean, fresh reports pass and say how many sessions match", () => {
  const stateDir = dir("realm-drift-check-");
  writeDriftReport(stateDir, driftReport({}, "paaaaaaaaaaaa"));
  writeDriftReport(stateDir, driftReport({}, "pbbbbbbbbbbbb"));
  const result = driftCheck({ stateDir, now: () => NOW });
  assert.equal(result.status, "pass");
  assert.match(result.detail, /^2 session\(s\) match/);
});

void test("a drifted session warns, never fails, names the session and the dimensions and no value, and carries a fix", () => {
  const stateDir = dir("realm-drift-check-");
  writeDriftReport(stateDir, driftReport({ imageDigest: "sha256:other", hardeningFailures: ["privileged"] }, "paaaaaaaaaaaa"));
  writeDriftReport(stateDir, driftReport({}, "pbbbbbbbbbbbb"));
  const result = driftCheck({ stateDir, now: () => NOW });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /session paaaaaaaaaaaa drifted: image, hardening/);
  assert.ok(!result.detail.includes("pbbbbbbbbbbbb"), "the clean session is not named");
  assert.ok(!result.detail.includes(IMAGE_DIGEST) && !result.detail.includes("sha256:other"), "values stay in realm drift");
  assert.ok(typeof result.fix === "string" && result.fix.length > 0);
});

void test("a report from a sentinel that has gone quiet warns as stale", () => {
  const stateDir = dir("realm-drift-check-");
  writeDriftReport(stateDir, driftReport());
  const result = driftCheck({ stateDir, now: () => Date.parse(AT) + 4 * INTERVAL_MS });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /stale/);
});

void test("a report that cannot be read or does not verify warns", () => {
  const stateDir = dir("realm-drift-check-");
  mkdirSync(driftDirOf(stateDir), { recursive: true });
  writeFileSync(join(driftDirOf(stateDir), "pcccccccccccc.json"), "garbage");
  const result = driftCheck({ stateDir, now: () => NOW });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /session pcccccccccccc: the report cannot be read or does not verify/);
});

void test("a drift directory that cannot be listed warns", () => {
  const stateDir = dir("realm-drift-check-");
  writeFileSync(driftDirOf(stateDir), "not a directory");
  const result = driftCheck({ stateDir, now: () => NOW });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /cannot be read/);
});

void test("with a workspace, only that workspace's session is judged", () => {
  const stateDir = dir("realm-drift-check-");
  const workspace = dir("realm-drift-check-ws-");
  const session = sessionIdOfWorkspace(workspace);
  writeDriftReport(stateDir, driftReport({ policyDigest: "0".repeat(64) }, "pothersession"));
  assert.equal(driftCheck({ stateDir, workspace, now: () => NOW }).status, "pass", "no report for this workspace yet; another session's drift is not its concern");
  writeDriftReport(stateDir, driftReport({}, session));
  assert.equal(driftCheck({ stateDir, workspace, now: () => NOW }).status, "pass");
  writeDriftReport(stateDir, driftReport({ hardeningFailures: ["rootless"] }, session));
  const drifted = driftCheck({ stateDir, workspace, now: () => NOW });
  assert.equal(drifted.status, "warn");
  assert.match(drifted.detail, new RegExp(`session ${session} drifted: hardening`));
});

void test("a workspace that does not resolve falls back to judging every recorded session", () => {
  const stateDir = dir("realm-drift-check-");
  writeDriftReport(stateDir, driftReport({ imageDigest: "sha256:other" }, "paaaaaaaaaaaa"));
  const result = driftCheck({ stateDir, workspace: join(stateDir, "no-such-workspace"), now: () => NOW });
  assert.equal(result.status, "warn");
});

void test("FF-H-10: a session whose dimensions could not be read warns that it is not shown to match, and does not call it drifted", () => {
  const stateDir = dir("realm-drift-check-");
  writeDriftReport(stateDir, driftReport({ imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined, unobserved: true }, "paaaaaaaaaaaa"));
  const result = driftCheck({ stateDir, now: () => NOW });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /session paaaaaaaaaaaa: could not read image, toolchains, hardening/);
  assert.ok(!result.detail.includes("drifted"));
});
