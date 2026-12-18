import { test } from "node:test";
import assert from "node:assert/strict";
import { PREFLIGHT_USAGE, runPreflightCommand, type PreflightDeps } from "../../src/cli/preflight.js";
import {
  isBindingReceipt,
  verifyBindingReceipt,
  type BindingReceipt,
} from "../../src/core/binding-receipt.js";

const WORKSPACE = "/root/src/repos/agent-realm";
const SESSION = "pc12306457de6";
const T0 = new Date("2026-12-18T00:00:00.000Z");

function deps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    socketPath: "/tmp/realm-test.sock",
    send: () => Promise.reject(new Error("the control socket must not be dialed behind injected seams")),
    timeoutMs: undefined,
    env: {},
    now: () => T0,
    statusOf: () => Promise.resolve({ state: "active", sessionId: SESSION }),
    brokerLive: () => Promise.resolve(true),
    readReceiptFile: () => {
      throw new Error("no receipt file in this test");
    },
    ...overrides,
  };
}

function parseStdout(result: { readonly stdout: string }): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function issueReceipt(overrides: Partial<PreflightDeps> = {}, words: readonly string[] = ["--workspace", WORKSPACE]): Promise<BindingReceipt> {
  const result = await runPreflightCommand(words, deps(overrides));
  assert.equal(result.exitCode, 0, result.stderr);
  const receipt = parseStdout(result) as unknown;
  assert.ok(isBindingReceipt(receipt), "the issued stdout must be a well-formed binding receipt");
  return receipt;
}

void test("preflight without a workspace prints usage with exit 2 (SPE-51390)", async () => {
  const result = await runPreflightCommand([], deps());
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, `${PREFLIGHT_USAGE}\n`);
  assert.equal(result.stdout, "");
});

void test("preflight refuses malformed invocations as usage errors (SPE-51390)", async () => {
  for (const words of [
    ["--workspace", "relative/path"],
    ["--workspace", "/root/../etc"],
    ["--workspace", WORKSPACE, "--ttl-seconds", "10"],
    ["--workspace", WORKSPACE, "--ttl-seconds", "7200"],
    ["--workspace", WORKSPACE, "--ttl-seconds", "abc"],
    ["--workspace", WORKSPACE, "--verify", "/tmp/r.json", "--ttl-seconds", "900"],
    ["--workspace", WORKSPACE, "--bogus"],
    ["--workspace", WORKSPACE, "--workspace", WORKSPACE],
  ]) {
    const result = await runPreflightCommand(words, deps());
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stdout, "");
  }
});

void test("issue on a live binding prints a verifiable receipt and exits 0 (SPE-51390)", async () => {
  const receipt = await issueReceipt();
  assert.equal(receipt.workspace, WORKSPACE);
  assert.equal(receipt.sessionId, SESSION);
  assert.equal(receipt.host, "muse-ssh");
  assert.equal(receipt.issuedAt, T0.toISOString());
  assert.equal(receipt.ttlSeconds, 900);
  assert.deepEqual(
    receipt.checks.map((check) => check.id),
    ["daemon-session-active", "designated-broker-live"],
  );
  // The receipt verifies against the contract with no service in the loop:
  // the property Core and Substrate consume into their provenance graphs.
  const verdict = verifyBindingReceipt(receipt, {
    workspace: WORKSPACE,
    sessionId: SESSION,
    now: new Date(T0.getTime() + 1000),
    bindingLive: true,
  });
  assert.equal(verdict.accepted, true);
});

void test("issue honours an in-bounds ttl (SPE-51390)", async () => {
  const receipt = await issueReceipt({}, ["--workspace", WORKSPACE, "--ttl-seconds", "60"]);
  assert.equal(receipt.ttlSeconds, 60);
  assert.equal(receipt.expiresAt, new Date(T0.getTime() + 60_000).toISOString());
});

void test("a failed evaluation issues no credential and names the failed checks (SPE-51387)", async () => {
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE],
    deps({ statusOf: () => Promise.resolve({ state: "unbound", sessionId: undefined }) }),
  );
  assert.equal(result.exitCode, 1);
  const out = parseStdout(result);
  assert.equal(out["issued"], false);
  const checks = out["checks"] as readonly { id: string; outcome: string }[];
  assert.equal(checks.find((check) => check.id === "daemon-session-active")?.outcome, "fail");
  assert.equal(checks.find((check) => check.id === "designated-broker-live")?.outcome, "fail");
  assert.equal(isBindingReceipt(out), false);
});

void test("each live fact gates issuance independently (SPE-51387)", async () => {
  const deadBroker = await runPreflightCommand(["--workspace", WORKSPACE], deps({ brokerLive: () => Promise.resolve(false) }));
  assert.equal(deadBroker.exitCode, 1);
  assert.equal(
    (parseStdout(deadBroker)["checks"] as readonly { id: string; outcome: string }[]).find(
      (check) => check.id === "designated-broker-live",
    )?.outcome,
    "fail",
  );
  const absentDaemon = await runPreflightCommand(["--workspace", WORKSPACE], deps({ statusOf: () => Promise.resolve(undefined) }));
  assert.equal(absentDaemon.exitCode, 1);
});

void test("a throwing probe is a failed check, never a pass (SPE-51387)", async () => {
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE],
    deps({
      brokerLive: () => Promise.reject(new Error("dial exploded")),
    }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["issued"], false);
});

void test("verify accepts a live receipt inside its window (SPE-51387)", async () => {
  const receipt = await issueReceipt();
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const out = parseStdout(result);
  assert.equal(out["accepted"], true);
  assert.equal(out["reason"], "accepted");
  assert.equal(out["digest"], receipt.digest);
});

void test("verify refuses an expired receipt at the seam: the E1 live-proof shape (SPE-51387)", async () => {
  const receipt = await issueReceipt({}, ["--workspace", WORKSPACE, "--ttl-seconds", "30"]);
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 31_000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["reason"], "expired");
});

void test("verify refuses a receipt whose binding rotated or died (SPE-51387)", async () => {
  const receipt = await issueReceipt();
  const rotated = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({
      readReceiptFile: () => JSON.stringify(receipt),
      statusOf: () => Promise.resolve({ state: "active", sessionId: "p999999999999" }),
    }),
  );
  assert.equal(rotated.exitCode, 1);
  assert.equal(parseStdout(rotated)["reason"], "binding-mismatch");
  const dead = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(receipt), brokerLive: () => Promise.resolve(false) }),
  );
  assert.equal(dead.exitCode, 1);
  assert.equal(parseStdout(dead)["reason"], "binding-not-live");
});

void test("verify refuses a recomputed receipt over another host (F-1)", async () => {
  const receipt = await issueReceipt();
  const { bindingReceiptDigest } = await import("../../src/core/binding-receipt.js");
  const body = { ...receipt, host: "evil-host", digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body as BindingReceipt) };
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(forged), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["accepted"], false);
  assert.equal(parseStdout(result)["reason"], "binding-mismatch");
});

void test("verify refuses a forged receipt with an arbitrary all-pass check set (F-2)", async () => {
  const receipt = await issueReceipt();
  const { bindingChecksDigest, bindingReceiptDigest } = await import("../../src/core/binding-receipt.js");
  const forgedChecks = [{ id: "dummy-check", outcome: "pass" as const }];
  const body = { ...receipt, checks: forgedChecks, checksDigest: bindingChecksDigest(forgedChecks), digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body as BindingReceipt) };
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(forged), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["accepted"], false);
  assert.equal(parseStdout(result)["reason"], "binding-mismatch");
});

void test("preflight refuses the filesystem root workspace as a usage error (F-1)", async () => {
  const result = await runPreflightCommand(["--workspace", "/"], deps());
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
});

void test("a malformed daemon session id is a failed check, never a crash (F-2)", async () => {
  for (const sessionId of ["relative/path", "..", "a/b", "bad id", ""]) {
    const result = await runPreflightCommand(["--workspace", WORKSPACE], deps({ statusOf: () => Promise.resolve({ state: "active", sessionId }) }));
    assert.equal(result.exitCode, 1, JSON.stringify(sessionId));
    assert.equal(parseStdout(result)["issued"], false);
  }
});

void test("verify refuses a tampered or unparseable receipt file (SPE-51387)", async () => {
  const receipt = await issueReceipt();
  const tampered = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify({ ...receipt, workspace: "/root/src/repos/agent-swarm" }) }),
  );
  assert.equal(tampered.exitCode, 1);
  // The tampered body no longer matches its digest; the digest speaks first.
  assert.equal(parseStdout(tampered)["reason"], "digest-mismatch");
  const garbage = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => "not json" }),
  );
  assert.equal(garbage.exitCode, 1);
  assert.equal(parseStdout(garbage)["reason"], "malformed");
  const missing = await runPreflightCommand(["--workspace", WORKSPACE, "--verify", "/tmp/nope.json"], deps());
  assert.equal(missing.exitCode, 2);
});
