import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectionOf } from "../../src/daemon/client.js";
import { runDriftCommand } from "../../src/cli/drift.js";
import { writeDriftReport } from "../../src/health/drift-store.js";
import { egressPhaseStore } from "../../src/runtime/egress-phase-store.js";
import { AT, driftReport, INTERVAL_MS } from "../support/health-fixtures.js";

type DriftDeps = Parameters<typeof runDriftCommand>[1];

const driftDirOf = (stateDir: string): string => join(stateDir, "drift");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface World {
  readonly stateDir: string;
  readonly workspace: string;
  readonly session: string;
  readonly deps: DriftDeps;
}

function world(nowMs: number = Date.parse(AT) + 1_000): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-drift-cli-")));
  scratch.push(base);
  const workspace = join(base, "ws");
  mkdirSync(workspace);
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  return { stateDir, workspace, session: selectionOf(workspace).sessionId, deps: { stateDir, cwd: workspace, now: () => new Date(nowMs) } };
}

void test("a malformed invocation is a usage error, exit 2, and reads nothing", () => {
  const { deps } = world();
  for (const words of [["--bogus"], ["--json", "--json"], ["--workspace"], ["--workspace", "relative/path"], ["extra"], ["--workspace", "/a", "--workspace", "/b"]]) {
    const result = runDriftCommand(words, deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.match(result.stderr, /^Usage: realm drift \[--json\] \[--workspace <absolute path>\]/);
    assert.equal(result.stdout, "");
  }
});

void test("no report for the session exits 1: an environment never shown to match is not reported as matching", () => {
  const { deps, session } = world();
  const text = runDriftCommand([], deps);
  assert.equal(text.exitCode, 1);
  assert.match(text.stderr, /no drift report/);
  const json = runDriftCommand(["--json"], deps);
  assert.equal(json.exitCode, 1);
  assert.deepEqual(JSON.parse(json.stdout), { status: "absent", sessionId: session });
});

void test("a clean report exits 0, in text and as the report itself with --json", () => {
  const { deps, stateDir, session } = world();
  const report = driftReport({}, session);
  writeDriftReport(stateDir, report);
  const text = runDriftCommand([], deps);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, new RegExp(`session ${session} clean`));
  for (const id of ["image", "toolchains", "policy", "hardening"]) {
    assert.match(text.stdout, new RegExp(`  ${id}: ok`));
  }
  assert.equal(text.stderr, "");
  const json = runDriftCommand(["--json"], deps);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout), report);
});

void test("a drifted report exits 1 and names each drifted dimension with its expected and actual value", () => {
  const { deps, stateDir, session } = world();
  const report = driftReport({ imageDigest: "sha256:other", hardeningFailures: ["privileged"] }, session);
  writeDriftReport(stateDir, report);
  const text = runDriftCommand([], deps);
  assert.equal(text.exitCode, 1);
  assert.match(text.stdout, /drifted \(observed/);
  assert.match(text.stdout, /image: drifted \(expected sha256:a+; actual sha256:other\)/);
  assert.match(text.stdout, /hardening: drifted \(expected conforming; actual failed: privileged\)/);
  assert.match(text.stdout, /toolchains: ok/);
  const json = runDriftCommand(["--json"], deps);
  assert.equal(json.exitCode, 1);
  assert.deepEqual(JSON.parse(json.stdout), report);
});

void test("an unreadable or edited report exits 1 and never passes", () => {
  const { deps, stateDir, session } = world();
  mkdirSync(driftDirOf(stateDir), { recursive: true });
  writeFileSync(join(driftDirOf(stateDir), `${session}.json`), JSON.stringify({ ...driftReport({}, session), drifted: true }));
  const result = runDriftCommand(["--json"], deps);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: "unreadable", sessionId: session });
});

void test("FF-H-8: a clean report from a sentinel that has stopped is stale and exits 1, with the staleness on stderr and in the text", () => {
  const { deps, stateDir, session } = world(Date.parse(AT) + 4 * INTERVAL_MS);
  writeDriftReport(stateDir, driftReport({}, session));
  const result = runDriftCommand([], deps);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /stale/);
  assert.match(result.stdout, /note: the report is stale/);
  assert.equal(runDriftCommand(["--json"], deps).exitCode, 1, "the JSON form agrees");
});

void test("FF-H-8: the same clean report is current inside three intervals and exits 0", () => {
  const { deps, stateDir, session } = world(Date.parse(AT) + 2 * INTERVAL_MS);
  writeDriftReport(stateDir, driftReport({}, session));
  const result = runDriftCommand([], deps);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
});

void test("FF-H-9: a clean report forged without the daemon's key exits 1 as unverifiable", () => {
  const { deps, stateDir, session } = world();
  writeDriftReport(stateDir, driftReport({ imageDigest: "sha256:other" }, session));
  writeFileSync(join(driftDirOf(stateDir), `${session}.json`), `${JSON.stringify({ report: driftReport({}, session), signature: "f".repeat(128) })}\n`);
  const result = runDriftCommand(["--json"], deps);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: "unreadable", sessionId: session });
});

void test("--workspace selects that workspace's session, and the report of another session is not read", () => {
  const { deps, stateDir, session } = world();
  const other = join(stateDir, "..", "ws2");
  mkdirSync(other);
  writeDriftReport(stateDir, driftReport({ imageDigest: "sha256:other" }, session));
  const otherSession = selectionOf(other).sessionId;
  assert.notEqual(otherSession, session);
  const result = runDriftCommand(["--json", "--workspace", other], deps);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(JSON.parse(result.stdout), { status: "absent", sessionId: otherSession });
  writeDriftReport(stateDir, driftReport({}, otherSession));
  assert.equal(runDriftCommand(["--workspace", other], deps).exitCode, 0);
});

void test("a workspace that does not resolve exits 1 with the catalogue code", () => {
  const { deps } = world();
  const result = runDriftCommand(["--workspace", "/no/such/workspace/anywhere"], deps);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "POLICY_DENIED\n");
});

void test("FF-H-10: a dimension that could not be read this time is not clean: it exits 1 and says so, without calling the report drifted", () => {
  const { deps, stateDir, session } = world();
  writeDriftReport(stateDir, driftReport({ imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined, unobserved: true }, session));
  const text = runDriftCommand([], deps);
  assert.equal(text.exitCode, 1);
  assert.match(text.stdout, new RegExp(`session ${session} clean`), "no finding about the environment");
  assert.match(text.stdout, /image: unavailable \(could not be read this time/);
  assert.match(text.stdout, /policy: ok/);
  assert.equal(runDriftCommand(["--json"], deps).exitCode, 1);
});

void test("FF-C-2: the confinement phase in force is shown beside the report, and a record the audit chain does not anchor shows nothing", () => {
  const { deps, stateDir, session } = world();
  writeDriftReport(stateDir, driftReport({}, session));
  assert.equal(runDriftCommand([], deps).stdout.includes("egress phase"), false, "a session that persisted no phase shows none");
  egressPhaseStore(stateDir, session, "fetch").write({ phase: "fetch", sandboxPhase: "fetch" });
  assert.match(runDriftCommand([], deps).stdout, /egress phase: fetch \(0 switches; sandbox rendered from fetch\)/);
  const json = JSON.parse(runDriftCommand(["--json"], deps).stdout) as { egressPhase?: { status: string; phase: string; seq: number } };
  assert.ok(json.egressPhase !== undefined);
  assert.equal(json.egressPhase.status, "present");
  assert.equal(json.egressPhase.phase, "fetch");
  // A switch with no line in the audit chain is a record nobody can vouch for.
  egressPhaseStore(stateDir, session, "fetch").write({ phase: "install", sandboxPhase: "fetch" });
  assert.match(runDriftCommand([], deps).stdout, /egress phase: unreadable/);
  const forged = JSON.parse(runDriftCommand(["--json"], deps).stdout) as { egressPhase?: { status: string; phase?: string } };
  assert.ok(forged.egressPhase !== undefined);
  assert.equal(forged.egressPhase.status, "unreadable");
  assert.equal(forged.egressPhase.phase, undefined, "no phase is shown for it");
});
