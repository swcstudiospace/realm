import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCrewCommand } from "../../src/cli/crew.js";
import { handoffReceiptDigest, issueHandoffReceipt, type HandoffReceipt } from "../../src/core/crew-contract.js";
import { makeRealmError } from "../../src/core/errors.js";
import { CONTROL_TIMEOUT_MS, type ControlReply, type ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";

type CrewDeps = Parameters<typeof runCrewCommand>[1];

const CREW = "crew-0123456789ab";

interface Sent {
  readonly socketPath: string;
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

function deps(reply: ControlReply | Error, extra: Partial<CrewDeps> = {}): { readonly deps: CrewDeps; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    deps: {
      socketPath: "/run/realm.sock",
      timeoutMs: undefined,
      send: (socketPath, request, timeoutMs) => {
        sent.push({ socketPath, request, timeoutMs });
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
      ...extra,
    },
  };
}

function receipt(): HandoffReceipt {
  return issueHandoffReceipt({
    crewId: CREW,
    handoffId: "hnd-0123456789ab",
    fromSessionId: "p0000000000aa",
    fromRole: "plan",
    toSessionId: "p0000000000bb",
    toRole: "build",
    snapshotCheckpointId: "bnd-0123456789abcdef01234567",
    snapshotNodeId: "n-1",
    snapshotDigest: "d".repeat(64),
    fromToken: 1,
    toToken: 2,
    issuedAt: "2026-12-01T00:00:00.000Z",
  });
}

function fileOf(content: unknown): Partial<CrewDeps> {
  return { readReceiptFile: () => JSON.stringify(content) };
}

function reasonOf(stdout: string): string {
  return (JSON.parse(stdout) as { reason: string }).reason;
}

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-cli-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test("E13: crew sends the crew control request with no selection and prints the daemon's reply as one JSON line", async () => {
  const cases: readonly (readonly [readonly string[], Record<string, unknown>])[] = [
    [["create", "--member", "plan=/work/a", "--member", "build=/work/b"], { op: "create", members: [{ role: "plan", workspaceRoot: "/work/a" }, { role: "build", workspaceRoot: "/work/b" }] }],
    [["status"], { op: "status" }],
    [["status", "--crew", CREW], { op: "status", crewId: CREW }],
    [["handoff", "--token", "7", "--crew", CREW], { op: "handoff", crewId: CREW, token: 7 }],
    [["dissolve", "--crew", CREW], { op: "dissolve", crewId: CREW }],
  ];
  for (const [words, params] of cases) {
    const d = deps({ id: 1, result: { op: params["op"], ok: true } });
    const result = await runCrewCommand(words, d.deps);
    assert.equal(result.exitCode, 0, words.join(" "));
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { op: params["op"], ok: true });
    assert.equal(result.stdout.endsWith("\n"), true);
    assert.deepEqual(d.sent.map((entry) => entry.request), [{ id: 1, method: "crew", params }]);
    assert.equal(d.sent[0]?.timeoutMs, CONTROL_TIMEOUT_MS.crew);
  }
});

void test("E13: crew refuses a malformed command line with usage and exit 2, sending nothing", async () => {
  const d = deps({ id: 1, result: {} });
  for (const words of [
    [],
    ["teleport"],
    ["create"],
    ["create", "--member"],
    ["create", "--member", "plan"],
    ["create", "--member", "=/work/a"],
    ["create", "--member", "plan=relative"],
    ["create", "--member", "bad role=/work/a"],
    ["create", "--crew", CREW],
    ["status", "--crew", "nope"],
    ["status", "--crew", CREW, "--crew", CREW],
    ["status", "--token", "1"],
    ["handoff", "--crew", CREW],
    ["handoff", "--token", "7"],
    ["handoff", "--crew", CREW, "--token", "0"],
    ["handoff", "--crew", CREW, "--token", "-3"],
    ["handoff", "--crew", CREW, "--token", "x"],
    ["dissolve"],
    ["dissolve", "--crew", CREW, "--token", "1"],
    ["verify"],
    ["verify", "--crew", CREW],
    ["verify", "receipt.json", "--crew", "nope"],
    ["verify", "receipt.json", "--handoff", "hnd-1"],
    ["verify", "receipt.json", "--bogus", "1"],
  ]) {
    const result = await runCrewCommand(words, d.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm crew create --member <role>=<absolute workspace path> /);
    assert.equal(result.stderr.endsWith("\n"), true);
  }
  assert.equal(d.sent.length, 0);
});

void test("E13: a daemon refusal exits 1 with its catalogue code on stdout; a missing daemon is REALM_NOT_ACTIVE", async () => {
  const refused = await runCrewCommand(["handoff", "--crew", CREW, "--token", "2"], deps({ id: 1, error: { code: "CREW_HANDOFF_ROLLED_BACK", causeCode: "LEASE_STORE_FAILED" } }).deps);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stdout, "CREW_HANDOFF_ROLLED_BACK\n");
  assert.match(refused.stderr, /^realm crew: /);
  const down = await runCrewCommand(["status"], deps(new DaemonAbsentError()).deps);
  assert.equal(down.stdout, "REALM_NOT_ACTIVE\n");
  const typed = await runCrewCommand(["status"], deps(makeRealmError("TOOL_TIMEOUT")).deps);
  assert.equal(typed.stdout, "TOOL_TIMEOUT\n");
  const other = await runCrewCommand(["status"], deps(new Error("boom")).deps);
  assert.equal(other.stdout, "SCHEMA_INVALID\n");
});

void test("E13: verify accepts a genuine receipt, and prints the recomputed digest", async () => {
  const genuine = receipt();
  const result = await runCrewCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, fileOf(genuine)).deps);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { accepted: true, contractId: "realm-loop-crew", contractVersion: "1.0", reason: "accepted", recomputedDigest: genuine.digest });
  const named = await runCrewCommand(["verify", "receipt.json", "--crew", CREW, "--handoff", genuine.handoffId], deps({ id: 1, result: {} }, fileOf(genuine)).deps);
  assert.equal(named.exitCode, 0);
});

void test("E13: verify refuses a tampered receipt, a receipt of another crew or handoff and a malformed file, each with exit 1", async () => {
  const genuine = receipt();
  const tampered = { ...genuine, toToken: 9 };
  const mismatch = await runCrewCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, fileOf(tampered)).deps);
  assert.equal(mismatch.exitCode, 1);
  assert.equal(reasonOf(mismatch.stdout), "digest-mismatch");
  assert.equal((JSON.parse(mismatch.stdout) as { recomputedDigest: string }).recomputedDigest, handoffReceiptDigest(tampered));
  assert.equal(reasonOf((await runCrewCommand(["verify", "receipt.json", "--crew", "crew-aaaaaaaaaaaa"], deps({ id: 1, result: {} }, fileOf(genuine)).deps)).stdout), "crew-mismatch");
  assert.equal(reasonOf((await runCrewCommand(["verify", "receipt.json", "--handoff", "hnd-aaaaaaaaaaaa"], deps({ id: 1, result: {} }, fileOf(genuine)).deps)).stdout), "handoff-mismatch");
  const malformed = await runCrewCommand(["verify", "receipt.json"], deps({ id: 1, result: {} }, { readReceiptFile: () => "not json" }).deps);
  assert.equal(malformed.exitCode, 1);
  assert.deepEqual(JSON.parse(malformed.stdout), { accepted: false, contractId: "realm-loop-crew", contractVersion: "1.0", reason: "malformed" });
});

void test("E13: verify reads the named file, and an unreadable file is a usage-class failure that sends nothing", (t) => {
  const dir = scratch(t);
  const path = join(dir, "handoff.json");
  writeFileSync(path, JSON.stringify(receipt()));
  const d = deps({ id: 1, result: {} });
  return runCrewCommand(["verify", path], d.deps).then(async (fromDisk) => {
    assert.equal(fromDisk.exitCode, 0, fromDisk.stderr);
    const absent = await runCrewCommand(["verify", join(dir, "absent.json")], d.deps);
    assert.equal(absent.exitCode, 2);
    assert.match(absent.stderr, /could not be read/);
    assert.equal(d.sent.length, 0, "verify is offline");
  });
});
