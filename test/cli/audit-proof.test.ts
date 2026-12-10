// realm audit proof (Phase 92) through runCli: a Merkle inclusion proof for one seq against
// the anchored root, sourced from an --anchor record or from the session's ledger queue.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAnchorRecord, splitAuditLines, verifyMerkleInclusionProof, type MerkleInclusionProof } from "../../src/audit/anchor.js";
import { appendAudit } from "../../src/audit/log.js";
import { runCli } from "../../src/cli/main.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
const IMAGE = `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`;

async function withState(run: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-proof-"));
  try {
    await run(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function auditFile(stateDir: string): string {
  return join(stateDir, "audit", `${SESSION}.jsonl`);
}

function seed(stateDir: string, count = 4): void {
  for (let i = 0; i < count; i += 1) {
    appendAudit(stateDir, { sessionId: SESSION, tool: "write", outcome: "ok", phase: "result", path: `f${String(i)}.txt` });
  }
}

function recordOverFirst(stateDir: string, lineCount: number, pseudonym?: string): unknown {
  const lines = splitAuditLines(readFileSync(auditFile(stateDir))).slice(0, lineCount);
  return buildAnchorRecord({
    sessionId: SESSION,
    lines,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...(pseudonym === undefined ? {} : { pseudonym }),
  });
}


void test("proof against an --anchor record verifies for the requested seq", async () => {
  await withState(async (stateDir) => {
    seed(stateDir);
    const record = recordOverFirst(stateDir, 3);
    writeFileSync(join(stateDir, "anchor.json"), JSON.stringify(record), "utf8");
    const file = auditFile(stateDir);
    const result = await proofWith(stateDir, ["--session", SESSION, "--seq", "2", "--anchor", join(stateDir, "anchor.json")]);
    assert.equal(result.exitCode, 0, result.stderr);
    const out = JSON.parse(result.stdout) as {
      sessionId: string;
      seq: number;
      record: { version: number; lineCount: number; rootSha256: string };
      proof: MerkleInclusionProof;
    };
    assert.equal(out.sessionId, SESSION);
    assert.equal(out.seq, 2);
    assert.equal(out.record.lineCount, 3);
    assert.equal(out.proof.rootSha256, out.record.rootSha256);
    const lines = splitAuditLines(readFileSync(file));
    assert.equal(verifyMerkleInclusionProof(out.proof, lines[1] as Uint8Array), true);
    assert.equal(result.stdout.includes(SESSION), true);
  });
});

void test("proof sources its root from the session's anchored queue record (v3)", async () => {
  await withState(async (stateDir) => {
    seed(stateDir);
    const record = recordOverFirst(stateDir, 4, "0123456789abcdef");
    const ledger = join(stateDir, "ledger");
    mkdirSync(ledger, { recursive: true });
    writeFileSync(
      join(ledger, `${SESSION}.anchors.jsonl`),
      `${JSON.stringify({ kind: "created", receiptId: "anc-1", at: "2026-01-01T00:00:00.000Z", record })}\n${JSON.stringify({ kind: "anchored", receiptId: "anc-1", at: "2026-01-01T00:01:00.000Z", signature: "sig" })}\n`,
      "utf8",
    );
    const result = await proofWith(stateDir, ["--session", SESSION, "--seq", "4"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const out = JSON.parse(result.stdout) as { record: { version: number }; proof: MerkleInclusionProof };
    assert.equal(out.record.version, 3);
    const lines = splitAuditLines(readFileSync(auditFile(stateDir)));
    assert.equal(verifyMerkleInclusionProof(out.proof, lines[3] as Uint8Array), true);
    assert.equal(verifyMerkleInclusionProof(out.proof, lines[0] as Uint8Array), false);
  });
});

void test("proof refuses when no anchor covers the seq, and when the anchored prefix changed", async () => {
  await withState(async (stateDir) => {
    seed(stateDir);
    const noAnchor = await proofWith(stateDir, ["--session", SESSION, "--seq", "2"]);
    assert.equal(noAnchor.exitCode, 1);
    assert.match(noAnchor.stderr, /no anchor record covers seq 2/);

    const record = recordOverFirst(stateDir, 3);
    writeFileSync(join(stateDir, "anchor.json"), JSON.stringify(record), "utf8");
    const beyond = await proofWith(stateDir, ["--session", SESSION, "--seq", "4", "--anchor", join(stateDir, "anchor.json")]);
    assert.equal(beyond.exitCode, 1);

    // Tamper line 1: the proof's root no longer matches the anchored record.
    const file = auditFile(stateDir);
    writeFileSync(file, readFileSync(file, "utf8").replace("f0.txt", "zz.txt"), "utf8");
    const tampered = await proofWith(stateDir, ["--session", SESSION, "--seq", "2", "--anchor", join(stateDir, "anchor.json")]);
    assert.equal(tampered.exitCode, 1);
    assert.match(tampered.stderr, /prefix-changed|changed/);
  });
});

void test("proof usage errors exit 2", async () => {
  await withState(async (stateDir) => {
    for (const args of [[], ["--session", SESSION], ["--seq", "1"], ["--session", SESSION, "--seq", "0"], ["--session", "../bad", "--seq", "1"], ["--session", SESSION, "--seq", "1", "--bogus", "x"]]) {
      const result = await proofWith(stateDir, args);
      assert.equal(result.exitCode, 2, JSON.stringify(args));
      assert.equal(result.stdout, "");
    }
  });
});

// Runs realm audit proof with the state directory injected through readConfig, mirroring
// test/cli/audit.test.ts. Only stateDir matters to the proof command.
async function proofWith(stateDir: string, args: readonly string[]) {
  return runCli(["audit", "proof", ...args], {
    env: { XDG_CONFIG_HOME: "/realm-test-config" },
    readConfig: () => ({ image: IMAGE, stateDir, workspaceRoot: "/realm-test-workspace" }),
  });
}
