// Phase 64 U3: the client sends the caller's correlation id as the channel
// field. Every test drives the real connectDaemon over a live Unix socket
// served by a stub that speaks the real channel wire format. No daemon runs.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatusValue, ToolOutcome } from "../../src/tools/dispatch.js";
import { connectDaemon, selectionOf } from "../../src/daemon/client.js";
import { decodeRequest, encodeReply, isRecord, type ControlRequest, type ControlSelection } from "../../src/daemon/channel.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const TS = "2026-10-22T00:00:00.000Z";

const STATUS_VALUE: StatusValue = {
  snapshot: { contractVersion: LIFECYCLE_CONTRACT_VERSION, state: "active", reason: "realm active", lastTransitionAt: TS },
  display: { label: "realm active", reason: "realm active", lastTransitionAt: TS },
};

const DONE: ToolOutcome = { outcome: "done", tool: "status", value: STATUS_VALUE };

function scratchDir(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-client-corr-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function projectSelection(t: TestContext): ControlSelection {
  const root = join(scratchDir(t), "project");
  mkdirSync(root);
  return selectionOf(root);
}

interface Stub {
  readonly socketPath: string;
  readonly requests: ControlRequest[];
}

async function startStub(t: TestContext, respond: (request: ControlRequest) => string): Promise<Stub> {
  const socketPath = join(scratchDir(t), "control.sock");
  const requests: ControlRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    let text = "";
    socket.on("data", (chunk) => {
      text += String(chunk);
      const end = text.indexOf("\n");
      if (end === -1) {
        return;
      }
      const request = decodeRequest(text.slice(0, end));
      requests.push(request);
      socket.end(respond(request));
    });
  });
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  return { socketPath, requests };
}

function toolParams(request: ControlRequest | undefined): Record<string, unknown> {
  assert.ok(request);
  assert.ok(isRecord(request.params));
  return request.params;
}

void test("U3: call forwards a valid caller id as the channel field", async (t) => {
  const stub = await startStub(t, (request) => encodeReply({ id: request.id, result: DONE }));
  const selection = projectSelection(t);
  const client = connectDaemon(stub.socketPath, selection);
  assert.deepEqual(await client.call({ status: {} }, { correlationId: "caller-9" }), DONE);
  assert.equal(stub.requests[0]?.method, "tool");
  assert.deepEqual(toolParams(stub.requests[0]), {
    tool: { status: {} },
    selection,
    correlationId: "caller-9",
  });
});

void test("U3: an absent caller id sends no channel field", async (t) => {
  const stub = await startStub(t, (request) => encodeReply({ id: request.id, result: DONE }));
  const selection = projectSelection(t);
  const client = connectDaemon(stub.socketPath, selection);
  assert.deepEqual(await client.call({ status: {} }), DONE);
  assert.deepEqual(toolParams(stub.requests[0]), { tool: { status: {} }, selection });
  assert.equal("correlationId" in toolParams(stub.requests[0]), false);
});

void test("U3: a malformed caller id is dropped, never refused and never sent", async (t) => {
  const stub = await startStub(t, (request) => encodeReply({ id: request.id, result: DONE }));
  const selection = projectSelection(t);
  const client = connectDaemon(stub.socketPath, selection);
  assert.deepEqual(await client.call({ status: {} }, { correlationId: "has spaces!!" }), DONE);
  assert.equal("correlationId" in toolParams(stub.requests[0]), false);
});

void test("U3: the caller id travels beside the capability token", async (t) => {
  const stub = await startStub(t, (request) => {
    if (request.method === "capability-attach") {
      return encodeReply({
        id: request.id,
        result: { mode: "enforce", token: "tok-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
      });
    }
    return encodeReply({ id: request.id, result: DONE });
  });
  const selection = projectSelection(t);
  const client = connectDaemon(stub.socketPath, selection, { host: "claude" });
  assert.deepEqual(await client.call({ status: {} }, { correlationId: "caller-9" }), DONE);
  const tools = stub.requests.filter((request) => request.method === "tool");
  assert.equal(tools.length, 1);
  assert.deepEqual(toolParams(tools[0]), {
    tool: { status: {} },
    selection,
    token: "tok-1",
    correlationId: "caller-9",
  });
});
