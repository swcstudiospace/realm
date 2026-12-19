// realm checkpoint boundary | lineage | verify (E2, E8) through the real command. The workspace, the state directory, the
// policy roots and the checkpoint library are real; the daemon's answer, its boundary reply and the Podman calls are fakes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKPOINT_USAGE, runCheckpointCommand, type CheckpointDeps } from "../../src/cli/checkpoint.js";
import { validate } from "../../src/contract/validate.js";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { bindingReceiptDigest, issueBindingReceipt } from "../../src/core/binding-receipt.js";
import { ERROR_CATALOGUE, RealmError } from "../../src/core/errors.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import { DaemonAbsentError } from "../../src/daemon/channel.js";
import { type DaemonClient, type DaemonStatus, selectionOf } from "../../src/daemon/client.js";
import type { BoundaryResult } from "../../src/session/checkpoint-lineage.js";
import { lineageFileOf } from "../../src/session/lineage.js";
import { TEST_AUTHORITY_SOURCE, TEST_INSTANCE, TEST_SIGNER, newTestSigner } from "../support/receipt-keys.js";

// The CLI's clock in these tests, a minute after the receipts' issuance.
const ISSUED = new Date("2026-12-19T00:00:00.000Z");
const NOW = new Date(ISSUED.getTime() + 60_000);

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly stateDir: string;
  readonly sessionId: string;
  readonly deps: CheckpointDeps;
  readonly calls: { boundary: unknown[]; connects: number; inspected: string[] };
  // How the daemon answers a boundary request; and its status for the stopped-sandbox proof.
  readonly daemon: { boundary: "absent" | "refuse" | BoundaryResult; status: "unbound" | "absent" };
  readonly container: { present: boolean };
  // The audit lines the boundary receipt check wrote.
  readonly audit: AuditEntryInput[];
}

function statusUnbound(): DaemonStatus {
  return {
    snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "unbound", reason: "stopped", lastTransitionAt: "2026-12-19T00:00:00.000Z" },
    display: { label: "realm active", reason: "realm active", lastTransitionAt: "2026-12-19T00:00:00.000Z" },
    mode: "advisory",
    sessionId: "p0123456789ab",
  };
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-ckpt-lineage-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const projects = join(root, "projects");
  const workspace = join(projects, "app");
  const stateDir = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "a.txt"), "alpha\n");
  const policy = validate("policy", { workspaceRoots: [root] });
  assert.ok(policy.ok, "the policy fixture must validate");
  const calls: Fixture["calls"] = { boundary: [], connects: 0, inspected: [] };
  const daemon: Fixture["daemon"] = { boundary: "absent", status: "absent" };
  const container = { present: false };
  const audit: AuditEntryInput[] = [];
  const client: DaemonClient = {
    status: () => (daemon.status === "unbound" ? Promise.resolve(statusUnbound()) : Promise.reject(new DaemonAbsentError())),
    up: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
    call: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
    metrics: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
    rollbackPlan: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
    rollbackExecute: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
    close: () => undefined,
  };
  const deps: CheckpointDeps = {
    env: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config") },
    readConfig: () => ({
      image: `registry.example.com/realm/workload@sha256:${"0".repeat(64)}`,
      stateDir,
      workspaceRoot: projects,
    }),
    readPolicy: () => policy.value,
    connect: () => {
      calls.connects += 1;
      return client;
    },
    inspectContainer: (name) => {
      calls.inspected.push(name);
      return Promise.resolve(container.present ? { State: { Status: "exited" } } : null);
    },
    listContainersByLabel: () => Promise.resolve([]),
    now: () => NOW,
    receiptAuthority: TEST_AUTHORITY_SOURCE,
    receiptAudit: (entry) => {
      audit.push(entry);
    },
    receiptEvents: { emit: () => undefined, emitDraft: () => undefined, attachBus: () => () => undefined },
    requestBoundary: (socketPath, selection, params) => {
      calls.boundary.push({ socketPath, selection, params });
      if (daemon.boundary === "absent") {
        return Promise.reject(new DaemonAbsentError());
      }
      if (daemon.boundary === "refuse") {
        return Promise.reject(new RealmError("LOCK_CONFLICT"));
      }
      return Promise.resolve(daemon.boundary);
    },
  };
  return { root, workspace, stateDir, sessionId: selectionOf(workspace).sessionId, deps, calls, daemon, container, audit };
}

const run = (fx: Fixture, ...words: string[]) => runCheckpointCommand(words, fx.deps);

function json(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

void test("boundary: a daemon that answers takes the snapshot, and the command takes none itself", async (t) => {
  const fx = fixture(t);
  const answer: BoundaryResult = {
    checkpointId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa",
    nodeId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa",
    phase: "plan",
    label: "end",
    parents: [],
    contentDigest: "d".repeat(64),
    seq: 1,
    hash: "e".repeat(64),
    reused: false,
    warnings: ["WRITE_NOT_ATOMIC: dir"],
  };
  fx.daemon.boundary = answer;
  const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan", "--label", "end");
  assert.equal(result.exitCode, 0, result.stderr);
  const printed: Record<string, unknown> = { command: "boundary", ...answer };
  delete printed["warnings"];
  assert.deepEqual(json(result.stdout), printed);
  assert.equal(result.stderr, "warning: WRITE_NOT_ATOMIC: dir\n");
  assert.deepEqual(fx.calls.boundary, [
    {
      socketPath: join(fx.stateDir, "run", "control.sock"),
      selection: selectionOf(fx.workspace),
      params: { phase: "plan", label: "end" },
    },
  ]);
  assert.equal(fx.calls.connects, 0, "an answering daemon needs no stopped-sandbox proof here");
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
});

void test("boundary: a daemon's refusal is the command's result and the command does not retry in this process", async (t) => {
  const fx = fixture(t);
  fx.daemon.boundary = "refuse";
  const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "LOCK_CONFLICT\n");
  assert.equal(result.stderr, `${ERROR_CATALOGUE.LOCK_CONFLICT.reason}\n`);
  assert.equal(fx.calls.connects, 0);
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
});

void test("boundary: with no daemon the snapshot is taken in this process, once per phase and label", async (t) => {
  const fx = fixture(t);
  const first = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  assert.equal(first.exitCode, 0, first.stderr);
  const a = json(first.stdout);
  assert.equal(a["command"], "boundary");
  assert.equal(a["reused"], false);
  assert.deepEqual(a["parents"], []);
  assert.match(String(a["checkpointId"]), /^bnd-[0-9a-f]{24}$/);
  assert.ok(existsSync(join(fx.stateDir, "checkpoints", fx.sessionId, String(a["checkpointId"]), "manifest.json")));
  assert.ok(fx.calls.inspected.length > 0, "the Podman proof ran, as for create and restore");
  const again = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  assert.equal(again.exitCode, 0, again.stderr);
  assert.equal(json(again.stdout)["reused"], true);
  assert.equal(json(again.stdout)["checkpointId"], a["checkpointId"]);
  writeFileSync(join(fx.workspace, "b.txt"), "beta\n");
  const next = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "build");
  assert.deepEqual(json(next.stdout)["parents"], [a["nodeId"]]);
});

void test("boundary: with no daemon and a container present the snapshot is refused and nothing is written", async (t) => {
  const fx = fixture(t);
  fx.container.present = true;
  const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "REALM_NOT_ACTIVE\n");
  assert.equal(existsSync(join(fx.stateDir, "checkpoints", fx.sessionId)), false);
});

void test("boundary: a daemon that is absent from the socket but answers status as unbound proves the stop", async (t) => {
  const fx = fixture(t);
  fx.daemon.status = "unbound";
  const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(fx.calls.inspected, [], "an answering status is the proof; Podman is not consulted");
});

interface ReceiptOverrides {
  workspace?: string;
  sessionId?: string;
  tamper?: boolean;
  issuedAt?: Date;
  signer?: ReturnType<typeof newTestSigner>;
  // A body edited after issuance with its digest recomputed (an unkeyed sha256), so only the signature is wrong.
  recompute?: boolean;
}

function receiptFile(fx: Fixture, name: string, overrides: ReceiptOverrides = {}): { path: string; digest: string } {
  const receipt = issueBindingReceipt({
    workspace: overrides.workspace ?? selectionOf(fx.workspace).workspaceRoot,
    sessionId: overrides.sessionId ?? fx.sessionId,
    host: "muse-ssh",
    checks: [
      { id: "daemon-session-active", outcome: "pass" },
      { id: "designated-broker-live", outcome: "pass" },
    ],
    issuedAt: overrides.issuedAt ?? ISSUED,
    instance: TEST_INSTANCE,
    signer: overrides.signer ?? TEST_SIGNER,
  });
  let body: unknown = receipt;
  let digest = receipt.digest;
  if (overrides.tamper === true) {
    body = { ...receipt, ttlSeconds: 31, expiresAt: new Date(ISSUED.getTime() + 31_000).toISOString() };
  }
  if (overrides.recompute === true) {
    const edited = {
      ...receipt,
      issuedAt: new Date(ISSUED.getTime() + 1000).toISOString(),
      expiresAt: new Date(ISSUED.getTime() + 901_000).toISOString(),
      digest: "",
    };
    digest = bindingReceiptDigest(edited);
    body = { ...edited, digest };
  }
  const path = join(fx.root, name);
  writeFileSync(path, JSON.stringify(body));
  return { path, digest };
}

void test("boundary: a verified receipt of the project is recorded by its digest and its verdict is audited", async (t) => {
  const fx = fixture(t);
  const receipt = receiptFile(fx, "receipt.json");
  const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan", "--receipt", receipt.path);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(json(result.stdout)["receiptDigest"], receipt.digest);
  const lineage = await run(fx, "lineage", "--session", fx.sessionId, "--json");
  const nodes = json(lineage.stdout)["nodes"] as { receiptDigest?: string }[];
  assert.equal(nodes[0]?.receiptDigest, receipt.digest);
  assert.deepEqual(
    fx.audit.map((line) => [line.sessionId, line.tool, line.phase, line.outcome, line.sha256]),
    [
      [fx.sessionId, "binding.verify", "admission", "ok", receipt.digest],
      [fx.sessionId, "binding.verify", "result", "ok", receipt.digest],
    ],
  );
});

void test("boundary: a receipt that is forged, expired, of another project or not a receipt is refused before anything happens", async (t) => {
  const fx = fixture(t);
  const cases: [string, string, string][] = [
    ["tampered", receiptFile(fx, "t.json", { tamper: true }).path, "SCHEMA_INVALID"],
    ["other session", receiptFile(fx, "s.json", { sessionId: "p999999999999" }).path, "POLICY_DENIED"],
    ["other workspace", receiptFile(fx, "w.json", { workspace: join(fx.root, "elsewhere") }).path, "POLICY_DENIED"],
    ["expired", receiptFile(fx, "x.json", { issuedAt: new Date("2020-01-01T00:00:00.000Z") }).path, "POLICY_DENIED"],
    ["forged: digest recomputed, not signed", receiptFile(fx, "f.json", { recompute: true }).path, "POLICY_DENIED"],
    ["signed by another key", receiptFile(fx, "k.json", { signer: newTestSigner() }).path, "POLICY_DENIED"],
    ["missing file", join(fx.root, "absent.json"), "SCHEMA_INVALID"],
  ];
  writeFileSync(join(fx.root, "junk.json"), "{ not json");
  cases.push(["not json", join(fx.root, "junk.json"), "SCHEMA_INVALID"]);
  for (const [name, path, code] of cases) {
    const result = await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan", "--receipt", path);
    assert.equal(result.exitCode, 1, name);
    assert.equal(result.stdout, `${code}\n`, name);
  }
  assert.deepEqual(fx.calls.boundary, [], "no request was made");
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
  const refusals = fx.audit.filter((line) => line.phase === "result" && line.outcome === "POLICY_DENIED");
  assert.equal(refusals.length, 6, "each presented receipt that parsed and was refused left a denied result line");
});

void test("boundary: with no trusted key, or an audit chain that refuses, no receipt digest is recorded", async (t) => {
  const fx = fixture(t);
  const receipt = receiptFile(fx, "receipt.json");
  const words = ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--receipt", receipt.path];
  const noKey = await runCheckpointCommand(words, {
    ...fx.deps,
    receiptAuthority: { ...TEST_AUTHORITY_SOURCE, signerPublicKey: () => undefined },
  });
  assert.equal(noKey.exitCode, 1);
  assert.equal(noKey.stdout, "POLICY_DENIED\n");
  const unrecorded = await runCheckpointCommand(words, {
    ...fx.deps,
    receiptAudit: () => {
      throw new Error("audit chain unavailable");
    },
  });
  assert.equal(unrecorded.exitCode, 1);
  assert.equal(unrecorded.stdout, "AUDIT_WRITE_FAILED\n");
  assert.deepEqual(fx.calls.boundary, []);
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
});

void test("boundary, lineage and verify: malformed arguments are usage errors that change nothing", async (t) => {
  const fx = fixture(t);
  const bad: string[][] = [
    ["boundary", "--workspace", fx.workspace],
    ["boundary", "--phase", "plan"],
    ["boundary", "--workspace", "relative/path", "--phase", "plan"],
    ["boundary", "--workspace", fx.workspace, "--phase", "has space"],
    ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--label", "a/b"],
    ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--phase", "again"],
    ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--receipt", "relative.json"],
    ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--bogus", "x"],
    ["restore", "--workspace", fx.workspace, "--phase", "has space"],
    ["restore", "--workspace", "relative/path", "--phase", "plan"],
    ["restore", "--workspace", fx.workspace, "--phase", "plan", "--id", "c1"],
    ["boundary", "--workspace", fx.workspace, "--phase", "plan", "--iteration", "a/b"],
    ["lineage"],
    ["lineage", "--workspace", fx.workspace, "--session", fx.sessionId],
    ["lineage", "--session", "../x"],
    ["lineage", "--session", fx.sessionId, "--head", "a".repeat(64)],
    ["verify", "--session", fx.sessionId, "--json"],
    ["verify", "--session", fx.sessionId, "--head", "short"],
    ["verify", "--session", fx.sessionId, "--session", fx.sessionId],
  ];
  for (const words of bad) {
    const result = await run(fx, ...words);
    assert.equal(result.exitCode, 2, words.join(" "));
    assert.equal(result.stderr, `${CHECKPOINT_USAGE}\n`);
  }
  assert.deepEqual(fx.calls.boundary, []);
  assert.equal(fx.calls.connects, 0);
  assert.equal(existsSync(join(fx.stateDir, "checkpoints")), false);
});

void test("create and restore through the command record the lineage, and lineage prints the graph", async (t) => {
  const fx = fixture(t);
  const created = await run(fx, "create", "--workspace", fx.workspace, "--id", "before");
  assert.equal(created.exitCode, 0, created.stderr);
  writeFileSync(join(fx.workspace, "a.txt"), "edited\n");
  const restored = await run(fx, "restore", "--workspace", fx.workspace, "--id", "before");
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.equal(readFileSync(join(fx.workspace, "a.txt"), "utf8"), "alpha\n");

  const graph = json((await run(fx, "lineage", "--workspace", fx.workspace, "--json")).stdout);
  const nodes = graph["nodes"] as { id: string; kind: string; parents: string[]; hash: string }[];
  assert.deepEqual(nodes.map((node) => [node.id, node.kind, node.parents]), [
    ["before", "create", []],
    ["restore:2", "restore", ["before"]],
  ]);
  assert.deepEqual(graph["edges"], [{ from: "before", to: "restore:2" }]);
  assert.equal(graph["records"], 2);
  assert.equal(graph["head"], nodes[1]?.hash);
  assert.equal(graph["sessionId"], fx.sessionId);

  const text = await run(fx, "lineage", "--session", fx.sessionId);
  assert.equal(text.exitCode, 0);
  const lines = text.stdout.trimEnd().split("\n");
  assert.equal(lines[0], `session ${fx.sessionId} head ${nodes[1]?.hash ?? ""}`);
  assert.equal(lines.length, 3);
  assert.match(lines[2] ?? "", /^2\trestore:2\trestore\tparents=before\t-\t[0-9a-f]{12}\t/);
});

void test("lineage of a session with no lineage is empty, and verify reports it clean", async (t) => {
  const fx = fixture(t);
  const empty = json((await run(fx, "lineage", "--session", fx.sessionId, "--json")).stdout);
  assert.deepEqual(empty, { command: "lineage", sessionId: fx.sessionId, head: null, records: 0, nodes: [], edges: [] });
  const verified = await run(fx, "verify", "--session", fx.sessionId);
  assert.equal(verified.exitCode, 0);
  assert.deepEqual(json(verified.stdout), { command: "verify", sessionId: fx.sessionId, ok: true, records: 0, head: null, issues: [], unavailable: [] });
});

void test("verify exits 1 and names the problem for a tampered record, a manifest changed on disk and a wrong pinned head", async (t) => {
  const fx = fixture(t);
  await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "plan");
  await run(fx, "boundary", "--workspace", fx.workspace, "--phase", "build");
  const clean = await run(fx, "verify", "--workspace", fx.workspace);
  assert.equal(clean.exitCode, 0, clean.stdout);
  const head = String(json(clean.stdout)["head"]);
  assert.equal((await run(fx, "verify", "--workspace", fx.workspace, "--head", head)).exitCode, 0);

  const pinnedWrong = await run(fx, "verify", "--workspace", fx.workspace, "--head", "f".repeat(64));
  assert.equal(pinnedWrong.exitCode, 1);
  assert.deepEqual((json(pinnedWrong.stdout)["issues"] as { kind: string }[]).map((issue) => issue.kind), ["head-mismatch"]);

  const file = lineageFileOf(fx.stateDir, fx.sessionId);
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace('"phase":"plan"', '"phase":"nope"'));
  const tampered = await run(fx, "verify", "--workspace", fx.workspace);
  assert.equal(tampered.exitCode, 1);
  assert.deepEqual((json(tampered.stdout)["issues"] as { kind: string }[]).map((issue) => issue.kind), ["bad-hash"]);
  // A lineage that fails its checks is not printed as a graph.
  const refused = await run(fx, "lineage", "--workspace", fx.workspace);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.stdout, "SCHEMA_INVALID\n");
  writeFileSync(file, original);

  const first = json((await run(fx, "lineage", "--workspace", fx.workspace, "--json")).stdout)["nodes"] as { checkpointId: string }[];
  writeFileSync(join(fx.stateDir, "checkpoints", fx.sessionId, String(first[0]?.checkpointId), "manifest.json"), "{}\n");
  const changed = await run(fx, "verify", "--workspace", fx.workspace);
  assert.equal(changed.exitCode, 1);
  assert.deepEqual((json(changed.stdout)["issues"] as { kind: string }[]).map((issue) => issue.kind), ["digest-mismatch"]);
});

void test("lineage and verify need no config beyond the state directory, and refuse without one", async (t) => {
  const fx = fixture(t);
  const deps: CheckpointDeps = {
    ...fx.deps,
    readConfig: () => {
      throw new RealmError("SCHEMA_INVALID");
    },
  };
  for (const words of [["lineage", "--session", fx.sessionId], ["verify", "--session", fx.sessionId]]) {
    const result = await runCheckpointCommand(words, deps);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /cannot resolve a state directory/);
  }
});
