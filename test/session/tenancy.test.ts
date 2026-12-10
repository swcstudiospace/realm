import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import type { SessionRecord, Tenancy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { parseControlSelection, type Tenancy as ChannelTenancy } from "../../src/daemon/channel.js";
import { connectDaemon } from "../../src/daemon/client.js";
import { SessionStore } from "../../src/session/store.js";

const REALM_ID = "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601";
const WORKSPACE_ROOT = "/srv/workspace";

function fixture(t: TestContext): { store: SessionStore; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-tenancy-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  return { store: new SessionStore(stateDir), stateDir };
}

function recordFor(stateDir: string, sessionId: string, tenancy: Tenancy): SessionRecord {
  return {
    realmId: REALM_ID,
    sessionId,
    tenancy,
    workspaceRoot: WORKSPACE_ROOT,
    state: "connecting",
    controlSocketPath: join(stateDir, "run", "control.sock"),
    containerId: null,
  };
}

// Every kind with a representative work shape. All ids are SAFE_ID.
const KINDS: readonly Tenancy[] = [
  { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-1" } },
  { kind: "gsd-phase", work: { planPhase: "phase-1", planStep: "step-1" } },
  { kind: "autonogrammer-machine", work: { machineId: "machine-1" } },
  { kind: "human", work: { claimId: "claim-2" } },
  { kind: "other", work: { planPhase: "phase-2" } },
];

// The last audit line a state directory holds for a session, as a parsed object.
function lastAuditLine(stateDir: string, sessionId: string): Record<string, unknown> {
  const text = readFileSync(join(stateDir, "audit", `${sessionId}.jsonl`), "utf8");
  const lines = text.trim().split("\n");
  return JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
}

function assertSchemaInvalid(action: () => unknown): void {
  assert.throws(action, (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID");
}

void test("each tenancy kind round-trips attach to audit to record (R3)", (t) => {
  const { store, stateDir } = fixture(t);
  for (const [index, tenancy] of KINDS.entries()) {
    const sessionId = `session-${String(index)}`;
    // attach: the wire parse accepts and returns the tenancy.
    const parsed = parseControlSelection("up", { workspaceRoot: WORKSPACE_ROOT, tenancy });
    assert.deepEqual(parsed.tenancy, tenancy);
    assert.equal(parsed.selection, null);
    // record: the parsed tenancy persists and reloads unchanged.
    const record = recordFor(stateDir, sessionId, parsed.tenancy);
    store.save(record, store.loadWithHash(record.sessionId).sha256);
    assert.deepEqual(store.load(sessionId), record);
    // audit: the session-create-adjacent line stamps the same tenancy.
    appendAudit(stateDir, { sessionId, tool: "session.create", outcome: "ok", tenancy: parsed.tenancy });
    const line = lastAuditLine(stateDir, sessionId);
    assert.deepEqual(line["tenancy"], tenancy);
  }
});

void test("an unbound attach, record and audit line gain no tenancy key (R3)", (t) => {
  const { store, stateDir } = fixture(t);
  const parsed = parseControlSelection("up", { workspaceRoot: WORKSPACE_ROOT });
  assert.equal("tenancy" in parsed, false);
  const record: SessionRecord = {
    realmId: REALM_ID,
    sessionId: "session-1",
    workspaceRoot: WORKSPACE_ROOT,
    state: "connecting",
    controlSocketPath: join(stateDir, "run", "control.sock"),
    containerId: null,
  };
  store.save(record, store.loadWithHash(record.sessionId).sha256);
  appendAudit(stateDir, { sessionId: "session-1", tool: "session.create", outcome: "ok" });
  assert.equal("tenancy" in lastAuditLine(stateDir, "session-1"), false);
  const text = readFileSync(join(stateDir, "sessions", "session-1.json"), "utf8");
  assert.equal("tenancy" in (JSON.parse(text) as Record<string, unknown>), false);
});

void test("graphId and tenancy ride up together (R1, R3)", () => {
  const parsed = parseControlSelection("up", {
    workspaceRoot: WORKSPACE_ROOT,
    graphId: "graph-1",
    tenancy: { kind: "other", work: { machineId: "machine-1" } },
  });
  assert.equal(parsed.graphId, "graph-1");
  assert.deepEqual(parsed.tenancy, { kind: "other", work: { machineId: "machine-1" } });
  assert.equal(parsed.selection, null);
});

void test("malformed tenancy is SCHEMA_INVALID at the wire parse, before any write (R3)", () => {
  const malformed: unknown[] = [
    { kind: "lane", work: { claimId: "claim-1" } },
    { work: { claimId: "claim-1" } },
    { kind: "human" },
    { kind: "human", work: { claimId: "claim-1" }, extra: true },
    { kind: "human", work: {} },
    { kind: "human", work: { claimId: "bad id!" } },
    { kind: "human", work: { claimId: "x".repeat(129) } },
    { kind: "human", work: { correlation: "corr-1" } },
    { kind: "swarm-lane", work: { claimId: "claim-1", planPhase: "phase-1" } },
    { kind: "autonogrammer-machine", work: { machineId: "machine-1", extra: "x" } },
    { kind: "gsd-phase", work: { planPhase: "phase-1", planStep: "bad step!" } },
    "human",
    null,
  ];
  for (const tenancy of malformed) {
    assertSchemaInvalid(() => parseControlSelection("up", { workspaceRoot: WORKSPACE_ROOT, tenancy }));
  }
});

void test("client up refuses a malformed tenancy before any socket is opened (R3)", async (t) => {
  const { stateDir } = fixture(t);
  const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "realm-tenancy-ws-")));
  t.after(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  const client = connectDaemon(join(stateDir, "run", "control.sock"), { workspaceRoot, sessionId: "session-1" });
  // The wire parse runs before the request dials, so a malformed tenancy is the
  // client's own SCHEMA_INVALID even with no daemon listening.
  const bad = { kind: "lane", work: { claimId: "claim-1" } } as unknown as ChannelTenancy;
  await assert.rejects(
    client.up({ tenancy: bad }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  client.close();
});

void test("appendAudit validates the tenancy shape and writes it only when present (R3)", (t) => {
  const { stateDir } = fixture(t);
  assertSchemaInvalid(() => {
    appendAudit(stateDir, {
      sessionId: "session-1",
      tool: "session.create",
      outcome: "ok",
      tenancy: { kind: "lane", work: { claimId: "claim-1" } } as never,
    });
  });
  assertSchemaInvalid(() => {
    appendAudit(stateDir, {
      sessionId: "session-1",
      tool: "session.create",
      outcome: "ok",
      tenancy: { kind: "human", work: { claimId: "bad id!" } } as never,
    });
  });
});
