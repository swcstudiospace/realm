import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREFLIGHT_USAGE, runPreflightCommand, type PreflightDeps } from "../../src/cli/preflight.js";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { ReceiptAuthoritySource } from "../../src/cli/receipt-authority.js";
import {
  bindingReceiptDigest,
  isBindingReceipt,
  verifyBindingReceipt,
  type BindingReceipt,
} from "../../src/core/binding-receipt.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import { writePresence } from "../../src/host/presence.js";
import { TEST_AUTHORITY, TEST_AUTHORITY_SOURCE, TEST_INSTANCE, TEST_SIGNER_HEX } from "../support/receipt-keys.js";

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
    authority: TEST_AUTHORITY_SOURCE,
    realpathOf: (path) => path,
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
    authority: TEST_AUTHORITY,
  });
  assert.equal(verdict.accepted, true);
  assert.equal(receipt.signer, TEST_SIGNER_HEX);
  assert.equal(receipt.epoch, TEST_INSTANCE.epoch);
  assert.equal(receipt.fencingCounter, TEST_INSTANCE.fencingCounter);
});

void test("issue for another host binds its live Realm session, and --verify accepts it only for that host", async () => {
  const hostLive = (): Promise<boolean> => Promise.resolve(true);
  const receipt = await issueReceipt({ hostLive }, ["--workspace", WORKSPACE, "--host", "duet"]);
  assert.equal(receipt.host, "duet");
  const present = (words: readonly string[], live: PreflightDeps["hostLive"]) =>
    runPreflightCommand(
      ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json", ...words],
      deps({ readReceiptFile: () => JSON.stringify(receipt), ...(live === undefined ? {} : { hostLive: live }) }),
    );
  assert.equal(parseStdout(await present(["--host", "duet"], hostLive))["reason"], "accepted");
  assert.equal(parseStdout(await present([], hostLive))["reason"], "binding-mismatch");
  assert.equal(parseStdout(await present(["--host", "duet"], () => Promise.resolve(false)))["reason"], "binding-not-live");
  const unbound = await runPreflightCommand(["--workspace", WORKSPACE, "--host", "duet"], deps());
  assert.equal(unbound.exitCode, 1, "with no live session of the host and no state directory nothing is issued");
  assert.equal((await runPreflightCommand(["--workspace", WORKSPACE, "--host", "nope"], deps())).exitCode, 2);
});

void test("issue for another host counts only its live marker attached to the workspace's session", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-preflight-host-"));
  const mark = (sessionId: string, attach: "attached" | "failed"): void => {
    writePresence(stateDir, "duet", {
      pid: process.pid,
      startedAt: T0.toISOString(),
      sessionId,
      attach,
      code: attach === "attached" ? null : "POLICY_DENIED",
    });
  };
  const issue = () => runPreflightCommand(["--workspace", WORKSPACE, "--host", "duet"], deps({ stateDir }));
  try {
    mark("another-session", "attached");
    assert.equal((await issue()).exitCode, 1, "a marker of another session issues nothing");
    mark(SESSION, "failed");
    assert.equal((await issue()).exitCode, 1, "a marker of a failed attach issues nothing");
    mark(SESSION, "attached");
    const issued = await issue();
    assert.equal(issued.exitCode, 0, issued.stderr);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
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
    deps({ readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 61_000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["reason"], "expired");
});

void test("verify applies a bounded clock-skew leeway to the window (FF-R-11)", async () => {
  const receipt = await issueReceipt({}, ["--workspace", WORKSPACE, "--ttl-seconds", "30"]);
  const verifyAt = (offsetMs: number, skewSeconds?: number) =>
    runPreflightCommand(
      ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
      deps({
        readReceiptFile: () => JSON.stringify(receipt),
        now: () => new Date(T0.getTime() + offsetMs),
        ...(skewSeconds === undefined ? {} : { skewSeconds }),
      }),
    );
  // The default leeway is 30 s: a verifier a few seconds ahead of the issuer still accepts a receipt in its last seconds.
  assert.equal(parseStdout(await verifyAt(35_000))["reason"], "accepted");
  assert.equal(parseStdout(await verifyAt(60_000))["reason"], "expired");
  assert.equal(parseStdout(await verifyAt(-20_000))["reason"], "accepted", "a verifier behind the issuer");
  assert.equal(parseStdout(await verifyAt(-31_000))["reason"], "not-yet-valid");
  assert.equal(parseStdout(await verifyAt(31_000, 0))["reason"], "expired", "no leeway when the caller names none");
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

void test("verify refuses a recomputed receipt over another host: unsigned, so unauthenticated (F-1)", async () => {
  const receipt = await issueReceipt();
  const body = { ...receipt, host: "evil-host", digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body) };
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(forged), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["accepted"], false);
  assert.equal(parseStdout(result)["reason"], "unauthenticated");
});

void test("verify refuses a forged receipt with an arbitrary all-pass check set: unauthenticated (F-2)", async () => {
  const receipt = await issueReceipt();
  const { bindingChecksDigest } = await import("../../src/core/binding-receipt.js");
  const forgedChecks = [{ id: "dummy-check", outcome: "pass" as const }];
  const body = { ...receipt, checks: forgedChecks, checksDigest: bindingChecksDigest(forgedChecks), digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body) };
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(forged), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["accepted"], false);
  assert.equal(parseStdout(result)["reason"], "unauthenticated");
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

void test("a forgery with the right host, checks, binding and a recomputed digest is refused at the seam (FF-R-1)", async () => {
  const receipt = await issueReceipt();
  // Anyone who knows the workspace path can build this: only the signature is missing.
  const body: BindingReceipt = { ...receipt, issuedAt: new Date(T0.getTime() + 1000).toISOString(), expiresAt: new Date(T0.getTime() + 901_000).toISOString(), digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body) };
  assert.ok(isBindingReceipt(forged));
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(forged), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["reason"], "unauthenticated");
});

void test("a verifier with no trusted key refuses every receipt as unauthenticated (FF-R-1)", async () => {
  const receipt = await issueReceipt();
  const noKey: ReceiptAuthoritySource = { ...TEST_AUTHORITY_SOURCE, signerPublicKey: () => undefined };
  const result = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ readReceiptFile: () => JSON.stringify(receipt), authority: noKey }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(parseStdout(result)["reason"], "unauthenticated");
});

void test("issuance needs a signing key and a readable binding instance: neither is defaulted (FF-R-1, FF-R-2)", async () => {
  const noSigner: ReceiptAuthoritySource = { ...TEST_AUTHORITY_SOURCE, signer: () => undefined };
  const a = await runPreflightCommand(["--workspace", WORKSPACE], deps({ authority: noSigner }));
  assert.equal(a.exitCode, 1);
  assert.equal(parseStdout(a)["issued"], false);
  assert.equal(parseStdout(a)["reason"], "no-signing-key");
  const noInstance: ReceiptAuthoritySource = { ...TEST_AUTHORITY_SOURCE, instanceOf: () => undefined };
  const b = await runPreflightCommand(["--workspace", WORKSPACE], deps({ authority: noInstance }));
  assert.equal(b.exitCode, 1);
  assert.equal(parseStdout(b)["reason"], "binding-instance-unreadable");
  const neither = await runPreflightCommand(["--workspace", WORKSPACE], { ...deps(), authority: undefined });
  assert.equal(neither.exitCode, 1, "with no authority and no state directory there is no credential to issue");
});

void test("a receipt does not survive the session's next life or a fence (FF-R-2)", async () => {
  const receipt = await issueReceipt();
  const present = (authority: ReceiptAuthoritySource) =>
    runPreflightCommand(
      ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
      deps({ readReceiptFile: () => JSON.stringify(receipt), authority, now: () => new Date(T0.getTime() + 5000) }),
    );
  const restarted = { ...TEST_AUTHORITY_SOURCE, instanceOf: () => ({ ...TEST_INSTANCE, epoch: "a".repeat(64) }) };
  const fenced = { ...TEST_AUTHORITY_SOURCE, instanceOf: () => ({ ...TEST_INSTANCE, fencingCounter: TEST_INSTANCE.fencingCounter + 1 }) };
  assert.equal(parseStdout(await present(TEST_AUTHORITY_SOURCE))["reason"], "accepted");
  assert.equal(parseStdout(await present(restarted))["reason"], "binding-superseded", "a down/up, reap or reset recreate");
  assert.equal(parseStdout(await present(fenced))["reason"], "binding-superseded", "a lease acquire or fence advanced the counter");
});

void test("the workspace in a receipt is the realpath of the argument, one spelling per session (FF-R-9)", async () => {
  const real = "/srv/real-project";
  const realpathOf = (path: string): string => {
    if (path === "/srv/link-to-project" || path === "/srv/real-project/") {
      return real;
    }
    throw new Error("ENOENT");
  };
  for (const spelling of ["/srv/link-to-project", "/srv/real-project/"]) {
    const receipt = await issueReceipt({ realpathOf }, ["--workspace", spelling]);
    assert.equal(receipt.workspace, real, spelling);
  }
  const unresolved = await runPreflightCommand(["--workspace", "/srv/nope"], deps({ realpathOf }));
  assert.equal(unresolved.exitCode, 2);
  assert.equal(unresolved.stdout, "");
});

function auditRecorder(): { readonly audit: (entry: AuditEntryInput) => void; readonly lines: AuditEntryInput[] } {
  const lines: AuditEntryInput[] = [];
  return {
    audit: (entry) => {
      lines.push(entry);
    },
    lines,
  };
}

void test("issuance and every presentation, accepted or refused, leave an audit pair and a verdict event (FF-R-4)", async () => {
  const { audit, lines } = auditRecorder();
  const emitted: Parameters<EventEmitter["emit"]>[0][] = [];
  const events: EventEmitter = {
    emit: (input) => {
      emitted.push(input);
    },
    emitDraft: () => undefined,
    attachBus: () => () => undefined,
  };
  const receipt = await issueReceipt({ audit, events });
  assert.deepEqual(
    lines.map((line) => [line.tool, line.phase, line.outcome, line.sha256]),
    [
      ["binding.issue", "admission", "ok", receipt.digest],
      ["binding.issue", "result", "ok", receipt.digest],
    ],
  );
  assert.equal(lines[0]?.correlationId, lines[1]?.correlationId);
  assert.equal(emitted[0]?.name, "realm.binding.receipt.issued");
  assert.equal(emitted[0].correlationId, lines[0]?.correlationId, "the event joins the audit pair");

  lines.length = 0;
  emitted.length = 0;
  const accepted = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ audit, events, readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(accepted.exitCode, 0, accepted.stderr);
  assert.deepEqual(
    lines.map((line) => [line.sessionId, line.tool, line.phase, line.outcome, line.sha256]),
    [
      [SESSION, "binding.verify", "admission", "ok", receipt.digest],
      [SESSION, "binding.verify", "result", "ok", receipt.digest],
    ],
  );
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].name, "realm.binding.receipt.verified");
  assert.deepEqual(emitted[0].payload, { seam: "verify", reason: "accepted", digest: receipt.digest });

  lines.length = 0;
  emitted.length = 0;
  const refused = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ audit, events, readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 3_600_000) }),
  );
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(
    lines.map((line) => [line.tool, line.phase, line.outcome]),
    [
      ["binding.verify", "admission", "ok"],
      ["binding.verify", "result", "POLICY_DENIED"],
    ],
  );
  assert.equal(emitted[0].name, "realm.binding.receipt.refused");
  assert.deepEqual(emitted[0].payload, { seam: "verify", reason: "expired", digest: receipt.digest });
  assert.equal(JSON.stringify(emitted).includes(WORKSPACE), false, "the workspace path is not part of the event");
});

void test("a verdict or an issuance the audit chain cannot record is not handed out (FF-R-4)", async () => {
  const failing = (): void => {
    throw new Error("audit chain unavailable");
  };
  const issued = await runPreflightCommand(["--workspace", WORKSPACE], deps({ audit: failing }));
  assert.equal(issued.exitCode, 1);
  assert.equal(parseStdout(issued)["issued"], false);
  assert.equal(parseStdout(issued)["reason"], "audit-unavailable");
  assert.equal(isBindingReceipt(parseStdout(issued)), false);
  const receipt = await issueReceipt();
  const verified = await runPreflightCommand(
    ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
    deps({ audit: failing, readReceiptFile: () => JSON.stringify(receipt), now: () => new Date(T0.getTime() + 5000) }),
  );
  assert.equal(verified.exitCode, 1);
  assert.equal(parseStdout(verified)["accepted"], false);
  assert.equal(parseStdout(verified)["reason"], "audit-unavailable");
});

void test("the issuance is recorded in the register before the receipt is handed out, and an unrecordable issuance issues nothing (FF-R-11)", async () => {
  const recorded: string[] = [];
  const receipt = await issueReceipt({
    authority: {
      ...TEST_AUTHORITY_SOURCE,
      recordIssuance: (issued) => {
        recorded.push(issued.digest);
      },
    },
  });
  assert.deepEqual(recorded, [receipt.digest]);
  const refused = await runPreflightCommand(
    ["--workspace", WORKSPACE],
    deps({
      authority: {
        ...TEST_AUTHORITY_SOURCE,
        recordIssuance: () => {
          throw new Error("the register cannot be written");
        },
      },
    }),
  );
  assert.equal(refused.exitCode, 1);
  assert.equal(parseStdout(refused)["issued"], false);
  assert.equal(parseStdout(refused)["reason"], "issuance-unrecorded");
  assert.equal(refused.stdout.includes("signature"), false, "no receipt is printed");
});

void test("a seam holding the register refuses a receipt it did not issue and one past its monotonic window, whatever the wall clock reads (FF-R-11)", async () => {
  const receipt = await issueReceipt();
  const present = async (reading: { registered: false } | { registered: true; elapsedMs: number | undefined }) => {
    const result = await runPreflightCommand(
      ["--workspace", WORKSPACE, "--verify", "/tmp/receipt.json"],
      deps({
        readReceiptFile: () => JSON.stringify(receipt),
        // The wall clock was rewound: it reads five seconds after issuance.
        now: () => new Date(T0.getTime() + 5000),
        authority: { ...TEST_AUTHORITY_SOURCE, issuanceOf: () => () => reading },
      }),
    );
    return parseStdout(result)["reason"];
  };
  assert.equal(await present({ registered: true, elapsedMs: 5000 }), "accepted");
  assert.equal(await present({ registered: false }), "unauthenticated");
  assert.equal(await present({ registered: true, elapsedMs: (900 + 30) * 1000 }), "expired");
});
