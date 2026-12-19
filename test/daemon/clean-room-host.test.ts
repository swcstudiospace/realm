// The daemon's clean-room host (Realm 20, E14): the narrowed room policy, the audit pair, the sandbox session id derived from
// the staged copy, the cap shared with bound sessions, and the guarantee that the bound workspace is never modified. The real
// staging, ledger and audit file run over fake session seams.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate, type Policy } from "../../src/contract/validate.js";
import { verifyCleanRoomReceipt } from "../../src/core/clean-room-receipt.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { bindRoot, type PinnedRoot } from "../../src/fs/root.js";
import { nullLogger } from "../../src/observe/logger.js";
import { scanTree } from "../../src/session/checkpoint.js";
import { CLEAN_ROOM_STAGE_DIR } from "../../src/session/workspace-scan-rules.js";
import { checkpointDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { AdmissionLedger } from "../../src/daemon/admission.js";
import { phaseEgressFor } from "../../src/runtime/egress-contract.js";
import { runVerifyClean, type CleanRoomHostDeps } from "../../src/daemon/clean-room-host.js";

type CleanRoomSeams = CleanRoomHostDeps["seams"];
import { dir, file, tar } from "../support/tar-fixture.js";
import { treeDigest } from "../support/tree-digest.js";

interface Rig {
  readonly root: string;
  readonly stateDir: string;
  readonly workspace: string;
  readonly workspaceSessionId: string;
  readonly deps: CleanRoomHostDeps;
  readonly admitted: Array<{ readonly sessionId: string; readonly dir: string; readonly policy: Policy; readonly stagedFiles: string[] }>;
  readonly destroyed: string[];
  readonly ledger: AdmissionLedger;
  readonly occupied: string[];
  // What the fake command does inside the room, given the staged directory.
  readonly command: { run: (stagedDir: string) => { exitCode: number; stdout: string } };
  readonly failures: { destroy: boolean };
  // What the fake handle reports about the room it built (the daemon reads it from the room's handle).
  readonly applied: { phaseEgress: boolean; brokered: boolean };
  // The workspaces the daemon's registry holds live.
  readonly live: PinnedRoot[];
}

const COMMIT = "9".repeat(40);
const ACTIVE: StateSnapshot = { state: "active", reason: "ok", lastTransitionAt: "2026-12-19T00:00:00.000Z", contractVersion: "1.0" };

async function rig(t: TestContext, maxSessions = 3): Promise<Rig> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-room-host-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "projects");
  const workspace = join(workspaceRoot, "app");
  mkdirSync(stateDir);
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "index.ts"), "export const live = true;\n");
  const workspaceSessionId = sessionIdOfWorkspace(workspace);
  // A checkpoint of the workspace's earlier state.
  const cpDir = checkpointDirOf(stateDir, workspaceSessionId, "cp1");
  mkdirSync(join(cpDir, "tree", "src"), { recursive: true });
  writeFileSync(join(cpDir, "tree", "src", "index.ts"), "export const checkpointed = true;\n");
  writeFileSync(join(cpDir, "manifest.json"), `${JSON.stringify({ schema: 1, entries: (await scanTree(join(cpDir, "tree"))).entries })}\n`);

  const parsed = validate("policy", {
    shellEnabled: true,
    credentialAllow: ["/some/credential"],
    egressAllow: [{ host: "registry.npmjs.org", port: 443 }],
    gitCredentials: { enabled: true, hosts: ["github.com"], repos: ["acme/widgets"] },
    sessionRefresh: "on",
    workspaceRoots: ["/elsewhere"],
    warmPool: { size: 4, maxAgeMs: 9000 },
    capabilityTokens: { ttlSeconds: 120 },
  });
  assert.ok(parsed.ok);
  const occupied: string[] = [];
  const ledger = new AdmissionLedger({ maxSessions, recordedIds: () => occupied });
  const admitted: Rig["admitted"] = [];
  const destroyed: string[] = [];
  const command: Rig["command"] = { run: () => ({ exitCode: 0, stdout: "verified\n" }) };
  const failures = { destroy: false };
  const applied = { phaseEgress: false, brokered: false };
  const live: PinnedRoot[] = [];
  const seams: CleanRoomSeams = {
    reserve: (sessionId) => {
      ledger.reserve(sessionId);
    },
    release: (sessionId) => {
      ledger.release(sessionId);
    },
    admit: (sessionId, pinned: PinnedRoot, policy) => {
      admitted.push({ sessionId, dir: pinned.realPath, policy, stagedFiles: readdirSync(pinned.realPath) });
      return Promise.resolve(ACTIVE);
    },
    observe: () => ({ phaseEgress: applied.phaseEgress, brokered: applied.brokered }),
    liveWorkspaces: () => live,
    exec: (sessionId): Promise<ToolOutcome> => {
      const entry = admitted.find((item) => item.sessionId === sessionId);
      if (entry === undefined) {
        return Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
      }
      const result = command.run(entry.dir);
      return Promise.resolve({ outcome: "done", tool: "exec", value: { exitCode: result.exitCode, stdout: result.stdout, stderr: "" } });
    },
    destroy: (sessionId) => {
      destroyed.push(sessionId);
      if (failures.destroy) {
        ledger.markUnproven(sessionId);
        return Promise.reject(new RealmError("OPENSHELL_START_FAILED"));
      }
      ledger.release(sessionId);
      return Promise.resolve();
    },
  };
  const deps: CleanRoomHostDeps = {
    stateDir,
    policy: parsed.value,
    ceiling: bindRoot(workspaceRoot),
    workspace: bindRoot(workspace),
    workspaceSessionId,
    archive: () => Promise.resolve(tar(dir("lib"), file("lib/from-ref.js", "ref content\n"))),
    resolve: () => Promise.resolve(COMMIT),
    clock: () => new Date("2026-12-19T10:00:00.000Z"),
    monotonicMs: (() => {
      let value = 0;
      return () => {
        value += 100;
        return value;
      };
    })(),
    logger: nullLogger,
    seams,
  };
  return { root, stateDir, workspace, workspaceSessionId, deps, admitted, destroyed, ledger, occupied, command, failures, applied, live };
}

function frame(source: unknown, argv: readonly string[] = ["npm", "test"], extra: Record<string, unknown> = {}): unknown {
  return { selection: { workspaceRoot: "/ignored", sessionId: "ignored" }, source, argv, ...extra };
}

function auditLines(stateDir: string, sessionId: string): Array<Record<string, unknown>> {
  return readFileSync(join(stateDir, "audit", `${sessionId}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function refusedWith(code: ErrorCode): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("E14: the room is opened under a policy with no egress, no git credentials, no credential allowlist, no shell form and no warm pool, and the daemon's own policy is not changed", async (t) => {
  const r = await rig(t);
  await runVerifyClean(r.deps, frame({ kind: "ref", ref: "main" }));
  const room = r.admitted[0]?.policy;
  assert.ok(room !== undefined);
  assert.deepEqual(room.egressAllow, []);
  assert.deepEqual(room.credentialAllow, []);
  assert.deepEqual(room.workspaceRoots, []);
  assert.equal(room.shellEnabled, false);
  assert.equal(room.sessionRefresh, "off");
  assert.deepEqual(room.gitCredentials, { enabled: false, source: "git-helper", hosts: [], repos: [], ttlSeconds: 300 });
  assert.deepEqual(room.warmPool, { size: 0, maxAgeMs: 9000 });
  assert.equal(room.capabilityTokens?.ttlSeconds, 120, "what is not about isolation is kept");
  // The daemon's policy, which bound sessions keep using, is untouched.
  assert.equal(r.deps.policy.egressAllow.length, 1);
  assert.equal(r.deps.policy.gitCredentials?.enabled, true);
  assert.equal(r.deps.policy.shellEnabled, true);
  assert.equal(r.deps.policy.warmPool?.size, 4);
});

void test("FF-K-1: a confinement overlay and declared brokers do not reach the room: no phase egress contract is built for it", async (t) => {
  const r = await rig(t);
  const overlaid: Policy = {
    ...r.deps.policy,
    confinement: {
      overlayPath: "/overlay.json",
      resolved: { initial: "build", phases: [{ id: "build", justification: "install", egress: [{ host: "github.com", port: 443 }] }], edges: [] },
    },
    brokers: [{ id: "npm", kind: "file-token", tokenFile: "/token", hosts: ["registry.npmjs.org"], paths: ["/"] }],
  };
  assert.ok(phaseEgressFor(overlaid, "daemon-session", r.stateDir) !== undefined, "the daemon's own session gets the phase contracts");
  await runVerifyClean({ ...r.deps, policy: overlaid }, frame({ kind: "ref", ref: "main" }));
  const room = r.admitted[0]?.policy;
  assert.ok(room !== undefined);
  assert.equal(room.confinement, undefined);
  assert.equal(room.brokers, undefined);
  assert.equal(phaseEgressFor(room, "room-session", r.stateDir), undefined, "without a contract the room's egress is its empty egressAllow");
  assert.equal(room.egressAllow.length, 0);
  assert.ok(overlaid.confinement !== undefined && overlaid.brokers !== undefined, "the daemon's policy is untouched");
});

void test("E14: a checkpoint room runs the command on the copy under the narrowed policy, returns a verifiable receipt, tears down, and leaves the workspace byte-identical", async (t) => {
  const r = await rig(t);
  r.command.run = (stagedDir) => {
    // The command sees the checkpoint, not the live file, and its writes land in the copy.
    assert.equal(readFileSync(join(stagedDir, "src", "index.ts"), "utf8"), "export const checkpointed = true;\n");
    writeFileSync(join(stagedDir, "src", "index.ts"), "mutated inside the room\n");
    writeFileSync(join(stagedDir, "new-file"), "x");
    return { exitCode: 0, stdout: "verified\n" };
  };
  const before = treeDigest(r.workspace);
  const receipt = await runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" }));
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  assert.equal(receipt.outcome, "exited");
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.source.kind, "checkpoint");
  assert.equal(receipt.workspaceSessionId, r.workspaceSessionId);
  assert.deepEqual(receipt.isolation, { egress: "denied", gitCredentials: "off", hostSecrets: "none" });
  assert.equal(treeDigest(r.workspace), before, "the bound workspace is byte-identical");
  assert.equal(readFileSync(join(r.workspace, "src", "index.ts"), "utf8"), "export const live = true;\n");
  assert.equal(existsSync(join(r.workspace, CLEAN_ROOM_STAGE_DIR)), false);

  assert.equal(r.admitted.length, 1);
  const room = r.admitted[0];
  assert.ok(room !== undefined);
  assert.deepEqual(room.policy.egressAllow, []);
  assert.equal(room.policy.gitCredentials?.enabled, false);
  assert.deepEqual(room.policy.credentialAllow, []);
  assert.equal(room.dir.startsWith(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)), true);
  assert.equal(room.sessionId, sessionIdOfWorkspace(room.dir), "the room's sandbox id derives from its staged path");
  assert.deepEqual(room.stagedFiles, ["src"]);
  assert.deepEqual(r.destroyed, [room.sessionId]);
  assert.equal(existsSync(room.dir), false, "the copy is removed");
  assert.equal(r.ledger.committedCount(), 0, "the cap slot is released");
});

void test("E14: a git ref room is built from the archive, a failing command still returns its receipt, and the copy is gone afterwards", async (t) => {
  const r = await rig(t);
  r.command.run = (stagedDir) => {
    assert.equal(readFileSync(join(stagedDir, "lib", "from-ref.js"), "utf8"), "ref content\n");
    return { exitCode: 7, stdout: "failing\n" };
  };
  const receipt = await runVerifyClean(r.deps, frame({ kind: "ref", ref: "main" }, ["make", "check"], { timeoutMs: 5000 }));
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  assert.equal(receipt.exitCode, 7);
  assert.equal(r.destroyed.length, 1);
  assert.equal(readdirSync(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)).length, 0);
});

void test("E14: the audit file of the bound workspace gets one admission line and one result line carrying the receipt digest", async (t) => {
  const r = await rig(t);
  const receipt = await runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" }));
  const lines = auditLines(r.stateDir, r.workspaceSessionId);
  assert.deepEqual(
    lines.map((line) => [line["tool"], line["phase"], line["outcome"]]),
    [
      ["verify.clean", "admission", "ok"],
      ["verify.clean", "result", "ok"],
    ],
  );
  assert.equal(lines[0]?.["correlationId"], lines[1]?.["correlationId"]);
  assert.equal(lines[1]?.["sha256"], receipt.digest);
  const text = JSON.stringify(lines);
  assert.ok(!text.includes("npm"), "the command text is not in the audit file");
});

void test("FF-R-8: a finished room is emitted as realm.cleanroom.completed under the workspace's session, joined to the audit pair, and a failed room carries its code", async (t) => {
  const r = await rig(t, 2);
  const emitted: { readonly name: string; readonly sessionId: string; readonly correlationId?: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];
  const deps: CleanRoomHostDeps = {
    ...r.deps,
    events: {
      emit: (input) => {
        emitted.push(input);
      },
    },
  };
  const receipt = await runVerifyClean(deps, frame({ kind: "checkpoint", id: "cp1" }));
  const lines = auditLines(r.stateDir, r.workspaceSessionId);
  assert.equal(emitted.length, 1);
  const [completed] = emitted;
  assert.ok(completed !== undefined);
  assert.equal(completed.name, "realm.cleanroom.completed");
  assert.equal(completed.sessionId, r.workspaceSessionId, "the one-shot room id is not an event scope");
  assert.equal(completed.correlationId, lines[0]?.["correlationId"]);
  assert.equal(completed.payload["outcome"], "exited");
  assert.equal(completed.payload["roomId"], receipt.roomId);
  assert.equal(completed.payload["receiptDigest"], receipt.digest);
  assert.ok(!JSON.stringify(emitted).includes("npm"), "the command text is not in the event");
  r.failures.destroy = true;
  await assert.rejects(runVerifyClean(deps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("CLEANUP_FAILED"));
  const failed = emitted[1];
  assert.ok(failed !== undefined);
  assert.equal(failed.payload["outcome"], "failed");
  assert.equal(failed.payload["code"], "CLEANUP_FAILED");
});

void test("E14: a full cap refuses the room with the capacity error; nothing is staged or opened and the result line carries the code", async (t) => {
  const r = await rig(t, 2);
  r.occupied.push("pbound1", "pbound2");
  await assert.rejects(runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("POLICY_DENIED"));
  assert.equal(r.admitted.length, 0);
  assert.equal(existsSync(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)), false, "no copy was made for a room that has no slot");
  const lines = auditLines(r.stateDir, r.workspaceSessionId);
  assert.equal(lines.at(-1)?.["outcome"], "POLICY_DENIED");
});

void test("E14: a warm slot is evicted before a room is refused: the room takes the slot", async (t) => {
  const r = await rig(t, 2);
  r.occupied.push("pbound1", "w00000000000a");
  const evicting = new AdmissionLedger({
    maxSessions: 2,
    recordedIds: () => r.occupied,
    evictWarm: () => {
      const index = r.occupied.findIndex((id) => id.startsWith("w"));
      if (index === -1) {
        return false;
      }
      r.occupied.splice(index, 1);
      return true;
    },
  });
  const seams: CleanRoomSeams = { ...r.deps.seams, reserve: (sessionId) => { evicting.reserve(sessionId); }, release: (sessionId) => { evicting.release(sessionId); } };
  const receipt = await runVerifyClean({ ...r.deps, seams }, frame({ kind: "ref", ref: "main" }));
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  assert.deepEqual(r.occupied, ["pbound1"], "the warm slot was evicted");
});

void test("E14: a room whose teardown fails issues no receipt, still removes the copy, and keeps its cap slot as unproven", async (t) => {
  const r = await rig(t, 2);
  r.failures.destroy = true;
  await assert.rejects(runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("CLEANUP_FAILED"));
  assert.equal(r.ledger.committedCount(), 1, "the unproven slot stays held");
  assert.equal(readdirSync(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)).length, 0);
  assert.equal(auditLines(r.stateDir, r.workspaceSessionId).at(-1)?.["outcome"], "CLEANUP_FAILED");
});

void test("E14: a bound workspace that is the workspace root is refused: the copy would be written into it", async (t) => {
  const r = await rig(t);
  const rootDeps: CleanRoomHostDeps = { ...r.deps, ceiling: bindRoot(r.workspace) };
  await assert.rejects(runVerifyClean(rootDeps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("POLICY_DENIED"));
  assert.equal(existsSync(join(r.workspace, CLEAN_ROOM_STAGE_DIR)), false);
  assert.equal(r.admitted.length, 0);
  assert.equal(r.ledger.committedCount(), 0, "the reservation is released");
});

void test("E14: a malformed frame is refused before anything is audited or built", async (t) => {
  const r = await rig(t);
  const bad: readonly unknown[] = [
    null,
    "frame",
    { selection: {}, source: { kind: "ref", ref: "--x" }, argv: ["a"] },
    { selection: {}, source: { kind: "ref", ref: "main" }, argv: [1] },
    { selection: {}, source: { kind: "ref", ref: "main" }, argv: [] },
    { selection: {}, source: { kind: "ref", ref: "main" }, argv: ["a"], timeoutMs: "5" },
    { selection: {}, argv: ["a"] },
  ];
  for (const params of bad) {
    await assert.rejects(runVerifyClean(r.deps, params), refusedWith("SCHEMA_INVALID"), JSON.stringify(params));
  }
  assert.equal(existsSync(join(r.stateDir, "audit")), false);
  assert.equal(r.admitted.length, 0);
});

void test("FF-K-2: a room whose handle reports a phase egress contract or a live broker is refused before the command runs, and the receipt isolation is derived", async (t) => {
  for (const breach of [{ phaseEgress: true, brokered: false }, { phaseEgress: false, brokered: true }]) {
    const r = await rig(t);
    Object.assign(r.applied, breach);
    let ran = false;
    r.command.run = () => {
      ran = true;
      return { exitCode: 0, stdout: "" };
    };
    await assert.rejects(runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("POLICY_DENIED"), JSON.stringify(breach));
    assert.equal(ran, false, "the command never ran in a room that was not isolated");
    assert.equal(r.destroyed.length, 1, "the sandbox that was created is torn down");
    assert.equal(readdirSync(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)).length, 0);
    assert.equal(auditLines(r.stateDir, r.workspaceSessionId).at(-1)?.["outcome"], "POLICY_DENIED");
  }
});

void test("FF-K-4: a ref receipt names the commit the ref resolved to, and a gate refuses a checkpoint", async (t) => {
  const r = await rig(t);
  const receipt = await runVerifyClean(r.deps, frame({ kind: "ref", ref: "main" }, ["make"], { gate: true }));
  assert.equal(receipt.source.kind, "ref");
  assert.equal(receipt.source.commit, COMMIT);
  assert.equal(receipt.gate, true);
  await assert.rejects(runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" }, ["make"], { gate: true })), refusedWith("POLICY_DENIED"));
  assert.equal(r.admitted.length, 1, "the refused gate built nothing");
});

void test("FF-K-4: a contaminated builder tree passes from the checkpoint and fails from the commit, and the comparison catches it", async (t) => {
  const r = await rig(t);
  // The builder left a file that is not in the commit (untracked): the command passes wherever the file exists.
  mkdirSync(join(checkpointDirOf(r.stateDir, r.workspaceSessionId, "cp1"), "tree", "gen"), { recursive: true });
  writeFileSync(join(checkpointDirOf(r.stateDir, r.workspaceSessionId, "cp1"), "tree", "gen", "needed.js"), "untracked builder output\n");
  const manifest = join(checkpointDirOf(r.stateDir, r.workspaceSessionId, "cp1"), "manifest.json");
  writeFileSync(manifest, `${JSON.stringify({ schema: 1, entries: (await scanTree(join(checkpointDirOf(r.stateDir, r.workspaceSessionId, "cp1"), "tree"))).entries })}\n`);
  r.command.run = (stagedDir) => ({ exitCode: existsSync(join(stagedDir, "gen", "needed.js")) ? 0 : 1, stdout: "" });
  const builder = { builder: { exitCode: 0 } };
  const fromCheckpoint = await runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" }, ["node", "check"], builder));
  assert.equal(fromCheckpoint.exitCode, 0, "a checkpoint carries the contamination in");
  assert.equal(fromCheckpoint.comparison?.matches, true);
  const fromCommit = await runVerifyClean(r.deps, frame({ kind: "ref", ref: "main" }, ["node", "check"], { ...builder, gate: true }));
  assert.equal(fromCommit.exitCode, 1, "the commit does not track the file");
  assert.equal(fromCommit.comparison?.matches, false);
  assert.equal(fromCommit.comparison.exitCodeMatches, false);
});

void test("FF-K-4: a malformed gate or builder member is refused before anything is audited or built", async (t) => {
  const r = await rig(t);
  const bad: readonly Record<string, unknown>[] = [
    { gate: "yes" },
    { builder: "ok" },
    { builder: {} },
    { builder: { exitCode: "0" } },
    { builder: { exitCode: 0, extra: 1 } },
    { builder: { exitCode: 0, outputDigest: 5 } },
  ];
  for (const extra of bad) {
    await assert.rejects(runVerifyClean(r.deps, frame({ kind: "ref", ref: "main" }, ["true"], extra)), refusedWith("SCHEMA_INVALID"), JSON.stringify(extra));
  }
  assert.equal(existsSync(join(r.stateDir, "audit")), false);
  assert.equal(r.admitted.length, 0);
});

void test("FF-K-7: a live session whose workspace is the workspace root refuses the room before anything is built", async (t) => {
  const r = await rig(t);
  r.live.push(bindRoot(join(r.root, "projects")));
  await assert.rejects(runVerifyClean(r.deps, frame({ kind: "checkpoint", id: "cp1" })), refusedWith("POLICY_DENIED"));
  assert.equal(r.admitted.length, 0);
  assert.equal(existsSync(join(r.root, "projects", CLEAN_ROOM_STAGE_DIR)), false);
  assert.equal(r.ledger.committedCount(), 0, "the reservation is released");
});
