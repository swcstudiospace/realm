// The per-phase scopes beyond egress (Realm 20, E4, FF-C-5) as the session's phase contracts enforce them: broker ids and file
// tool paths are admitted against the phase in force, a switch changes them with the phase, and a persisted switch issues the
// retirement receipt of the phase it left, which `realm confinement verify` checks against the audit chain.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import { runPhaseVerify } from "../../src/cli/confinement-verify.js";
import type { ResolvedConfinement } from "../../src/contract/validate.js";
import { canonicalDigest } from "../../src/core/canonical-json.js";
import { RealmError } from "../../src/core/errors.js";
import { verifyPhaseRetirement } from "../../src/core/phase-retirement.js";
import { bindRoot } from "../../src/fs/root.js";
import { PhaseEgressContracts } from "../../src/runtime/egress-contract.js";
import { egressPhaseStore } from "../../src/runtime/egress-phase-store.js";

const NPM = { host: "registry.npmjs.org", port: 443 };
const SESSION = "sess-scope";

interface World {
  readonly dir: string;
  readonly workspace: string;
}

function world(t: TestContext): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-phase-scope-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, "src", "a.txt"), "a");
  symlinkSync(join(workspace, "docs"), join(workspace, "src", "out"));
  return { dir, workspace };
}

function resolvedFor(workspace: string): ResolvedConfinement {
  return {
    initial: "read",
    phases: [
      { id: "read", justification: "", egress: [], paths: [join(workspace, "src")], tools: ["daemon.attach", "fs.read"], brokers: [] },
      { id: "build", justification: "deps", egress: [NPM], paths: [workspace], tools: ["daemon.attach", "fs.read", "fs.write"], brokers: ["npm"] },
      { id: "free", justification: "", egress: [] },
    ],
    edges: [
      { from: "read", to: "build" },
      { from: "build", to: "free" },
    ],
  };
}

function build(w: World, persisted: boolean): PhaseEgressContracts {
  return new PhaseEgressContracts({
    sessionId: SESSION,
    resolved: resolvedFor(w.workspace),
    audit: (input) => {
      appendAudit(w.dir, input);
    },
    ...(persisted ? { store: egressPhaseStore(w.dir, SESSION, "read") } : {}),
  });
}

function code(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error: unknown) {
    return error instanceof RealmError ? error.code : "not-a-realm-error";
  }
}

void test("FF-C-5: scope() is the phase in force's, and a switch changes it with the phase", (t) => {
  const w = world(t);
  const contracts = build(w, false);
  assert.deepEqual(contracts.scope().tools, ["daemon.attach", "fs.read"]);
  assert.deepEqual(contracts.scope().brokers, []);
  contracts.switchTo("build");
  assert.deepEqual(contracts.scope().tools, ["daemon.attach", "fs.read", "fs.write"]);
  assert.deepEqual(contracts.scope().brokers, ["npm"]);
  contracts.switchTo("free");
  assert.deepEqual(contracts.scope(), {}, "a phase that scopes nothing leaves every dimension at the session-wide list");
});

void test("FF-C-5: a broker is admitted only when the phase in force lists it", (t) => {
  const contracts = build(world(t), false);
  assert.equal(code(() => { contracts.admitBroker("npm"); }), "POLICY_DENIED", "the read phase lists no broker");
  contracts.switchTo("build");
  assert.equal(code(() => { contracts.admitBroker("npm"); }), undefined);
  assert.equal(code(() => { contracts.admitBroker("git"); }), "POLICY_DENIED");
  contracts.switchTo("free");
  assert.equal(code(() => { contracts.admitBroker("git"); }), undefined, "an unscoped phase admits every declared broker");
});

void test("FF-C-5: a file tool target is admitted only inside a phase path, symlinks resolved", (t) => {
  const w = world(t);
  const root = bindRoot(w.workspace);
  const contracts = build(w, false);
  assert.equal(code(() => { contracts.admitPath(root, "src/a.txt"); }), undefined);
  assert.equal(code(() => { contracts.admitPath(root, "src/new.txt"); }), undefined, "a file the call would create is judged by where it would land");
  assert.equal(code(() => { contracts.admitPath(root, "docs/x.txt"); }), "POLICY_DENIED");
  assert.equal(code(() => { contracts.admitPath(root, "src/out/x.txt"); }), "POLICY_DENIED", "a link under a permitted directory does not lead out of it");
  assert.equal(code(() => { contracts.admitPath(root, "../escape"); }), "PATH_ESCAPE");
  contracts.switchTo("build");
  assert.equal(code(() => { contracts.admitPath(root, "docs/x.txt"); }), undefined);
  contracts.switchTo("free");
  assert.equal(code(() => { contracts.admitPath(root, "docs/x.txt"); }), undefined);
});

void test("FF-C-5: a phase path that does not exist admits nothing", (t) => {
  const w = world(t);
  const contracts = new PhaseEgressContracts({
    sessionId: SESSION,
    resolved: { initial: "a", phases: [{ id: "a", justification: "", egress: [], paths: [join(w.dir, "missing")] }], edges: [] },
    audit: () => undefined,
  });
  assert.equal(code(() => { contracts.admitPath(bindRoot(w.workspace), "src/a.txt"); }), "POLICY_DENIED");
});

void test("FF-C-5: a persisted switch issues the retirement receipt of the phase it left, and a switch with no store issues none", (t) => {
  const w = world(t);
  assert.equal("retirement" in build(world(t), false).switchTo("build"), false);
  const contracts = build(w, true);
  const first = contracts.switchTo("build");
  const receipt = first.retirement;
  assert.ok(receipt !== undefined);
  assert.deepEqual(receipt.dimensions.map((entry) => [entry.dimension, entry.count]), [["brokers", 0], ["egress", 0], ["paths", 1], ["tools", 2]]);
  assert.equal(receipt.phase, "read");
  assert.equal(receipt.next, "build");
  assert.deepEqual(verifyPhaseRetirement(receipt), { accepted: true, reason: "accepted" });
  assert.equal(verifyPhaseRetirement({ ...receipt, phase: "free" }).reason, "digest-mismatch");
  assert.equal(verifyPhaseRetirement({ ...receipt, extra: 1 }).reason, "malformed");
  const second = contracts.switchTo("free").retirement;
  assert.ok(second !== undefined);
  assert.deepEqual(second.dimensions.map((entry) => entry.dimension), ["brokers", "egress", "paths", "tools"]);
  assert.equal(second.prevLink, receipt.anchor, "the receipts chain: the second names the first's link as its previous");
});

void test("FF-C-5: realm confinement verify accepts a receipt the audit chain anchors, and refuses a forged anchor or an unknown session", (t) => {
  const w = world(t);
  const receipt = build(w, true).switchTo("build").retirement;
  assert.ok(receipt !== undefined);
  const file = (value: unknown): { readonly readReceiptFile: () => string } => ({ readReceiptFile: () => JSON.stringify(value) });
  const verify = (value: unknown, stateDir: string | undefined, offline = false): { exitCode: number; reason: string } => {
    const result = runPhaseVerify({ file: "r.json", offline }, { stateDir, ...file(value) });
    return { exitCode: result.exitCode, reason: (JSON.parse(result.stdout) as { reason: string }).reason };
  };
  assert.deepEqual(verify(receipt, w.dir), { exitCode: 0, reason: "accepted" });
  assert.deepEqual(verify({ retirement: receipt, phase: "build" }, w.dir), { exitCode: 0, reason: "accepted" }, "the whole switch reply is accepted");
  assert.deepEqual(verify(receipt, undefined, true), { exitCode: 0, reason: "accepted" });
  assert.deepEqual(verify(receipt, world(t).dir), { exitCode: 1, reason: "unanchored:no-chain" });
  // A forger can re-digest a body, so the digest alone is not trusted: an anchor that is not the entered phase's link is refused.
  const body = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== "digest"));
  const forged = { ...body, anchor: "a".repeat(64) };
  const redigested = { ...forged, digest: canonicalDigest("realm.phase.retirement.v1", forged) };
  assert.deepEqual(verify(redigested, w.dir), { exitCode: 1, reason: "link-mismatch" });
  assert.deepEqual(verify({ ...receipt, phase: "free" }, w.dir), { exitCode: 1, reason: "digest-mismatch" });
  assert.equal(runPhaseVerify({ file: "r.json", offline: false }, { stateDir: w.dir, readReceiptFile: () => "not json" }).exitCode, 1);
});
