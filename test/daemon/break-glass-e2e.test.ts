// Break-glass and the confinement proof through a real daemon over a real Unix socket (Realm 20, E16 and E20), with the existing
// fakes behind it: a request widens nothing, only the owner's approve does, a frame that carries a token cannot approve, the
// proof lists the live grant, a revoke takes it out, and the policy file's bytes never change. No Podman, OpenShell or network.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyConfinementProof } from "../../src/core/confinement-proof.js";
import { sendRequest, type ControlReply } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";
import { startDaemon, type StartedDaemon } from "../../src/daemon/daemon.js";
import type { PodmanProbeResult } from "../../src/runtime/podman-probe.js";
import { FakeExecutionService } from "../support/fake-execution.js";
import { boundedWait } from "../support/timing.js";

const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;
const GITHUB = { host: "github.com", port: 443 };
const UID = 4242;

interface Fixture {
  readonly ws: string;
  readonly stateDir: string;
  readonly policyPath: string;
  readonly daemon: StartedDaemon;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-bg-e2e-")));
  const ws = join(base, "ws");
  const stateDir = join(base, "realm");
  mkdirSync(ws, { recursive: true });
  const policyPath = join(base, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      workspaceRoots: [ws],
      egressAllow: [GITHUB],
      breakGlass: { enabled: true, maxTtlSeconds: 600, ceiling: ["registry.npmjs.org:443"] },
    }),
  );
  const daemon = await startDaemon({
    runtimeInput: { image: IMAGE, stateDir, workspaceRoot: ws },
    policyPath,
    exec: new FakeExecutionService(),
    clock: () => new Date("2026-12-19T10:00:00.000Z"),
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    libpod: {
      info: () => Promise.resolve({ rootless: true, version: "5.0.0" }),
      listContainersByLabel: () => Promise.resolve([]),
      inspectContainer: () => Promise.resolve(null),
      stopContainer: () => Promise.resolve(),
      removeContainer: () => Promise.resolve(),
    },
    probe: () => Promise.resolve<PodmanProbeResult>({ ok: true, version: "5.0.0" }),
    breakGlassSeams: { uid: UID, timer: () => () => undefined },
  });
  t.after(async () => {
    try {
      await daemon.stop();
    } catch {
      // The daemon is already down.
    }
    await boundedWait(daemon.done, "daemon done", 15_000);
    rmSync(base, { recursive: true, force: true });
  });
  return { ws, stateDir, policyPath, daemon };
}

function send(f: Fixture, method: string, params: Record<string, unknown>): Promise<ControlReply> {
  return sendRequest(f.daemon.socketPath, { id: method, method, params: { selection: selectionOf(f.ws), ...params } }, { timeoutMs: 5000 });
}

function resultOf(reply: ControlReply): Record<string, unknown> {
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.ok(typeof reply.result === "object" && reply.result !== null);
  return reply.result as Record<string, unknown>;
}

void test("E20: request, approve, proof and revoke over the control socket, with the policy file untouched", async (t) => {
  const f = await fixture(t);
  const policyDigest = createHash("sha256").update(readFileSync(f.policyPath)).digest("hex");
  const session = selectionOf(f.ws).sessionId;

  const requested = resultOf(await send(f, "break-glass", { op: "request", grant: "registry.npmjs.org:443", reason: "lockfile", ttlSeconds: 300 }));
  assert.equal(requested["status"], "pending");
  const id = requested["id"];
  assert.equal(typeof id, "string");

  const before = resultOf(await send(f, "confinement-proof", {}));
  assert.equal(verifyConfinementProof(before).accepted, true);
  assert.deepEqual((before["breakGlass"] as { active: unknown[] }).active, [], "a request alone widens nothing");

  const approved = resultOf(await send(f, "break-glass-approve", { requestId: id }));
  assert.equal(approved["status"], "active");
  assert.equal(approved["approvedBy"], UID);
  assert.equal(approved["ttlSeconds"], 300);

  const during = resultOf(await send(f, "confinement-proof", {}));
  assert.equal(verifyConfinementProof(during).accepted, true);
  assert.equal(during["verdict"], "UNPROVEN", "no session is admitted, so the sandbox is unproven");
  assert.deepEqual(
    (during["breakGlass"] as { active: { grant: string }[] }).active.map((grant) => grant.grant),
    ["registry.npmjs.org:443"],
  );
  assert.notEqual(during["policyDigest"], before["policyDigest"]);

  const status = resultOf(await send(f, "break-glass", { op: "status" }));
  assert.equal(status["active"], 1);
  assert.equal(status["pending"], 0);

  const revoked = resultOf(await send(f, "break-glass", { op: "revoke", requestId: id }));
  assert.equal(revoked["status"], "revoked");
  const after = resultOf(await send(f, "confinement-proof", {}));
  assert.deepEqual((after["breakGlass"] as { active: unknown[] }).active, []);
  assert.equal(after["policyDigest"], before["policyDigest"], "the effective policy is the pre-grant policy again");

  assert.equal(createHash("sha256").update(readFileSync(f.policyPath)).digest("hex"), policyDigest, "the policy file was never edited");
  const audit = readFileSync(join(f.stateDir, "audit", `${session}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { tool: string }).tool)
    .filter((tool) => tool.startsWith("break-glass."));
  assert.deepEqual(audit, [
    "break-glass.request.begin",
    "break-glass.request.end",
    "break-glass.approve.begin",
    "break-glass.approve.end",
    "break-glass.revoke.begin",
    "break-glass.revoke.end",
  ]);
});

void test("E20: an approval that carries a capability token is refused, and an out-of-ceiling request is refused", async (t) => {
  const f = await fixture(t);
  const requested = resultOf(await send(f, "break-glass", { op: "request", grant: "registry.npmjs.org:443", reason: "lockfile", ttlSeconds: 60 }));
  const withToken = await send(f, "break-glass-approve", { requestId: requested["id"], token: "rcap1.payload.mac" });
  assert.deepEqual(withToken.error, { code: "POLICY_DENIED" });
  assert.equal(resultOf(await send(f, "break-glass", { op: "status" }))["active"], 0, "the refused approval widened nothing");
  const outside = await send(f, "break-glass", { op: "request", grant: "github.com:22", reason: "ssh", ttlSeconds: 60 });
  assert.deepEqual(outside.error, { code: "POLICY_DENIED" });
  const malformed = await send(f, "break-glass", { op: "request", grant: "github.com:22", reason: "ssh" });
  assert.deepEqual(malformed.error, { code: "SCHEMA_INVALID" });
});
