// realm confinement prove (Realm 20, E16): the proof is requested from the daemon, verified before it is printed, and built from
// the policy file alone (every live item unproven) when no daemon answers; the exit is 0 only for PASS.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConfinementCommand } from "../../src/cli/confinement.js";
import { validate, type Policy } from "../../src/contract/validate.js";
import { breakGlassConfigOf } from "../../src/core/break-glass.js";
import {
  issueConfinementProof,
  verifyConfinementProof,
  type ConfinementProof,
  type ConfinementProofInput,
} from "../../src/core/confinement-proof.js";
import type { ControlReply, ControlRequest } from "../../src/daemon/channel.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { selectionOf } from "../../src/daemon/client.js";

const GITHUB = { host: "github.com", port: 443 };
const IMAGE = `registry.example.org/realm/sandbox@sha256:${"a".repeat(64)}`;
const NOW = new Date("2026-12-19T10:00:00.000Z");

const POLICY: Policy = (() => {
  const result = validate("policy", { workspaceRoots: ["/ws"], egressAllow: [GITHUB] });
  assert.ok(result.ok);
  return result.value;
})();

const CONFORMING: ConfinementProofInput = {
  now: NOW,
  sessionId: "p0123456789ab",
  policy: POLICY,
  baseEgress: [GITHUB],
  comparison: { kind: "none" },
  egress: { phase: null, rules: [GITHUB] },
  sandbox: { kind: "verified" },
  image: IMAGE,
  breakGlass: { config: breakGlassConfigOf(POLICY), live: [] },
};

const PASS = issueConfinementProof(CONFORMING);
const UNPROVEN = issueConfinementProof({ ...CONFORMING, sandbox: { kind: "unproven", reason: "not-active" } });

interface Sent {
  readonly request: ControlRequest;
  readonly timeoutMs: number;
}

interface Scratch {
  readonly dir: string;
  readonly deps: Parameters<typeof runConfinementCommand>[1];
  readonly sent: Sent[];
}

function scratch(t: TestContext, reply: (request: ControlRequest) => Promise<ControlReply>): Scratch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-prove-cli-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const sent: Sent[] = [];
  return {
    dir,
    sent,
    deps: {
      socketPath: join(dir, "control.sock"),
      send: (_socketPath, request, timeoutMs) => {
        sent.push({ request, timeoutMs });
        return reply(request);
      },
      timeoutMs: undefined,
      policyPath: join(dir, "policy.json"),
      cwd: dir,
      image: IMAGE,
      now: () => NOW,
      readPolicy: () => POLICY,
      readBasePolicy: () => POLICY,
    },
  };
}

function answers(proof: unknown): (request: ControlRequest) => Promise<ControlReply> {
  return (request) => Promise.resolve({ id: request.id, result: proof });
}

function parsed(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

const ABSENT = (): Promise<ControlReply> => Promise.reject(new DaemonAbsentError());

void test("E16: a PASS proof from the daemon is printed as a summary and exits 0, asking for the workspace's session", async (t) => {
  const s = scratch(t, answers(PASS));
  const result = await runConfinementCommand(["prove"], s.deps);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^realm confinement prove: PASS\n/);
  assert.ok(result.stdout.includes("[pass] sandbox: hardening-verifier-accepts-the-live-container"));
  assert.ok(result.stdout.includes(`proof digest ${PASS.digest}`));
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]?.request.method, "confinement-proof");
  assert.deepEqual(s.sent[0].request.params, { selection: selectionOf(s.dir) });
  assert.equal(s.sent[0].timeoutMs, 30_000);
});

void test("E16: --json prints the proof document, which verifies", async (t) => {
  const s = scratch(t, answers(PASS));
  const result = await runConfinementCommand(["prove", "--json", "--workspace", s.dir], s.deps);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(PASS)));
  assert.equal(verifyConfinementProof(JSON.parse(result.stdout)).accepted, true);
});

void test("E16: a proof with an unproven item exits 1 and names it", async (t) => {
  const s = scratch(t, answers(UNPROVEN));
  const result = await runConfinementCommand(["prove"], s.deps);
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /^realm confinement prove: UNPROVEN\n/);
  assert.ok(result.stdout.includes("[unproven] sandbox: not-active"));
});

void test("E16: a reply that is not a proof that verifies is refused before anything is printed", async (t) => {
  const tampered = { ...PASS, sessionId: "pffffffffffff" };
  for (const reply of [tampered, { not: "a proof" }, null, "PASS"]) {
    const s = scratch(t, answers(reply));
    assert.deepEqual(await runConfinementCommand(["prove"], s.deps), { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm confinement: SCHEMA_INVALID\n" });
  }
});

void test("E16: a daemon refusal is reported with its code and no local proof stands in for it", async (t) => {
  const s = scratch(t, (request) => Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED" } }));
  assert.deepEqual(await runConfinementCommand(["prove"], s.deps), { exitCode: 1, stdout: "POLICY_DENIED\n", stderr: "realm confinement: POLICY_DENIED\n" });
  assert.equal(s.sent.length, 1);
});

void test("E16: with no daemon the proof is built from the policy file and every live item is unproven, never PASS", async (t) => {
  const s = scratch(t, ABSENT);
  const result = await runConfinementCommand(["prove", "--json"], s.deps);
  assert.equal(result.exitCode, 1);
  const proof = JSON.parse(result.stdout) as ConfinementProof;
  assert.equal(verifyConfinementProof(proof).accepted, true);
  assert.equal(proof.verdict, "UNPROVEN");
  assert.equal(proof.sessionId, selectionOf(s.dir).sessionId);
  assert.equal(proof.issuedAt, NOW.toISOString());
  assert.equal(proof.imageDigest, "a".repeat(64));
  const byId = Object.fromEntries(proof.checks.map((check) => [check.id, `${check.status}:${check.detail}`]));
  assert.equal(byId["sandbox"], "unproven:no-daemon");
  assert.equal(byId["egress"], "unproven:no-live-session");
  assert.equal(byId["break-glass"], "unproven:no-daemon");
  assert.equal(byId["comparison"]?.startsWith("pass:"), true);
});

void test("E16: --verify checks a saved proof offline: a sound one is accepted, a tampered or malformed one is refused", async (t) => {
  const s = scratch(t, ABSENT);
  const save = (name: string, content: unknown): string => {
    const path = join(s.dir, name);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  };
  const sound = await runConfinementCommand(["prove", "--verify", save("pass.json", PASS)], s.deps);
  assert.equal(sound.exitCode, 0);
  assert.deepEqual(JSON.parse(sound.stdout), { contractId: "realm-confinement-proof", contractVersion: "1.0", accepted: true, reason: "accepted", verdict: "PASS" });
  const unproven = await runConfinementCommand(["prove", "--verify", save("unproven.json", UNPROVEN)], s.deps);
  assert.equal(unproven.exitCode, 0, "verification accepts a sound document whatever its verdict is");
  assert.equal(parsed(unproven.stdout)["verdict"], "UNPROVEN");
  const tampered = await runConfinementCommand(["prove", "--verify", save("tampered.json", { ...UNPROVEN, verdict: "PASS" })], s.deps);
  assert.equal(tampered.exitCode, 1);
  assert.equal(parsed(tampered.stdout)["reason"], "digest-mismatch");
  const shape = await runConfinementCommand(["prove", "--verify", save("shape.json", { not: "a proof" })], s.deps);
  assert.equal(shape.exitCode, 1);
  assert.equal(parsed(shape.stdout)["accepted"], false);
  for (const unreadable of [save("bad.json", "{"), join(s.dir, "missing.json")]) {
    const result = await runConfinementCommand(["prove", "--verify", unreadable], s.deps);
    assert.deepEqual(result, { exitCode: 1, stdout: "SCHEMA_INVALID\n", stderr: "realm confinement: SCHEMA_INVALID\n" });
  }
  assert.deepEqual(s.sent, [], "verification contacts no daemon");
});

void test("E16: words prove does not understand are a usage error that contacts no daemon", async (t) => {
  const s = scratch(t, answers(PASS));
  const cases: readonly (readonly string[])[] = [
    ["prove", "--bogus"],
    ["prove", "--workspace"],
    ["prove", "--json", "--json"],
    ["prove", "--workspace", "a", "--workspace", "b"],
    ["prove", "--verify"],
    ["prove", "--verify", "proof.json", "--json"],
    ["prove", "--verify", "proof.json", "--workspace", "x"],
    ["prove", "extra"],
  ];
  for (const words of cases) {
    const result = await runConfinementCommand(words, s.deps);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage: realm confinement /);
  }
  assert.deepEqual(s.sent, []);
});
