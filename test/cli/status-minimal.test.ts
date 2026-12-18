// `realm status --minimal` privacy contract (Phase 93, V14-TEE) plus the v3
// anchor-memo privacy scan. The minimal view is the external two-state surface:
// stdout is exactly one JSON line with exactly one key, `state`, and no path,
// session id, reason or count ever crosses it. The default status reply is
// unchanged. Memo assertions reuse the Phase 92 anchor builders: an encoded v3
// memo (and an inclusion proof over it) must contain no sessionId, graphId,
// path or line-content substring.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliDeps } from "../../src/cli/main.js";
import { RealmError } from "../../src/core/errors.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import type { ControlReply } from "../../src/daemon/channel.js";
import type { EnvironmentLike } from "../../src/session/paths.js";
import { buildAnchorRecord, buildMerkleInclusionProof, encodeMemo } from "../../src/audit/anchor.js";

const WORKSPACE = realpathSync(mkdtempSync(join(tmpdir(), "realm-status-minimal-ws-")));
const CONFIG_HOME = mkdtempSync(join(tmpdir(), "realm-status-minimal-config-"));
mkdirSync(join(CONFIG_HOME, "realm"));
writeFileSync(
  join(CONFIG_HOME, "realm", "config.json"),
  JSON.stringify({
    image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
    stateDir: join(CONFIG_HOME, "state"),
    workspaceRoot: "/srv/realm-ws",
  }),
);
after(() => {
  rmSync(WORKSPACE, { recursive: true, force: true });
  rmSync(CONFIG_HOME, { recursive: true, force: true });
});

const ENV: EnvironmentLike = { PATH: "/usr/bin", HOME: "/root", XDG_CONFIG_HOME: CONFIG_HOME };
const SESSION_ID = "p0123456789ab";
const AT = "2026-10-23T12:00:00.000Z";

// A full daemon status reply, deliberately carrying every field the minimal
// view must strip: boundRoot, sessionId, notice and a usage line.
function statusResult(state: string): Record<string, unknown> {
  return {
    snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason: "internal-reason-text", lastTransitionAt: AT },
    display: {
      label: state === "active" ? "realm active" : "realm disconnected",
      reason: "internal-reason-text",
      lastTransitionAt: AT,
    },
    mode: "fail-closed",
    boundRoot: WORKSPACE,
    sessionId: SESSION_ID,
    notice: "startup notice text",
    usage: { sessions: 3 },
  };
}
function depsFor(send: NonNullable<CliDeps["send"]>): CliDeps {
  return { env: ENV, timeoutMs: 500, send };
}

function assertMinimal(result: { exitCode: number; stdout: string; stderr: string }, state: string): void {
  assert.equal(result.stdout, `{"state":"${state}"}\n`);
  const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["state"]);
  assert.equal(parsed["state"], state);
  for (const leak of [SESSION_ID, WORKSPACE, "boundRoot", "sessionId", "internal-reason-text", "startup notice"]) {
    assert.ok(!result.stdout.includes(leak), `minimal stdout leaks ${leak}`);
  }
}

void test("status --minimal on an active realm prints exactly the running line", async () => {
  const send: CliDeps["send"] = (_socketPath, request) =>
    Promise.resolve({ id: request.id, result: statusResult("active") } satisfies ControlReply);
  const result = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assertMinimal(result, "running");
});

void test("status --minimal accepts --minimal before --workspace", async () => {
  const send: CliDeps["send"] = (_socketPath, request) =>
    Promise.resolve({ id: request.id, result: statusResult("active") } satisfies ControlReply);
  const result = await runCli(["status", "--minimal", "--workspace", WORKSPACE], depsFor(send));
  assert.equal(result.exitCode, 0);
  assertMinimal(result, "running");
});

void test("status --minimal maps every non-active state to not-running", async () => {
  for (const state of ["unbound", "connecting", "stopping", "error"]) {
    const send: CliDeps["send"] = (_socketPath, request) =>
      Promise.resolve({ id: request.id, result: statusResult(state) } satisfies ControlReply);
    const result = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
    assert.equal(result.exitCode, 0, state);
    assert.equal(result.stderr, "", state);
    assertMinimal(result, "not-running");
  }
});

void test("status --minimal falls back to the display label and fails closed on unreadable replies", async () => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [{ display: { label: "realm active", reason: "", lastTransitionAt: AT } }, "running"],
    [{ display: { label: "realm disconnected", reason: "", lastTransitionAt: AT } }, "not-running"],
    [{}, "not-running"],
    [{ snapshot: { state: "some-future-state" } }, "not-running"],
    ["active", "not-running"],
  ];
  for (const [result, expected] of cases) {
    const send: CliDeps["send"] = (_socketPath, request) =>
      Promise.resolve({ id: request.id, result } satisfies ControlReply);
    const cli = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
    assert.equal(cli.exitCode, 0);
    assertMinimal(cli, expected);
  }
});

void test("status --minimal with no daemon prints not-running and no diagnostic on stderr", async () => {
  const send: CliDeps["send"] = () => Promise.reject(new RealmError("REALM_NOT_ACTIVE"));
  const result = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assertMinimal(result, "not-running");
});

void test("status --minimal on a daemon error reply exits 1 with the minimal line on stdout", async () => {
  const send: CliDeps["send"] = (_socketPath, request): Promise<ControlReply> =>
    Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } });
  const result = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
  assert.equal(result.exitCode, 1);
  assertMinimal(result, "not-running");
  assert.ok(!result.stderr.includes(SESSION_ID), "stderr leaks no session id");
  assert.ok(!result.stderr.includes(WORKSPACE), "stderr leaks no path");
});

void test("status --minimal on a thrown non-absent failure exits 1 with the minimal line", async () => {
  const send: CliDeps["send"] = () => Promise.reject(new RealmError("PODMAN_MISSING"));
  const result = await runCli(["status", "--workspace", WORKSPACE, "--minimal"], depsFor(send));
  assert.equal(result.exitCode, 1);
  assertMinimal(result, "not-running");
});

void test("default status is unchanged: the full reply still prints with no --minimal", async () => {
  const send: CliDeps["send"] = (_socketPath, request) =>
    Promise.resolve({ id: request.id, result: statusResult("active") } satisfies ControlReply);
  const result = await runCli(["status", "--workspace", WORKSPACE], depsFor(send));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  const printed = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(printed["sessionId"], SESSION_ID);
  assert.equal(printed["boundRoot"], WORKSPACE);
});

void test("malformed status flags are usage errors, and --minimal is status-only", async () => {
  const send: CliDeps["send"] = (_socketPath, request) =>
    Promise.resolve({ id: request.id, result: statusResult("active") } satisfies ControlReply);
  for (const argv of [
    ["status", "--minimal", "--minimal"],
    ["status", "--workspace", WORKSPACE, "--workspace", WORKSPACE, "--minimal"],
    ["status", "--workspace"],
    ["status", "--bogus"],
    ["up", "--minimal"],
    ["down", "--minimal"],
    ["metrics", "--minimal"],
  ]) {
    const result = await runCli(argv, depsFor(send));
    assert.equal(result.exitCode, 2, argv.join(" "));
    assert.equal(result.stdout, "", argv.join(" "));
  }
});

// --- v3 memo privacy scan (Phase 92 builders, Phase 93 assertions) ---

const MEMO_SESSION = "11111111-2222-4333-8444-555555555555";
const MEMO_GRAPH = "graph-1_v2";
const MEMO_PSEUDONYM = "0123456789abcdef";
const MEMO_PATH = "/srv/secret-workspace/project";
const MEMO_CONTENT = "the-diary-of-the-secret-project";

void test("an encoded v3 memo contains no sessionId, graphId, path or content substring", () => {
  const encoder = new TextEncoder();
  const lines = [
    encoder.encode(`session ${MEMO_SESSION} at ${MEMO_PATH}/notes.md`),
    encoder.encode(`graph ${MEMO_GRAPH} wrote ${MEMO_CONTENT}`),
    encoder.encode("alpha"),
  ];
  const record = buildAnchorRecord({
    sessionId: MEMO_SESSION,
    lines,
    createdAt: new Date(AT),
    graphId: MEMO_GRAPH,
    pseudonym: MEMO_PSEUDONYM,
  });
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "lineCount", "pseudonym", "rootSha256", "version"]);
  const memo = encodeMemo(record);
  for (const leak of [MEMO_SESSION, MEMO_GRAPH, MEMO_PATH, "secret-workspace", "notes.md", MEMO_CONTENT, "sessionId", "graphId"]) {
    assert.ok(!memo.includes(leak), `v3 memo leaks ${leak}`);
  }
  assert.deepEqual(Object.keys(JSON.parse(memo) as Record<string, unknown>), [
    "version",
    "pseudonym",
    "lineCount",
    "rootSha256",
    "createdAt",
  ]);
});

void test("a Merkle inclusion proof over sensitive lines reveals hashes only", () => {
  const encoder = new TextEncoder();
  const lines = [
    encoder.encode(`at ${MEMO_PATH} session ${MEMO_SESSION}`),
    encoder.encode(MEMO_CONTENT),
    encoder.encode("alpha"),
  ];
  const proof = buildMerkleInclusionProof(lines, 2);
  const encoded = JSON.stringify(proof);
  for (const leak of [MEMO_SESSION, MEMO_PATH, "secret-workspace", MEMO_CONTENT]) {
    assert.ok(!encoded.includes(leak), `inclusion proof leaks ${leak}`);
  }
});
