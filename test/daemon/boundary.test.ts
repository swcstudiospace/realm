// The phase-boundary snapshot over the control channel (E2): the frame the channel accepts, the daemon-side handler over a
// real checkpoint library, and the client over a live Unix socket. No daemon is started; the handler is given the resolved
// project the daemon would resolve.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { BudgetExceededError } from "../../src/core/budgets.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import type { LogFields, Logger } from "../../src/observe/logger.js";
import { LineageStore } from "../../src/session/lineage.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import {
  CONTROL_METHODS,
  CONTROL_TIMEOUT_MS,
  DaemonAbsentError,
  decodeRequest,
  encodeReply,
  isControlMethod,
  parseControlSelection,
  type ControlReply,
  type ControlRequest,
} from "../../src/daemon/channel.js";
import { requestBoundarySnapshot, runSnapshotBoundary } from "../../src/daemon/boundary.js";
import type { ResolvedSelection } from "../../src/daemon/sessions.js";

interface Fixture {
  readonly ws: string;
  readonly state: string;
  readonly sessionId: string;
  readonly selection: { readonly workspaceRoot: string; readonly sessionId: string };
  readonly resolved: ResolvedSelection;
  readonly logs: { event: string; fields: LogFields | undefined }[];
  readonly logger: Logger;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-bnd-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "alpha");
  const sessionId = sessionIdOfWorkspace(ws);
  const logs: Fixture["logs"] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: (event, fields) => {
      logs.push({ event, fields });
    },
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
    droppedLines: () => 0,
  };
  return {
    ws,
    state: join(base, "state"),
    sessionId,
    selection: { workspaceRoot: ws, sessionId },
    resolved: { sessionId, pinned: bindRoot(ws), entry: null },
    logs,
    logger,
  };
}

// A project the daemon holds a session for, in the given controller state.
function withSession(f: Fixture, state: string): ResolvedSelection {
  const entry = { handle: { controller: { snapshot: () => ({ state }) } } } as unknown as ResolvedSelection["entry"];
  return { ...f.resolved, entry };
}

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

const SELECTION = { workspaceRoot: "/work/app", sessionId: "p0123456789ab" };
const DIGEST = "a".repeat(64);

void test("channel: snapshot-boundary is a control method with a bound above its three bounded library steps", () => {
  assert.ok(isControlMethod("snapshot-boundary"));
  assert.ok(CONTROL_METHODS.includes("snapshot-boundary"));
  assert.ok(
    CONTROL_TIMEOUT_MS["snapshot-boundary"] > 3 * 300_000,
    "the client must outlast the scan, copy and scan steps of the checkpoint library",
  );
});

void test("channel: snapshot-boundary carries selection and phase, and optionally a label and a receipt digest", () => {
  assert.deepEqual(parseControlSelection("snapshot-boundary", { selection: SELECTION, phase: "plan" }), {
    selection: SELECTION,
    boundary: { phase: "plan" },
  });
  assert.deepEqual(
    parseControlSelection("snapshot-boundary", { selection: SELECTION, phase: "plan", label: "end", receiptDigest: DIGEST }),
    { selection: SELECTION, boundary: { phase: "plan", label: "end", receiptDigest: DIGEST } },
  );
  assert.deepEqual(parseControlSelection("snapshot-boundary", { selection: SELECTION, phase: "plan", iteration: "2" }), {
    selection: SELECTION,
    boundary: { phase: "plan", iteration: "2" },
  });
});

void test("channel: a snapshot-boundary frame that is not exactly that shape is SCHEMA_INVALID", () => {
  const bad: unknown[] = [
    undefined,
    null,
    { selection: SELECTION },
    { phase: "plan" },
    { selection: SELECTION, phase: "" },
    { selection: SELECTION, phase: "has space" },
    { selection: SELECTION, phase: "../x" },
    { selection: SELECTION, phase: 7 },
    { selection: SELECTION, phase: "plan", label: "a/b" },
    { selection: SELECTION, phase: "plan", label: 3 },
    { selection: SELECTION, phase: "plan", iteration: "a/b" },
    { selection: SELECTION, phase: "plan", iteration: 2 },
    { selection: SELECTION, phase: "plan", receiptDigest: "short" },
    { selection: SELECTION, phase: "plan", receiptDigest: "A".repeat(64) },
    { selection: SELECTION, phase: "plan", extra: true },
    { selection: { workspaceRoot: "relative", sessionId: "p0123456789ab" }, phase: "plan" },
  ];
  for (const params of bad) {
    assert.throws(() => parseControlSelection("snapshot-boundary", params), codeIs("SCHEMA_INVALID"), JSON.stringify(params));
  }
});

void test("handler: a project the daemon holds no session for is snapshotted, logged, and repeated idempotently", async (t) => {
  const f = fixture(t);
  const deps = { stateDir: f.state, quota: {}, logger: f.logger };
  const first = await runSnapshotBoundary(deps, f.resolved, { phase: "plan", label: "end" });
  assert.equal(first.reused, false);
  assert.equal(first.phase, "plan");
  assert.equal(first.label, "end");
  assert.deepEqual(first.parents, []);
  assert.ok(existsSync(join(f.state, "checkpoints", f.sessionId, first.checkpointId, "manifest.json")));
  const again = await runSnapshotBoundary(deps, f.resolved, { phase: "plan", label: "end" });
  assert.equal(again.reused, true);
  assert.equal(again.hash, first.hash);
  assert.deepEqual(f.logs, [
    { event: "checkpoint.boundary", fields: { sessionId: f.sessionId, phase: "plan", reused: false, seq: 1 } },
    { event: "checkpoint.boundary", fields: { sessionId: f.sessionId, phase: "plan", reused: true, seq: 1 } },
  ]);
  assert.equal(new LineageStore(f.state, f.sessionId).verify().ok, true);
});

void test("FF-R-8: each boundary reached is emitted as realm.checkpoint.boundary under the session, a reuse included, and a refusal emits nothing", async (t) => {
  const f = fixture(t);
  const emitted: { readonly name: string; readonly sessionId: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];
  const deps = {
    stateDir: f.state,
    quota: {},
    logger: f.logger,
    events: {
      emit: (input: { readonly name: string; readonly sessionId: string; readonly payload: Readonly<Record<string, unknown>> }): void => {
        emitted.push(input);
      },
    },
  };
  // The boundary is stop-free, so a refusal here is the disk budget's: the copy would overshoot diskMb.
  writeFileSync(join(f.ws, "blob.bin"), Buffer.alloc(3 * 1024 * 1024, 1));
  await assert.rejects(
    runSnapshotBoundary({ ...deps, policyBudgets: { diskMb: 4, softRatio: 0.8 } }, f.resolved, { phase: "plan" }),
    (error: unknown) => error instanceof BudgetExceededError,
  );
  // The budget breach itself is reported on the same fabric as realm.budget.*; a refused boundary emits no boundary event.
  const boundaryEvents = (): typeof emitted => emitted.filter((event) => event.name === "realm.checkpoint.boundary");
  assert.equal(boundaryEvents().length, 0);
  const first = await runSnapshotBoundary(deps, f.resolved, { phase: "plan", label: "end" });
  await runSnapshotBoundary(deps, f.resolved, { phase: "plan", label: "end" });
  assert.deepEqual(
    boundaryEvents().map((event) => `${event.sessionId}:${event.name}:${String(event.payload["reused"])}`),
    [`${f.sessionId}:realm.checkpoint.boundary:false`, `${f.sessionId}:realm.checkpoint.boundary:true`],
  );
  const [boundary] = boundaryEvents();
  assert.ok(boundary !== undefined);
  assert.equal(boundary.payload["checkpointId"], first.checkpointId);
  assert.equal(boundary.payload["contentDigest"], first.contentDigest);
  assert.equal(boundary.payload["phase"], "plan");
});

void test("handler: the receipt digest is recorded, and a live session is snapshotted without being stopped", async (t) => {
  const f = fixture(t);
  const deps = { stateDir: f.state, quota: {}, logger: f.logger };
  // The boundary is stop-free: a session in any controller state gets its snapshot, because the library's before and after
  // stamp check proves the copied tree was not written to.
  for (const state of ["active", "connecting", "stopping", "error", "unbound"]) {
    const result = await runSnapshotBoundary(deps, withSession(f, state), { phase: `p-${state}`, receiptDigest: DIGEST });
    assert.equal(result.reused, false, state);
    assert.equal(result.receiptDigest, DIGEST, state);
  }
  assert.equal(new LineageStore(f.state, f.sessionId).verify().ok, true);
});

void test("handler: a request without its parsed boundary is refused", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    runSnapshotBoundary({ stateDir: f.state, quota: {}, logger: f.logger }, f.resolved, undefined),
    codeIs("SCHEMA_INVALID"),
  );
});

// A control socket that answers each request with whatever the handler decides.
async function serve(t: TestContext, answer: (request: ControlRequest) => Promise<ControlReply>): Promise<{ path: string; seen: ControlRequest[] }> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-bnd-sock-")));
  const path = join(base, "control.sock");
  const seen: ControlRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    let text = "";
    socket.on("data", (chunk) => {
      text += String(chunk);
      const end = text.indexOf("\n");
      if (end === -1) {
        return;
      }
      const request = decodeRequest(text.slice(0, end));
      seen.push(request);
      void answer(request).then((reply) => {
        socket.write(encodeReply(reply));
        socket.end();
      });
    });
  });
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
    rmSync(base, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      resolve();
    });
  });
  return { path, seen };
}

void test("client: the reply of a daemon running the handler comes back whole, and the request is the validated frame", async (t) => {
  const f = fixture(t);
  const deps = { stateDir: f.state, quota: {}, logger: f.logger };
  const server = await serve(t, async (request) => {
    const parsed = parseControlSelection("snapshot-boundary", request.params);
    return { id: request.id, result: await runSnapshotBoundary(deps, f.resolved, parsed.boundary) };
  });
  const result = await requestBoundarySnapshot(server.path, f.selection, { phase: "plan", label: "end", receiptDigest: DIGEST });
  assert.equal(result.reused, false);
  assert.equal(result.receiptDigest, DIGEST);
  assert.equal(result.label, "end");
  assert.equal(server.seen.length, 1);
  assert.equal(server.seen[0]?.method, "snapshot-boundary");
  assert.deepEqual(server.seen[0].params, {
    selection: f.selection,
    phase: "plan",
    label: "end",
    receiptDigest: DIGEST,
  });
  const again = await requestBoundarySnapshot(server.path, f.selection, { phase: "plan", label: "end" });
  assert.equal(again.reused, true);
  assert.equal(again.checkpointId, result.checkpointId);
});

void test("client: a daemon's refusal is its catalogue error, with its cause", async (t) => {
  const server = await serve(t, (request) =>
    Promise.resolve({ id: request.id, error: { code: "POLICY_DENIED", causeCode: "PATH_ESCAPE" } }),
  );
  await assert.rejects(requestBoundarySnapshot(server.path, SELECTION, { phase: "plan" }), (error: unknown) => {
    return error instanceof RealmError && error.code === "POLICY_DENIED" && error.causeCode === "PATH_ESCAPE";
  });
});

void test("client: a reply that is not a boundary result is SCHEMA_INVALID", async (t) => {
  const replies: unknown[] = [
    { checkpointId: "x" },
    "text",
    null,
    {
      checkpointId: "bnd-x",
      nodeId: "bnd-x",
      phase: "plan",
      parents: [],
      contentDigest: "short",
      seq: 1,
      hash: DIGEST,
      reused: false,
      warnings: [],
    },
    {
      checkpointId: "bnd-x",
      nodeId: "bnd-x",
      phase: "plan",
      parents: [],
      contentDigest: DIGEST,
      seq: 1,
      hash: DIGEST,
      reused: false,
      warnings: [],
      unexpected: true,
    },
  ];
  for (const result of replies) {
    const server = await serve(t, (request) => Promise.resolve({ id: request.id, result }));
    await assert.rejects(requestBoundarySnapshot(server.path, SELECTION, { phase: "plan" }), codeIs("SCHEMA_INVALID"));
  }
});

void test("client: a daemon that is not there is DaemonAbsentError, and a bad frame is refused before dialing", async (t) => {
  const f = fixture(t);
  const missing = join(f.state, "run", "control.sock");
  await assert.rejects(requestBoundarySnapshot(missing, SELECTION, { phase: "plan" }), (error: unknown) => error instanceof DaemonAbsentError);
  await assert.rejects(requestBoundarySnapshot(missing, SELECTION, { phase: "bad phase" }), codeIs("SCHEMA_INVALID"));
});

// ---- the disk budget (E15, FF-H-2) ---------------------------------------------------------------------------------------

void test("the boundary snapshot is refused when the policy's diskMb would be overshot by its copy, and leaves no lineage node", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.ws, "blob.bin"), Buffer.alloc(3 * 1024 * 1024, 1));
  const deps = { stateDir: f.state, quota: {}, logger: f.logger, policyBudgets: { diskMb: 4, softRatio: 0.8 } };
  await assert.rejects(runSnapshotBoundary(deps, f.resolved, { phase: "plan" }), (error: unknown) => error instanceof BudgetExceededError);
  assert.equal(new LineageStore(f.state, f.sessionId).list().length, 0);
  // Without the budget the same snapshot is taken.
  const taken = await runSnapshotBoundary({ stateDir: f.state, quota: {}, logger: f.logger }, f.resolved, { phase: "plan" });
  assert.equal(taken.reused, false);
});

void test("a session the daemon holds is admitted through its live gate, which carries the session's own tightening", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.ws, "blob.bin"), Buffer.alloc(3 * 1024 * 1024, 1));
  const gate = createBudgetGate({
    budgets: { diskMb: 100, softRatio: 0.8 },
    reporter: { report: () => undefined, forecast: () => undefined },
    measureDiskBytes: () => Promise.resolve(3 * 1024 * 1024),
  });
  const entry = { handle: { budgets: gate, controller: { snapshot: () => ({ state: "unbound" }) } } } as unknown as ResolvedSelection["entry"];
  const resolved = { ...f.resolved, entry };
  const deps = { stateDir: f.state, quota: {}, logger: f.logger, policyBudgets: { diskMb: 100, softRatio: 0.8 } };
  gate.tighten({ diskMb: 4 });
  await assert.rejects(runSnapshotBoundary(deps, resolved, { phase: "plan" }), (error: unknown) => error instanceof BudgetExceededError && error.breach.limit === 4);
});
